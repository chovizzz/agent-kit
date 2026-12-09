import type { ParsedStruct, StructCfg } from '../chunk/structured.js';
import type { ScanHit } from '../scan/scanner.js';
import { utf8 } from '../util/hash.js';

export type Redactions = Map<string, number>;

export type StructuredRedactionResult =
  | { kind: 'redacted'; bytes: Uint8Array; redactions: Redactions }
  | { kind: 'rejected'; reason: string };

/** 结构化文件的按字段脱敏器端口(T3.10 用 stub 构造「脱敏器 bug」)。 */
export type StructuredRedactor = (
  bytes: Uint8Array,
  parsed: ParsedStruct,
  cfg: StructCfg,
  scan: (text: string) => ScanHit[],
  onHit: 'redact' | 'block',
) => StructuredRedactionResult;

type Splice = { start: number; end: number; replacement: string };

function csvQuoteIfNeeded(v: string, delimiter: string): string {
  return /["\r\n]/.test(v) || v.includes(delimiter) ? `"${v.replace(/"/g, '""')}"` : v;
}

/**
 * 按字段脱敏(§3.4):对每个字段的**解码值**跑扫描;命中则整个字段值替换为占位文本并按格式重新编码这一个字段,
 * 其余字节原样不动。禁止整文件正则改写。成员名 / 表头名命中 -> 整个文件拒收。
 */
export const redactStructuredFields: StructuredRedactor = (bytes, parsed, cfg, scan, onHit) => {
  // MUTATION-ANCHOR: M-SCAN-NAMES
  for (const name of parsed.names) {
    if (scan(name).length > 0) return { kind: 'rejected', reason: 'structure_name_sensitive' };
  }
  const splices: Splice[] = [];
  const counts: Redactions = new Map();
  for (const r of parsed.records) {
    for (const v of r.domain.values()) {
      const hits = scan(v.decoded);
      if (hits.length === 0) continue;
      if (onHit === 'block') return { kind: 'rejected', reason: 'scan_blocked' };
      const rule = (hits[0] as ScanHit).rule;
      const ph = `[REDACTED:${rule}]`;
      counts.set(rule, (counts.get(rule) ?? 0) + 1);
      splices.push({
        start: v.start,
        end: v.end,
        replacement:
          cfg.format === 'json' ? JSON.stringify(ph) : csvQuoteIfNeeded(ph, cfg.csv.delimiter),
      });
    }
  }
  if (splices.length === 0) return { kind: 'redacted', bytes, redactions: counts };
  splices.sort((a, b) => a.start - b.start);
  const parts: Uint8Array[] = [];
  let pos = 0;
  for (const s of splices) {
    parts.push(bytes.subarray(pos, s.start));
    parts.push(utf8(s.replacement));
    pos = s.end;
  }
  parts.push(bytes.subarray(pos));
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return { kind: 'redacted', bytes: out, redactions: counts };
};

/** 结构签名:记录数、每条记录的列数 / 字段指针集合、表头。重新解析脱敏产物必须得到相同签名。 */
export function structureSignature(parsed: ParsedStruct): string {
  return JSON.stringify({
    n: parsed.records.length,
    header: parsed.header ?? null,
    recs: parsed.records.map((r) => r.lines.map((l) => l.text.split(': ')[0])),
  });
}
