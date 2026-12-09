import { KwError } from '../ports/errors.js';
import type { Format, Manifest, ManifestParse } from '../ports/types.js';
import { canonicalJson } from '../util/hash.js';

/** 结构化解析所需的参数(Chunker / Verifier / --rebuild 共用),只来自清单 sources[].parse。 */
export type ParseParams = {
  id: string;
  format: Format;
  duplicate_key: 'reject' | 'disambiguate';
  csv: { delimiter: string; header: boolean; key_column?: string | number };
  json: { records_pointer: string; key_pointer?: string };
};

const CSV_KEYS = ['delimiter', 'header', 'key_column', 'duplicate_key'];
const JSON_KEYS = ['records_pointer', 'key_pointer', 'duplicate_key'];

/**
 * 解析参数的唯一读取点(CONTRACT §3.5,M-REBUILD-PARSE):按清单里该源封存时的 `parse` 返回结构化解析参数,
 * **绝不读当前配置**——同一封存快照 + 同一字节,record_index / 实体键 / 定位恒定,不随配置漂移。
 * json / csv 源缺 `parse`(1a 产物)-> E_SNAPSHOT_MISMATCH(fail-closed)。
 */
export function parseParamsOf(manifest: Manifest, sourceId: string): ParseParams {
  // MUTATION-ANCHOR: M-REBUILD-PARSE
  const src = manifest.sources.find((s) => s.id === sourceId);
  if (!src) throw new KwError('E_INTERNAL', { reason: 'unknown_source', source: sourceId });
  const base = {
    id: src.id,
    format: src.format,
    duplicate_key: 'reject' as const,
    csv: { delimiter: ',', header: true },
    json: { records_pointer: '' },
  };
  if (src.format !== 'csv' && src.format !== 'json') return base;
  const p = src.parse;
  if (p === undefined) throw new KwError('E_SNAPSHOT_MISMATCH', { reason: 'parse_missing' });
  if (src.format === 'csv') {
    const c = p as { delimiter: string; header: boolean; key_column?: string | number };
    return {
      ...base,
      duplicate_key: p.duplicate_key,
      csv: {
        delimiter: c.delimiter,
        header: c.header,
        ...(c.key_column !== undefined ? { key_column: c.key_column } : {}),
      },
    };
  }
  const j = p as { records_pointer: string; key_pointer?: string };
  return {
    ...base,
    duplicate_key: p.duplicate_key,
    json: {
      records_pointer: j.records_pointer,
      ...(j.key_pointer !== undefined ? { key_pointer: j.key_pointer } : {}),
    },
  };
}

/** 清单 parse 的形状校验(verifySnapshot 调用):存在时键集合与类型必须与该源 format 匹配。返回是否合法。 */
export function isParseShapeOk(format: Format, parse: unknown): boolean {
  if (format !== 'csv' && format !== 'json') return parse === undefined;
  if (typeof parse !== 'object' || parse === null || Array.isArray(parse)) return false;
  const o = parse as Record<string, unknown>;
  const allowed = format === 'csv' ? CSV_KEYS : JSON_KEYS;
  if (!Object.keys(o).every((k) => allowed.includes(k))) return false;
  if (o['duplicate_key'] !== 'reject' && o['duplicate_key'] !== 'disambiguate') return false;
  if (format === 'csv') {
    if (typeof o['delimiter'] !== 'string' || o['delimiter'].length === 0) return false;
    if (typeof o['header'] !== 'boolean') return false;
    const k = o['key_column'];
    return (
      k === undefined || typeof k === 'string' || (typeof k === 'number' && Number.isInteger(k))
    );
  }
  if (typeof o['records_pointer'] !== 'string') return false;
  const k = o['key_pointer'];
  return k === undefined || typeof k === 'string';
}

/**
 * 当前配置里的同名参数与清单不同的源 id 列表(--rebuild 只计数 parse_params_drift,仍按清单解析)。
 * 只比较 json / csv 源;配置侧的值按与 reader 封存时相同的形状取。
 */
export function parseParamsDrift(
  manifest: Manifest,
  cfgSources: ReadonlyArray<{
    id: string;
    format: Format;
    duplicate_key: 'reject' | 'disambiguate';
    csv: { delimiter: string; header: boolean; key_column?: string | number };
    json: { records_pointer: string; key_pointer?: string };
  }>,
): string[] {
  const drift: string[] = [];
  for (const s of manifest.sources) {
    if (s.format !== 'csv' && s.format !== 'json') continue;
    const c = cfgSources.find((x) => x.id === s.id);
    if (!c || s.parse === undefined) continue;
    const now: ManifestParse =
      s.format === 'csv'
        ? {
            delimiter: c.csv.delimiter,
            header: c.csv.header,
            ...(c.csv.key_column !== undefined ? { key_column: c.csv.key_column } : {}),
            duplicate_key: c.duplicate_key,
          }
        : {
            records_pointer: c.json.records_pointer,
            ...(c.json.key_pointer !== undefined ? { key_pointer: c.json.key_pointer } : {}),
            duplicate_key: c.duplicate_key,
          };
    if (canonicalJson(now) !== canonicalJson(s.parse)) drift.push(s.id);
  }
  return drift.sort();
}
