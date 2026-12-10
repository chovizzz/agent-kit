import type { EntityTypeCfg } from '../config/types.js';
import { fieldKey } from '../chunk/structured.js';
import type { ParsedStruct } from '../chunk/structured.js';
import { byteTable, unitToCp } from '../parse/bytes.js';
import type {
  Candidate,
  Chunk,
  EvidenceLocator,
  EvidenceRef,
  FieldRef,
  Span,
} from '../ports/types.js';
import { cpLength, decodeStrict, jsonBytes, sha256Canonical, sha256Hex } from '../util/hash.js';
import { normalizeKey, normalizeText } from '../util/norm.js';
import type { VerifierRejectCode } from './codes.js';

export const MIN_QUOTE_CHARS = 4;
export const MAX_QUOTE_CHARS = 1000;
export const MAX_VALUE_CHARS = 400;
/**
 * 判定请求 / 整理摘要里各字段的运行时上限(KW1h #9)。单位是**序列化字节**(规范 JSON 字符串内容的 UTF-8 长度,
 * 含转义;util/hash.ts jsonBytes):控制字符在 JSON 里占 6 字节,按字符数设限证明不了「请求字节 <= 估算上界」。
 * 估算的保守上界(model/judge.ts worstCaseJudgeRequest、pipeline/estimate.ts worstSummary)与这张表同源;
 * 超限候选在绑定阶段整条拒收,因此上界可证明。合法字符不被禁止,只受字节预算约束。
 */
export const MAX_ENTITY_TYPE_BYTES = 64;
/** 绑定后的实体键(含 k: 命名空间前缀)。 */
export const MAX_KEY_BYTES = 256;
export const MAX_ATTRIBUTE_BYTES = 64;
export const MAX_SCOPE_BYTES = 256;
/** value / statement(effective 取 statement)/ 取代目标值。 */
export const MAX_LONG_BYTES = 1600;
/** 引文(判定请求里的 quote)。 */
export const MAX_QUOTE_BYTES = 4000;

export type BindFile = {
  path: string;
  sha256: string;
  authority: number;
  scope: string;
  bytes: Uint8Array;
  parsed?: ParsedStruct;
};

export type BindContext = {
  snapshot_id: string;
  entity_types: Record<string, EntityTypeCfg>;
  key_patterns: Map<string, RegExp>;
  statement_types: readonly string[];
};

export type BoundEvidence = {
  evidence: EvidenceRef;
  quote: string;
  entity_type: string;
  entity_key: string; // 规范化 + 命名空间(k:/d:/r:)
  attribute: string;
  value: string;
  value_norm: string;
  statement: string;
  statement_type: Candidate['statement_type'];
  scope: string;
  /** 候选是否自带 scope(自带才需要判定器核实;否则取源规则值)。 */
  scope_claimed: boolean;
  source_scope: string;
  authority: number;
  effective_date?: string;
  effective_claimed: boolean;
  supersedes?: {
    target_value: string;
    target_value_norm: string;
    evidence: EvidenceRef;
    quote: string;
  };
  /** 取代边在出处校验阶段被丢弃(第 6 步)。 */
  supersede_edge_rejected: boolean;
  chunk_text: string;
};

export type BindResult =
  { ok: true; bound: BoundEvidence } | { ok: false; code: VerifierRejectCode; chunk_id: string };

type Domain = { text: string; locate: (idx: number, len: number) => EvidenceLocator };

/** md/text 的搜索域:仅限该块 `span` 内的冻结字节(§5.2 第 2 步;引文不得跨块)。 */
export function mdDomain(chunk: Chunk, file: BindFile): Domain {
  // MUTATION-ANCHOR: M-VER-INCHUNK
  const slice = file.bytes.subarray(chunk.span.start, chunk.span.end);
  const text = decodeStrict(slice);
  const table = byteTable(text);
  return {
    text,
    locate: (idx, len) => ({
      kind: 'md',
      start: chunk.span.start + (table[idx] as number),
      end: chunk.span.start + (table[idx + len] as number),
    }),
  };
}

/** json/csv 的搜索域:字段**解码值**,不是原始 token 文本(§5.2 / T3.4、T3.5)。表头与键名不在域内(T3.8)。 */
export function fieldDomain(
  chunk: Chunk,
  file: BindFile,
  field: FieldRef | undefined,
): Domain | null {
  // MUTATION-ANCHOR: M-VER-DECODED
  if (!field || !file.parsed) return null;
  if (chunk.format === 'json' ? field.kind !== 'json' : field.kind !== 'csv') return null;
  if (!(chunk.fields ?? []).some((f) => fieldKey(f) === fieldKey(field))) return null;
  const rec = file.parsed.records.find((r) => r.record_index === field.record_index);
  const leaf = rec?.domain.get(fieldKey(field));
  if (!rec || !leaf) return null;
  const text = leaf.decoded;
  const span: Span = { start: leaf.start, end: leaf.end };
  return {
    text,
    locate: (idx, len) => {
      const dec = { start: unitToCp(text, idx), end: unitToCp(text, idx + len) };
      return field.kind === 'json'
        ? {
            kind: 'json',
            record_index: field.record_index,
            pointer: field.pointer,
            value_span: span,
            dec,
          }
        : {
            kind: 'csv',
            record_index: field.record_index,
            column: field.column,
            value_span: span,
            dec,
          };
    },
  };
}

/** 逐字(code point 全等,不规范化、不折叠空白)搜索:0 次 / ≥2 次(含重叠)/ 恰 1 次。 */
export function findUnique(domain: string, quote: string): number | 'none' | 'ambiguous' {
  // MUTATION-ANCHOR: M-VER-UNIQUE
  const first = domain.indexOf(quote);
  if (first === -1) return 'none';
  if (domain.indexOf(quote, first + 1) !== -1) return 'ambiguous';
  return first;
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function quoteProblem(quote: string): VerifierRejectCode | null {
  const n = cpLength(quote);
  // MUTATION-ANCHOR: M-QUOTE-BYTES
  if (
    n < MIN_QUOTE_CHARS ||
    n > MAX_QUOTE_CHARS ||
    quote.trim().length === 0 ||
    jsonBytes(quote) > MAX_QUOTE_BYTES
  )
    return 'quote_length';
  return null;
}

function realDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
}

function refOf(
  ctx: BindContext,
  chunk: Chunk,
  file: BindFile,
  blockId: string,
  locator: EvidenceLocator,
  quote: string,
): EvidenceRef {
  const quote_sha256 = sha256Hex(quote);
  const body = {
    snapshot_id: ctx.snapshot_id,
    file: file.path,
    file_sha256: file.sha256,
    chunk_id: chunk.chunk_id,
    locator,
    quote_sha256,
  };
  return {
    snapshot_id: ctx.snapshot_id,
    file: file.path,
    file_sha256: file.sha256,
    chunk_id: chunk.chunk_id,
    source_block_id: blockId,
    locator,
    quote_sha256,
    evidence_id: sha256Canonical(body).slice(0, 32),
  };
}

function findRecordBlock(chunk: Chunk, field: FieldRef | undefined): string {
  if (field && chunk.records) {
    const r = chunk.records.find((x) => x.record_index === field.record_index);
    if (r) return r.source_block_id;
  }
  return chunk.source_block_id;
}

/** 解析一条引文(主引文或取代引文)到 locator;失败返回码。 */
function bindQuote(
  chunk: Chunk,
  file: BindFile,
  field: FieldRef | undefined,
  quote: string,
): { ok: true; locator: EvidenceLocator } | { ok: false; code: VerifierRejectCode } {
  const q = quoteProblem(quote);
  if (q) return { ok: false, code: q };
  if (LONE_SURROGATE.test(quote)) return { ok: false, code: 'quote_not_found' };
  const structured = chunk.format === 'json' || chunk.format === 'csv';
  const dom = structured ? fieldDomain(chunk, file, field) : mdDomain(chunk, file);
  if (dom === null) return { ok: false, code: 'bad_field' };
  const at = findUnique(dom.text, quote);
  if (at === 'none') return { ok: false, code: 'quote_not_found' };
  if (at === 'ambiguous') return { ok: false, code: 'quote_ambiguous' };
  const locator = dom.locate(at, quote.length);
  if (locator.kind === 'md') {
    // 双向校验:取回字节区间解码 == quote
    const back = decodeStrict(file.bytes.subarray(locator.start, locator.end));
    if (back !== quote) return { ok: false, code: 'quote_not_found' };
  }
  return { ok: true, locator };
}

/** 实体类型 / 属性 / 实体键解析(出处校验第 7 步的一部分;也供 RejectedHint 在引文被拒时判断「键可确定」)。 */
export function resolveIdentity(
  c: Candidate,
  chunk: Chunk,
  ctx: BindContext,
): { ok: true; entityKey: string } | { ok: false; code: VerifierRejectCode } {
  // 只认自有键:`constructor` / `__proto__` 之类继承属性不是实体类型
  const et = Object.hasOwn(ctx.entity_types, c.entity_type)
    ? ctx.entity_types[c.entity_type]
    : undefined;
  if (!et) return { ok: false, code: 'unknown_entity_type' };
  if (!et.attributes.includes(c.attribute)) return { ok: false, code: 'unknown_attribute' };
  const derived =
    c.field && chunk.records
      ? chunk.records.find((r) => r.record_index === c.field?.record_index)?.entity_key
      : undefined;
  if (derived !== undefined) return { ok: true, entityKey: derived }; // 代码依据展示键派生,不采信模型给的键(§4.5)
  if (c.entity_key.startsWith('d:') || c.entity_key.startsWith('r:')) {
    return { ok: false, code: 'reserved_key_prefix' };
  }
  const re = ctx.key_patterns.get(c.entity_type);
  if (!re || !re.test(c.entity_key)) return { ok: false, code: 'bad_entity_key' };
  const norm = normalizeKey(c.entity_key, et.key.normalize);
  if (norm.length === 0) return { ok: false, code: 'bad_entity_key' };
  return { ok: true, entityKey: `k:${norm}` };
}

/**
 * `bindEvidence`(§5.2):确定性出处绑定。模型给出的路径 / 哈希 / 区间一律丢弃,由代码重算。
 * 校验通过后产生 BoundEvidence,下游只用它,不重读同一对象。
 */
export function bindEvidence(
  c: Candidate,
  chunk: Chunk | undefined,
  file: BindFile | undefined,
  ctx: BindContext,
): BindResult {
  const fail = (code: VerifierRejectCode): BindResult => ({
    ok: false,
    code,
    chunk_id: c.chunk_id,
  });
  if (!chunk || !file || chunk.file !== file.path) return fail('unknown_chunk');

  const main = bindQuote(chunk, file, c.field, c.quote);
  if (!main.ok) return fail(main.code);

  // 实体 / 属性 / 键
  const idn = resolveIdentity(c, chunk, ctx);
  if (!idn.ok) return fail(idn.code);
  const entityKey = idn.entityKey;
  // MUTATION-ANCHOR: M-FIELD-CAPS
  if (
    jsonBytes(c.entity_type) > MAX_ENTITY_TYPE_BYTES ||
    jsonBytes(c.attribute) > MAX_ATTRIBUTE_BYTES ||
    jsonBytes(entityKey) > MAX_KEY_BYTES ||
    jsonBytes(c.scope ?? file.scope) > MAX_SCOPE_BYTES
  )
    return fail('field_too_long');
  if (!ctx.statement_types.includes(c.statement_type)) return fail('statement_type_not_allowed');
  if (c.effective_date !== undefined && !realDate(c.effective_date))
    return fail('bad_effective_date');
  if (
    c.value.trim().length === 0 ||
    cpLength(c.value) > MAX_VALUE_CHARS ||
    jsonBytes(c.value) > MAX_LONG_BYTES
  )
    return fail('value_invalid');
  if (
    c.statement.trim().length === 0 ||
    cpLength(c.statement) > MAX_VALUE_CHARS ||
    jsonBytes(c.statement) > MAX_LONG_BYTES
  )
    return fail('statement_invalid');

  const blockId = findRecordBlock(chunk, c.field);
  const evidence = refOf(ctx, chunk, file, blockId, main.locator, c.quote);

  // 取代边(失败只丢弃边)
  let supersedes: BoundEvidence['supersedes'];
  let edgeRejected = false;
  if (c.supersedes) {
    const sf = c.supersedes.field ?? c.field;
    const sb = bindQuote(chunk, file, sf, c.supersedes.quote);
    if (
      !sb.ok ||
      c.supersedes.target_value.trim().length === 0 ||
      cpLength(c.supersedes.target_value) > MAX_VALUE_CHARS ||
      jsonBytes(c.supersedes.target_value) > MAX_LONG_BYTES
    )
      edgeRejected = true;
    else {
      supersedes = {
        target_value: c.supersedes.target_value,
        target_value_norm: normalizeText(c.supersedes.target_value),
        evidence: refOf(
          ctx,
          chunk,
          file,
          findRecordBlock(chunk, sf),
          sb.locator,
          c.supersedes.quote,
        ),
        quote: c.supersedes.quote,
      };
    }
  }

  return {
    ok: true,
    bound: {
      evidence,
      quote: c.quote,
      entity_type: c.entity_type,
      entity_key: entityKey,
      attribute: c.attribute,
      value: c.value,
      value_norm: normalizeText(c.value),
      statement: c.statement,
      statement_type: c.statement_type,
      scope: c.scope ?? file.scope,
      scope_claimed: c.scope !== undefined,
      source_scope: file.scope,
      authority: file.authority,
      ...(c.effective_date !== undefined ? { effective_date: c.effective_date } : {}),
      effective_claimed: c.effective_claimed === true,
      ...(supersedes ? { supersedes } : {}),
      supersede_edge_rejected: edgeRejected,
      chunk_text: chunk.text,
    },
  };
}
