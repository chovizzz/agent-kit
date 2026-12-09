import { cpLength, sha256Hex } from '../util/hash.js';
import { isRedactedText, normalizeKey } from '../util/norm.js';
import { ParseReject } from '../parse/errors.js';
import { jsonLeaves, jsonRecords, parseJson, resolvePointer } from '../parse/json.js';
import type { JsonLeaf } from '../parse/json.js';
import { csvTable, parseCsv } from '../parse/csv.js';
import type { FieldRef, SourceBlock, RecordInfo } from '../ports/types.js';
import { MAX_CHUNK_CHARS } from './markdown.js';

export type StructCfg = {
  format: 'json' | 'csv';
  duplicate_key: 'reject' | 'disambiguate';
  csv: { delimiter: string; header: boolean; key_column?: string | number };
  json: { records_pointer: string; key_pointer?: string };
};

/** 一条记录的展示形态(分块与证据域共用)。 */
export type StructRecord = {
  record_index: number;
  display_key: string | undefined;
  span: { start: number; end: number };
  /** 规范呈现行(已按 §4.3/§4.4 转义换行)。 */
  lines: Array<{ group: string; text: string; field?: FieldRef }>;
  fields: FieldRef[];
  /** 证据域:字段 -> 解码值 + 原始 token 区间(仅 evidenceOk 的叶子)。 */
  domain: Map<string, { decoded: string; start: number; end: number }>;
};

export function fieldKey(f: FieldRef): string {
  return f.kind === 'json' ? `j:${f.record_index}:${f.pointer}` : `c:${f.record_index}:${f.column}`;
}

const esc = (v: string): string =>
  v.replace(/\\/g, '\\\\').replace(/\r/g, '\\r').replace(/\n/g, '\\n');

export type ParsedStruct = {
  records: StructRecord[];
  header?: string[];
  /** 全部成员名 / 表头名(供扫描器核对结构名)。 */
  names: string[];
  /** 展示键重复集合(规范化后,按脱敏后的值比较)。 */
  duplicateKeys: Set<string>;
};

export function parseStructured(bytes: Uint8Array, cfg: StructCfg): ParsedStruct {
  if (cfg.format === 'json') {
    const doc = parseJson(bytes);
    const recs = jsonRecords(doc.root, cfg.json.records_pointer);
    const names: string[] = [];
    const records: StructRecord[] = recs.map(({ record_index, node }) => {
      const leaves = jsonLeaves(node);
      for (const m of collectNames(node)) names.push(m);
      let display: string | undefined;
      if (cfg.json.key_pointer !== undefined) {
        const kn = resolvePointer(node, cfg.json.key_pointer);
        if (kn && (kn.t === 'string' || kn.t === 'number')) {
          const v = kn.t === 'string' ? kn.value : kn.raw;
          if (v.length > 0) display = v;
        }
      }
      return buildRecord(
        record_index,
        display,
        { start: node.start, end: node.end },
        leaves.map((l) => ({
          group: groupOfPointer(l.pointer),
          text: `${l.pointer}: ${esc(l.decoded)}`,
          leaf: l,
        })),
        (l: JsonLeaf) => ({ kind: 'json', record_index, pointer: l.pointer }),
      );
    });
    return { records, names, duplicateKeys: dupSet(records) };
  }
  const doc = parseCsv(bytes, cfg.csv.delimiter);
  const table = csvTable(doc, cfg.csv.header);
  const header = table.header?.map((h) => h.value);
  let keyCol: number | undefined;
  const kc = cfg.csv.key_column;
  if (typeof kc === 'number') keyCol = kc;
  else if (typeof kc === 'string') {
    const at = header?.indexOf(kc) ?? -1;
    if (at < 0) throw new ParseReject('csv_key_column_missing');
    keyCol = at;
  }
  if (keyCol !== undefined && table.columns > 0 && keyCol >= table.columns) {
    throw new ParseReject('csv_key_column_missing');
  }
  const records: StructRecord[] = table.records.map(({ record_index, fields }) => {
    const first = fields[0];
    const last = fields[fields.length - 1];
    const span = { start: first?.start ?? 0, end: last?.end ?? 0 };
    const display =
      keyCol !== undefined && (fields[keyCol]?.value.length ?? 0) > 0
        ? fields[keyCol]?.value
        : undefined;
    const leaves = fields.map((f, col) => ({
      group: String(col),
      text: `${header ? (header[col] as string) : ''}[${col}]: ${esc(f.value)}`,
      leaf: {
        pointer: String(col),
        kind: 'string' as const,
        decoded: f.value,
        start: f.start,
        end: f.end,
        evidenceOk: f.value.length > 0,
      },
    }));
    return buildRecord(record_index, display, span, leaves, (l: JsonLeaf) => ({
      kind: 'csv',
      record_index,
      column: Number(l.pointer),
    }));
  });
  return { records, header, names: header ?? [], duplicateKeys: dupSet(records) };
}

function collectNames(n: Parameters<typeof jsonLeaves>[0]): string[] {
  const out: string[] = [];
  const rec = (x: typeof n): void => {
    if (x.t === 'object') {
      for (const m of x.members) {
        out.push(m.name);
        rec(m.value);
      }
    } else if (x.t === 'array') x.items.forEach(rec);
  };
  rec(n);
  return out;
}

function groupOfPointer(p: string): string {
  const i = p.indexOf('/', 1);
  return i === -1 ? p : p.slice(0, i);
}

function buildRecord(
  record_index: number,
  display_key: string | undefined,
  span: { start: number; end: number },
  items: Array<{ group: string; text: string; leaf: JsonLeaf }>,
  ref: (l: JsonLeaf) => FieldRef,
): StructRecord {
  const domain = new Map<string, { decoded: string; start: number; end: number }>();
  const fields: FieldRef[] = [];
  for (const it of items) {
    if (!it.leaf.evidenceOk) continue;
    const f = ref(it.leaf);
    fields.push(f);
    domain.set(fieldKey(f), { decoded: it.leaf.decoded, start: it.leaf.start, end: it.leaf.end });
  }
  return {
    record_index,
    display_key,
    span,
    lines: items.map((i) => ({
      group: i.group,
      text: i.text,
      ...(i.leaf.evidenceOk ? { field: ref(i.leaf) } : {}),
    })),
    fields,
    domain,
  };
}

function dupSet(records: StructRecord[]): Set<string> {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const r of records) {
    if (r.display_key === undefined) continue;
    const k = normalizeKey(r.display_key);
    if (seen.has(k)) dup.add(k);
    seen.add(k);
  }
  return dup;
}

export function renderRecord(r: StructRecord, lines = r.lines): string {
  const head = `#${r.record_index}${r.display_key !== undefined ? ' ' + r.display_key : ''}`;
  return [head, ...lines.map((l) => `  ${l.text}`)].join('\n');
}

export type StructChunkDraft = {
  text: string;
  span: { start: number; end: number };
  records: RecordInfo[];
  blocks: SourceBlock[];
  fields: FieldRef[];
  partial: boolean;
  locator: { kind: 'json' | 'csv'; first: number; last: number; part?: number };
  record_key?: string;
};

/** 记录级稳定键(§8.4):展示键存在、文件内唯一、未脱敏 -> key:<规范化>;否则 idx:<record_index>。 */
export function recordStableKey(r: StructRecord, dups: Set<string>): string {
  if (r.display_key !== undefined && !isRedactedText(r.display_key)) {
    const k = normalizeKey(r.display_key);
    // `%` 与 `#` 转义:否则展示键 `a#p0` 与键 `a` 的第 0 个 partial 块得到相同的稳定键
    if (!dups.has(k)) return `key:${k.replace(/%/g, '%25').replace(/#/g, '%23')}`;
  }
  return `idx:${r.record_index}`;
}

/** 代码派生实体键(§4.5);无展示键 -> undefined(由候选给出)。 */
export function entityKeyOfRecord(
  r: StructRecord,
  file: string,
  dups: Set<string>,
  cfg: Pick<StructCfg, 'duplicate_key'>,
  hasKeyConfig: boolean,
): string | undefined {
  if (!hasKeyConfig || r.display_key === undefined) return undefined;
  const fileId = sha256Hex(file);
  // MUTATION-ANCHOR: M-LOC-REDKEY
  if (isRedactedText(r.display_key)) return `r:${fileId}:#${r.record_index}`;
  const k = normalizeKey(r.display_key);
  if (dups.has(k) && cfg.duplicate_key === 'disambiguate')
    return `d:${fileId}:${k}#${r.record_index}`;
  return `k:${k}`;
}

/** 记录打包成块(≤6000 字);单条超长按字段分组拆成 partial 块(§4.3/§4.4)。 */
export function packRecords(
  parsed: ParsedStruct,
  file: string,
  kind: 'json' | 'csv',
  cfg: StructCfg,
  hasKeyConfig: boolean,
): StructChunkDraft[] {
  const drafts: StructChunkDraft[] = [];
  let cur: StructRecord[] = [];
  let curLen = 0;
  const infoOf = (
    r: StructRecord,
    text: string,
    suffix = '',
  ): { info: RecordInfo; block: SourceBlock } => {
    const stable = recordStableKey(r, parsed.duplicateKeys) + suffix;
    const id = sha256Hex(`${file}\0${stable}`).slice(0, 32);
    const ek = entityKeyOfRecord(r, file, parsed.duplicateKeys, cfg, hasKeyConfig);
    return {
      info: {
        record_index: r.record_index,
        source_block_id: id,
        ...(ek !== undefined ? { entity_key: ek } : {}),
      },
      block: {
        source_block_id: id,
        stable_key: stable,
        text_sha256: sha256Hex(text),
        record_index: r.record_index,
      },
    };
  };
  const flush = (): void => {
    if (cur.length === 0) return;
    const parts = cur.map((r) => ({ r, text: renderRecord(r) }));
    const text = parts.map((p) => p.text).join('\n');
    const infos = parts.map((p) => infoOf(p.r, p.text));
    const first = cur[0] as StructRecord;
    const last = cur[cur.length - 1] as StructRecord;
    drafts.push({
      text,
      span: { start: first.span.start, end: last.span.end },
      records: infos.map((x) => x.info),
      blocks: infos.map((x) => x.block),
      fields: cur.flatMap((r) => r.fields),
      partial: false,
      locator: { kind, first: first.record_index, last: last.record_index },
      ...(cur.length === 1 && first.display_key !== undefined
        ? { record_key: first.display_key }
        : {}),
    });
    cur = [];
    curLen = 0;
  };
  for (const r of parsed.records) {
    const text = renderRecord(r);
    const len = cpLength(text);
    if (len > MAX_CHUNK_CHARS) {
      flush();
      // 按字段分组拆分
      const groups: Array<{ lines: StructRecord['lines'] }> = [];
      let g: StructRecord['lines'] = [];
      let gl = cpLength(renderRecord(r, []));
      const pushG = (): void => {
        if (g.length > 0) groups.push({ lines: g });
        g = [];
        gl = cpLength(renderRecord(r, []));
      };
      // 先按顶层字段(group)成单元,单元整体进同一块;单元自己超限才按行拆(行本身超限无合法切法,原样成块)
      const units: StructRecord['lines'][] = [];
      for (const ln of r.lines) {
        const last = units[units.length - 1];
        if (last && last[0]?.group === ln.group) last.push(ln);
        else units.push([ln]);
      }
      const base = cpLength(renderRecord(r, []));
      const add = (ln: StructRecord['lines'][number]): void => {
        const ll = cpLength(ln.text) + 3;
        if (g.length > 0 && gl + ll > MAX_CHUNK_CHARS) pushG();
        g.push(ln);
        gl += ll;
      };
      for (const unit of units) {
        const ul = unit.reduce((n, l) => n + cpLength(l.text) + 3, 0);
        if (base + ul <= MAX_CHUNK_CHARS) {
          if (g.length > 0 && gl + ul > MAX_CHUNK_CHARS) pushG();
          g.push(...unit);
          gl += ul;
        } else {
          pushG();
          for (const ln of unit) add(ln);
          pushG();
        }
      }
      pushG();
      groups.forEach((grp, seq) => {
        const ptext = renderRecord(r, grp.lines);
        const { info, block } = infoOf(r, ptext, `#p${seq}`);
        const fields = grp.lines.flatMap((l) => (l.field ? [l.field] : []));
        drafts.push({
          text: ptext,
          span: r.span,
          records: [info],
          blocks: [block],
          fields,
          partial: true,
          locator: { kind, first: r.record_index, last: r.record_index, part: seq },
          ...(r.display_key !== undefined ? { record_key: r.display_key } : {}),
        });
      });
      continue;
    }
    if (curLen + len + 1 > MAX_CHUNK_CHARS) flush();
    cur.push(r);
    curLen += len + 1;
  }
  flush();
  return drafts;
}
