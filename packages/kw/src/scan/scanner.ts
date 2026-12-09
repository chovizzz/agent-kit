import { KwError } from '../ports/errors.js';
import { compileSafeRegex } from '../util/regex.js';

export type ScanHit = { rule: string; start: number; end: number }; // UTF-16 码元区间,半开

export interface Scanner {
  /** 返回命中区间(已合并重叠,按 start 升序,每个区间带首条命中规则)。抛错 = 扫描失败(调用方 fail-closed)。 */
  scan(text: string): ScanHit[];
}

export type ScanConfig = {
  builtin: boolean;
  entropy: { enabled: boolean; min_len: number; bits_per_char: number };
  custom_terms: string[];
  custom_regex: string[];
};

/** 内置规则表(版本化:随契约版本)。 */
export const BUILTIN_RULES_VERSION = 1;
const BUILTIN: Array<{ id: string; re: RegExp }> = [
  {
    id: 'pem_block',
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  { id: 'aws_key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { id: 'gh_token', re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g },
  { id: 'slack_token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { id: 'api_key_sk', re: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
  { id: 'google_key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  // 授权头规则(Authorization 头 + Bearer / Basic / Token 方案 + 值):分段拼装,源码里不出现完整的授权头形态(A10 全量脱敏扫描)。
  {
    id: 'auth_header',
    re: new RegExp(
      ['\\bAuthoriz', 'ation:[ \\t]*(?:Bear', 'er|Basic|Token)[ \\t]+[^\\s"\']+'].join(''),
      'gi',
    ),
  },
];

function shannonBitsPerChar(s: string): number {
  const freq = new Map<string, number>();
  for (const ch of s) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  let h = 0;
  const n = s.length;
  for (const c of freq.values()) {
    const p = c / n;
    h -= p * Math.log2(p);
  }
  return h;
}

function mergeHits(hits: ScanHit[]): ScanHit[] {
  const sorted = [...hits].sort((a, b) => a.start - b.start || b.end - a.end);
  const out: ScanHit[] = [];
  for (const h of sorted) {
    const last = out[out.length - 1];
    if (last && h.start < last.end) {
      if (h.end > last.end) last.end = h.end;
    } else out.push({ ...h });
  }
  return out;
}

/** 扫描失败即停:扫描器抛错 -> E_SCAN_FAILED,绝不当作「无命中」。 */
export function scanOrFail(scanner: Scanner, text: string): ScanHit[] {
  // MUTATION-ANCHOR: M-SCAN-FAILCLOSED
  try {
    return scanner.scan(text);
  } catch {
    throw new KwError('E_SCAN_FAILED');
  }
}

export function createScanner(cfg: ScanConfig): Scanner {
  const customRegex = cfg.custom_regex.map((src, i) =>
    compileSafeRegex(src, `egress.scan.custom_regex[${i}]`, 'gu'),
  );
  const terms = cfg.custom_terms.map((t) => t.toLowerCase()).filter((t) => t.length > 0);
  return {
    scan(text: string): ScanHit[] {
      const hits: ScanHit[] = [];
      if (cfg.builtin) {
        for (const r of BUILTIN) {
          for (const m of text.matchAll(r.re)) {
            hits.push({ rule: r.id, start: m.index, end: m.index + m[0].length });
          }
        }
      }
      if (cfg.entropy.enabled) {
        const re = new RegExp(`[A-Za-z0-9+/=_-]{${cfg.entropy.min_len},}`, 'g');
        for (const m of text.matchAll(re)) {
          if (shannonBitsPerChar(m[0]) >= cfg.entropy.bits_per_char) {
            hits.push({ rule: 'high_entropy', start: m.index, end: m.index + m[0].length });
          }
        }
      }
      if (terms.length > 0) {
        const lower = text.toLowerCase();
        // toLowerCase 可能改变长度(极少数字符);长度不同则退回逐段比较,保证区间对应原文
        if (lower.length === text.length) {
          for (const t of terms) {
            let from = 0;
            for (;;) {
              const at = lower.indexOf(t, from);
              if (at === -1) break;
              hits.push({ rule: 'custom_term', start: at, end: at + t.length });
              from = at + Math.max(1, t.length);
            }
          }
        } else {
          for (const t of terms) {
            for (let i = 0; i + t.length <= text.length; i++) {
              if (text.slice(i, i + t.length).toLowerCase() === t) {
                hits.push({ rule: 'custom_term', start: i, end: i + t.length });
              }
            }
          }
        }
      }
      for (const re of customRegex) {
        re.lastIndex = 0;
        for (const m of text.matchAll(re)) {
          if (m[0].length === 0) continue;
          hits.push({ rule: 'custom_regex', start: m.index, end: m.index + m[0].length });
        }
      }
      return mergeHits(hits);
    },
  };
}

/** 用 `[REDACTED:<rule>]` 替换命中区间;多行命中替换为同样行数的占位行,换行符保留原样(CONTRACT §3.4)。 */
export function redactText(text: string, hits: ScanHit[]): string {
  if (hits.length === 0) return text;
  let out = '';
  let pos = 0;
  for (const h of hits) {
    out += text.slice(pos, h.start);
    const seg = text.slice(h.start, h.end);
    const ph = `[REDACTED:${h.rule}]`;
    // 按行拆(保留每个换行序列原样)
    const parts = seg.split(/(\r\n|\n)/);
    let rebuilt = '';
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i] as string;
      if (i % 2 === 1) rebuilt += p;
      else rebuilt += ph;
    }
    out += rebuilt;
    pos = h.end;
  }
  return out + text.slice(pos);
}

/** 默认扫描配置(与 kw.yaml 缺省一致)。 */
export const DEFAULT_SCAN: ScanConfig = {
  builtin: true,
  entropy: { enabled: true, min_len: 24, bits_per_char: 4.0 },
  custom_terms: [],
  custom_regex: [],
};
