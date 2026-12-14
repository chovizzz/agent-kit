import { MAX_ID_STRING_CHARS, MAX_LIMIT, MAX_QUERY_CHARS, MAX_QUERY_TERMS } from './limits.js';

/** 输入校验结果。`reason` 只取固定短码,绝不回显输入内容。 */
export type Checked<T> = { ok: true; value: T } | { ok: false; reason: string };

const bad = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

const SEG = '[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9_-])?';
/** 页面逻辑 id 的文法(去掉 `.md` 后):最多 4 段。权威闸是「已登记集合」,此文法只是第一道。 */
const PAGE_STEM_RE = new RegExp(`^${SEG}(?:/${SEG}){0,3}$`);
const FACT_RE = /^f-[A-Za-z0-9]{1,64}$/;
const RELEASE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CURSOR_RE = /^(?:0|[1-9][0-9]{0,5})$/;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

export function checkPageId(v: unknown): Checked<string> {
  // MUTATION-ANCHOR: M-MCP-ID-GRAMMAR(文法放宽)
  if (typeof v !== 'string') return bad('not_string');
  if (v.length === 0 || v.length > MAX_ID_STRING_CHARS) return bad('length');
  if (!v.endsWith('.md')) return bad('grammar');
  const stem = v.slice(0, -3);
  if (stem.includes('..') || !PAGE_STEM_RE.test(stem)) return bad('grammar');
  return { ok: true, value: v };
}

export function checkFactId(v: unknown): Checked<string> {
  if (typeof v !== 'string') return bad('not_string');
  if (!FACT_RE.test(v)) return bad('grammar');
  return { ok: true, value: v };
}

export function checkReleaseId(v: unknown): Checked<string> {
  if (typeof v !== 'string') return bad('not_string');
  if (!RELEASE_RE.test(v) || v.includes('..') || v.endsWith('.')) return bad('grammar');
  return { ok: true, value: v };
}

export function checkLimit(v: unknown): Checked<number> {
  // MUTATION-ANCHOR: M-MCP-LIMIT-CLAMP(上限放宽)
  if (typeof v !== 'number' || !Number.isInteger(v)) return bad('not_integer');
  if (v < 1 || v > MAX_LIMIT) return bad('range');
  return { ok: true, value: v };
}

export function checkCursor(v: unknown): Checked<number> {
  if (typeof v !== 'string') return bad('not_string');
  if (!CURSOR_RE.test(v)) return bad('grammar');
  return { ok: true, value: Number(v) };
}

export type Query = { text: string; terms: string[] };

/** 检索串:trim 后非空、无控制字符、<= 256 字符、<= 8 词;仅用于子串匹配(不当作正则)。 */
export function checkQuery(v: unknown): Checked<Query> {
  // MUTATION-ANCHOR: M-MCP-QUERY-CAP(长度 / 词数 / 控制字符闸)
  if (typeof v !== 'string') return bad('not_string');
  // 先对原串做便宜的上界与控制字符闸,再归一化后对归一化结果复核(NFKC 可能改变长度)
  if (v.length > MAX_QUERY_CHARS * 2 || [...v].length > MAX_QUERY_CHARS) return bad('length');
  if (CONTROL_RE.test(v)) return bad('control_char');
  const text = v.normalize('NFKC').trim().toLowerCase();
  if (text === '') return bad('empty');
  if ([...text].length > MAX_QUERY_CHARS) return bad('length');
  if (CONTROL_RE.test(text)) return bad('control_char');
  const terms = text.split(/\s+/);
  if (terms.length > MAX_QUERY_TERMS) return bad('too_many_terms');
  return { ok: true, value: { text, terms } };
}
