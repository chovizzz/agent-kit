import type {
  Destination,
  DenyLayer,
  ModelPipeline,
  ModelResult,
  UnauthorizedModelRequest,
} from '../ports/model.js';
import type { TaggedModelRequest } from '../ports/provenance.js';
import type { Provenance } from './provenance.js';
import type { Candidate, CandidateSource, Chunk, ExtractResult, FieldRef } from '../ports/types.js';
import { canonicalJson, sha256Hex } from '../util/hash.js';

export const EXTRACT_PROMPT_VERSION = 'kw-extract-1';
/** 每块候选数上界(§7.7 candidates_per_chunk_max)。 */
export const CANDIDATES_PER_CHUNK_MAX = 8;

export const EXTRACT_SYSTEM = [
  `kw extract v1. Read the block and return JSON only: {"candidates":[...]}.`,
  'Each candidate: quote (verbatim), statement_type, entity_type, entity_key, attribute, value, statement,',
  'optional scope, effective_claimed, effective_date (YYYY-MM-DD), supersedes {target_value, quote}, field.',
  'Do not declare paths, hashes or byte ranges.',
].join('\n');

/** 抽取请求的 user 部分(估算与真实调用共用同一份模板,保证上界不低于实际)。 */
export function extractUser(chunk: Pick<Chunk, 'chunk_id' | 'file' | 'format' | 'text'>): string {
  const header = `chunk_id: ${chunk.chunk_id}\nfile: ${chunk.file}\nformat: ${chunk.format}\n`;
  return `${header}---\n${chunk.text}`;
}

export type ExtractStats = {
  /** 预算 / 审批拒绝的层(出现任一即「denied_in_extract」,构建停机退出码 4)。 */
  denied: DenyLayer[];
  model_declared_span_ignored: number;
  candidates_truncated: number;
};

const STATEMENT_TYPES = ['status', 'decision', 'reason', 'pitfall', 'location'];
const isObj = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

function parseField(v: unknown): FieldRef | null | undefined {
  if (v === undefined) return undefined;
  if (!isObj(v)) return null;
  if (
    v['kind'] === 'json' &&
    Number.isInteger(v['record_index']) &&
    typeof v['pointer'] === 'string'
  )
    return { kind: 'json', record_index: v['record_index'] as number, pointer: v['pointer'] };
  if (v['kind'] === 'csv' && Number.isInteger(v['record_index']) && Number.isInteger(v['column']))
    return {
      kind: 'csv',
      record_index: v['record_index'] as number,
      column: v['column'] as number,
    };
  return null;
}

/** 模型输出是信任边界:严格校验形状;任一候选畸形 -> 整个响应 protocol_error(返回 null)。 */
export function parseCandidates(
  text: string,
  chunkId: string,
  stats: ExtractStats,
): Candidate[] | null {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObj(j) || !Array.isArray(j['candidates'])) return null;
  const out: Candidate[] = [];
  for (const raw of j['candidates'] as unknown[]) {
    if (!isObj(raw)) return null;
    const str = (k: string): string | null =>
      typeof raw[k] === 'string' ? (raw[k] as string) : null;
    const quote = str('quote');
    const st = str('statement_type');
    const et = str('entity_type');
    const ek = str('entity_key');
    const at = str('attribute');
    const value = str('value');
    const statement = str('statement');
    if (
      quote === null ||
      st === null ||
      !STATEMENT_TYPES.includes(st) ||
      et === null ||
      ek === null ||
      at === null ||
      value === null ||
      statement === null
    )
      return null;
    if ('span' in raw || 'start' in raw || 'end' in raw) stats.model_declared_span_ignored++;
    const field = parseField(raw['field']);
    if (field === null) return null;
    const c: Candidate = {
      chunk_id: chunkId, // 模型给的 chunk_id 一律丢弃
      quote,
      statement_type: st as Candidate['statement_type'],
      entity_type: et,
      entity_key: ek,
      attribute: at,
      value,
      statement,
      ...(field ? { field } : {}),
    };
    if (raw['scope'] !== undefined) {
      if (typeof raw['scope'] !== 'string') return null;
      c.scope = raw['scope'];
    }
    if (raw['effective_claimed'] !== undefined) {
      if (typeof raw['effective_claimed'] !== 'boolean') return null;
      c.effective_claimed = raw['effective_claimed'];
    }
    if (raw['effective_date'] !== undefined) {
      if (typeof raw['effective_date'] !== 'string') return null;
      c.effective_date = raw['effective_date'];
    }
    const sup = raw['supersedes'];
    if (sup !== undefined) {
      if (
        !isObj(sup) ||
        typeof sup['target_value'] !== 'string' ||
        typeof sup['quote'] !== 'string'
      )
        return null;
      const sf = parseField(sup['field']);
      if (sf === null) return null;
      c.supersedes = {
        target_value: sup['target_value'],
        quote: sup['quote'],
        ...(sf ? { field: sf } : {}),
      };
    }
    out.push(c);
  }
  if (out.length > CANDIDATES_PER_CHUNK_MAX) {
    stats.candidates_truncated += out.length - CANDIDATES_PER_CHUNK_MAX;
    return out.slice(0, CANDIDATES_PER_CHUNK_MAX);
  }
  return out;
}

/** 抽取成功且用量精确时的回调(抽取缓存落盘用);实现不得抛,返回即视为已处理。 */
export type OnExactCandidates = (
  chunk: Chunk,
  candidates: Candidate[],
  /** 本次请求实际签发的目的地(管线结果带出);缺失 = 不可判定,写入端须拒写。 */
  sentTo: Destination | undefined,
) => Promise<void>;

export type ModelCandidateSourceDeps = {
  pipeline: ModelPipeline;
  buildId: string;
  /** 块所在源的类别(审批核对 categories)。 */
  categoryOf: (file: string) => string;
  maxOutputTokens: number;
  /** 只在「ok + 用量精确 + 候选解析通过」时调用;未知用量 / 拒绝 / 失败 / 协议错误一律不调(C5.5)。 */
  onExact?: OnExactCandidates;
  /**
   * 真路径才给(§19.16):块先签发生成记录、请求只带来源(不手拼 `system` / `user` / `paths`),解析出的候选再签发候选记录。
   * 块不在锁内 / 文件摘要不符 -> 该块失败(`provenance`),零请求。不给 = 既有行为。
   */
  provenance?: Pick<Provenance, 'recordChunk' | 'recordCandidate' | 'extractSend'>;
};

/** 抽取的 `CandidateSource`(§14.1):经 ModelPipeline 调用;解析失败走 protocol_error 路径。 */
export function createModelCandidateSource(
  d: ModelCandidateSourceDeps,
): CandidateSource & { stats: ExtractStats } {
  const stats: ExtractStats = {
    denied: [],
    model_declared_span_ignored: 0,
    candidates_truncated: 0,
  };
  const fromText = (text: string, chunk: Chunk): ExtractResult => {
    const c = parseCandidates(text, chunk.chunk_id, stats);
    return c === null ? { kind: 'failed', cause: 'protocol_error' } : { kind: 'ok', candidates: c };
  };
  return {
    stats,
    async extract(chunk): Promise<ExtractResult> {
      const callId = `x-${sha256Hex(chunk.chunk_id).slice(0, 24)}`;
      const rec = d.provenance?.recordChunk(chunk) ?? null;
      if (d.provenance !== undefined && rec === null)
        return { kind: 'failed', cause: 'provenance' };
      const req: UnauthorizedModelRequest | TaggedModelRequest =
        d.provenance !== undefined && rec !== null
          ? {
              purpose: 'extract',
              max_output_tokens: d.maxOutputTokens,
              call_id: callId,
              send: d.provenance.extractSend(rec),
            }
          : {
              purpose: 'extract',
              system: EXTRACT_SYSTEM,
              user: extractUser(chunk),
              max_output_tokens: d.maxOutputTokens,
              call_id: callId,
              // 请求头 `file:` 带完整逻辑路径:出站扫描按路径口径处理它(组件熵 + 完整路径只跑自定义规则)
              paths: [chunk.file],
            };
      const r = await d.pipeline.call(req, {
        buildId: d.buildId,
        categories: [d.categoryOf(chunk.file)],
      });
      // 出站扫描命中 = 该块失败(计入既有失败阈值),不是预算 / 审批停机(§19.15 第 8 条)
      // MUTATION-ANCHOR: M-S53-OUTBOUND-EXTRACT-MAP(改回按 budget_denied 记层 -> 一个块的扫描命中让整次构建停机退出码 4)
      if (r.kind === 'denied' && r.layer === 'outbound_scan')
        return { kind: 'failed', cause: 'outbound_scan' };
      // 来源标签校验未过同口径:该块失败(计入既有失败阈值),不是预算 / 审批停机(不记入 `stats.denied`)
      if (r.kind === 'denied' && r.layer === 'provenance')
        return { kind: 'failed', cause: 'provenance' };
      // attempt 登记前置未过:同口径,该块失败计入既有失败阈值(不记入 `stats.denied`,不触发「denied 停机」);对外不新增错误形态
      // MUTATION-ANCHOR: M-WIRE-ATTEMPT-EXTRACT-MAP(去掉 -> attempt 拒绝被当作预算拒绝记入 denied,整次构建按 denied 停机而非计入失败阈值)
      if (r.kind === 'denied' && r.layer === 'attempt') return { kind: 'failed', cause: 'attempt' };
      if (r.kind === 'denied') {
        stats.denied.push(r.layer);
        return { kind: 'failed', cause: 'budget_denied' };
      }
      const res = mapExtract(r, (t) => fromText(t, chunk));
      // 候选的生成记录由产出它们的这一阶段在产出时签发(消费方不补签);引文不是块子串 -> 无记录(后续 verify 即拒)
      if (d.provenance !== undefined && rec !== null && res.kind === 'ok')
        for (const c of res.candidates)
          d.provenance.recordCandidate(rec, c.quote, sha256Hex(canonicalJson(c)));
      // MUTATION-ANCHOR: M-CACHE-ONLY-OK-EXACT(未知用量也回调 -> 缓存收录了结算按全额的结果)
      if (d.onExact && r.kind === 'ok' && r.usage.kind === 'exact' && res.kind === 'ok')
        await d.onExact(chunk, res.candidates, r.sent_to);
      return res;
    },
  };
}

function mapExtract(r: ModelResult, parse: (t: string) => ExtractResult): ExtractResult {
  switch (r.kind) {
    case 'ok':
      return parse(r.text);
    case 'policy_refusal':
      return { kind: 'refused' };
    case 'retryable':
      return { kind: 'failed', cause: 'retries_exhausted' };
    case 'protocol_error':
      return { kind: 'failed', cause: 'protocol_error' };
    case 'usage_unknown':
      return r.text !== undefined ? parse(r.text) : { kind: 'failed', cause: 'protocol_error' };
  }
}
