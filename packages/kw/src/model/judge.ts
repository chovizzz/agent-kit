import type { DenyLayer, ModelPipeline } from '../ports/model.js';
import type {
  FieldName,
  JudgeRequest,
  JudgeResult,
  SupportJudge,
  Verdict,
} from '../ports/types.js';
import { canonicalJson, sha256Hex } from '../util/hash.js';

/** 判定输出只是几个枚举值的 JSON:输出上界固定为小值(估算与真实调用共用)。 */
export const VERIFY_OUTPUT_CAP = 512;

export const JUDGE_SYSTEM = [
  'kw verify v1. Judge whether the quote supports each field. Return JSON only:',
  '{"verdicts":{"<field>":"supported"|"unsupported"|"partial"}} covering every requested field.',
].join('\n');

/** 判定请求的 user 部分(估算与真实调用共用)。 */
export const judgeUser = (req: JudgeRequest): string => canonicalJson(req);

/** §5.4 / §7.7 字段长度上界(字节):value / statement ≤ 400 字(≤ 1600 字节);实体 / 属性 / 作用域为短键。 */
const LONG_FIELD_BYTES = 1600;
const KEY_FIELD_BYTES = 256;
/** 引文上限 1000 字(≤ 4000 字节,§7.7),且引文是块文本的子串。 */
const QUOTE_BYTES_MAX = 4000;

/** 对块文本 `chunkText` 的保守上界判定请求(估算用;经真实序列化 {@link judgeUser} 计量)。 */
export function worstCaseJudgeRequest(chunkText: string): JudgeRequest {
  const chunkBytes = new TextEncoder().encode(chunkText).length;
  const long = 'x'.repeat(LONG_FIELD_BYTES);
  const key = 'x'.repeat(KEY_FIELD_BYTES);
  return {
    chunk_text: chunkText,
    quote: 'x'.repeat(Math.min(chunkBytes, QUOTE_BYTES_MAX)),
    fields: {
      entity: key,
      attribute: key,
      statement: long,
      value: long,
      effective: long,
      effective_date: '2026-01-01',
      scope: key,
      supersedes_target: long,
    },
  };
}

const FIELDS: readonly FieldName[] = [
  'entity',
  'attribute',
  'statement',
  'value',
  'effective',
  'effective_date',
  'scope',
  'supersedes_target',
];
const VERDICTS: readonly Verdict[] = ['supported', 'unsupported', 'partial'];

export type ModelJudgeDeps = {
  pipeline: ModelPipeline;
  buildId: string;
  /** 将发送的数据类别(块文本所在源的类别并集)。 */
  categories: string[];
  maxOutputTokens: number;
};

/** 经 ModelPipeline 的语义判定器(§5.4);失败语义与 §6 一致。预算 / 审批拒绝记入 denied(Pipeline 据此否决)。 */
export function createModelSupportJudge(d: ModelJudgeDeps): SupportJudge & { denied: DenyLayer[] } {
  const denied: DenyLayer[] = [];
  return {
    denied,
    async judge(req: JudgeRequest): Promise<JudgeResult> {
      const user = judgeUser(req);
      const r = await d.pipeline.call(
        {
          purpose: 'verify',
          system: JUDGE_SYSTEM,
          user,
          max_output_tokens: d.maxOutputTokens,
          call_id: `v-${sha256Hex(user).slice(0, 24)}`,
        },
        { buildId: d.buildId, categories: d.categories },
      );
      switch (r.kind) {
        case 'denied':
          denied.push(r.layer);
          return { kind: 'failed', cause: 'protocol_error' };
        case 'policy_refusal':
          return { kind: 'failed', cause: 'policy_refusal' };
        case 'retryable':
          return { kind: 'failed', cause: 'retryable' };
        case 'protocol_error':
          return { kind: 'failed', cause: 'protocol_error' };
        case 'usage_unknown':
          return r.text === undefined
            ? { kind: 'failed', cause: 'usage_unknown' }
            : covered(req, parseVerdicts(r.text));
        case 'ok':
          return covered(req, parseVerdicts(r.text));
      }
    },
  };
}

/** 真判定器答案缺字段 = 协议错误(不让它流到 issue() 抛 E_JUDGE_INCOMPLETE 而崩构建)。 */
function covered(req: JudgeRequest, r: JudgeResult): JudgeResult {
  if (r.kind !== 'ok') return r;
  const ok = Object.keys(req.fields).every((k) => r.verdicts[k as FieldName] !== undefined);
  return ok ? r : { kind: 'failed', cause: 'protocol_error' };
}

export function parseVerdicts(text: string): JudgeResult {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return { kind: 'failed', cause: 'protocol_error' };
  }
  const v = (j as { verdicts?: unknown } | null)?.verdicts;
  if (typeof v !== 'object' || v === null || Array.isArray(v))
    return { kind: 'failed', cause: 'protocol_error' };
  const out: Partial<Record<FieldName, Verdict>> = {};
  for (const [k, val] of Object.entries(v)) {
    if (!FIELDS.includes(k as FieldName) || !VERDICTS.includes(val as Verdict))
      return { kind: 'failed', cause: 'protocol_error' };
    out[k as FieldName] = val as Verdict;
  }
  return { kind: 'ok', verdicts: out };
}
