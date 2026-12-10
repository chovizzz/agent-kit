import type { DenyLayer, ModelPipeline } from '../ports/model.js';
import type {
  FieldName,
  Format,
  JudgeRequest,
  JudgeResult,
  SupportJudge,
  Verdict,
} from '../ports/types.js';
import {
  MAX_ATTRIBUTE_CHARS,
  MAX_ENTITY_TYPE_CHARS,
  MAX_KEY_CHARS,
  MAX_QUOTE_CHARS,
  MAX_SCOPE_CHARS,
  MAX_VALUE_CHARS,
} from '../evidence/bind.js';
import { canonicalJson, cpLength, sha256Hex } from '../util/hash.js';

/** 判定输出只是几个枚举值的 JSON:输出上界固定为小值(估算与真实调用共用)。 */
export const VERIFY_OUTPUT_CAP = 512;

export const JUDGE_SYSTEM = [
  'kw verify v1. Judge whether the quote supports each field. Return JSON only:',
  '{"verdicts":{"<field>":"supported"|"unsupported"|"partial"}} covering every requested field.',
].join('\n');

/** 判定请求的 user 部分(估算与真实调用共用)。 */
export const judgeUser = (req: JudgeRequest): string => canonicalJson(req);

/**
 * 保守上界的填充字符:控制字符在规范 JSON 里展开为 `\u00XX`(6 字节 / code point),是单字符的最坏膨胀
 * (`"` `\` 为 2 字节;BMP 非 ASCII ≤ 3 字节;代理对 4 字节;孤立代理项同样 6 字节)。
 */
const WORST_CHAR = '\u0001';
const worstOf = (cps: number): string => WORST_CHAR.repeat(cps);

/**
 * 对块文本 `chunkText` 的保守上界判定请求(估算用;经真实序列化 {@link judgeUser} 计量)。
 * 各字段取绑定阶段的运行时上限(evidence/bind.ts 同源常量;超限候选已被拒收),并按最坏转义填充,
 * 因此任何通过绑定的候选所构造的请求,发送字节都不超过它。
 * 引文:md / text 的引文是块文本的子串(<= 块 code point 数);json / csv 的引文取自解码值域,块文本不设界,取引文上限。
 * `format` 缺省按结构化口径(最保守)。
 */
export function worstCaseJudgeRequest(chunkText: string, format?: Format): JudgeRequest {
  const substring = format === 'markdown' || format === 'text';
  const quoteCps = substring ? Math.min(MAX_QUOTE_CHARS, cpLength(chunkText)) : MAX_QUOTE_CHARS;
  const long = worstOf(MAX_VALUE_CHARS);
  return {
    chunk_text: chunkText,
    quote: worstOf(quoteCps),
    fields: {
      // 实体字段 = `<类型>:<绑定后的键>`
      entity: worstOf(MAX_ENTITY_TYPE_CHARS + 1 + MAX_KEY_CHARS),
      attribute: worstOf(MAX_ATTRIBUTE_CHARS),
      statement: long,
      value: long,
      effective: long, // effective 取 statement 的值(issue.ts buildJudgeRequest)
      effective_date: '2026-01-01', // 绑定阶段已校验为真实日期(10 字节)
      scope: worstOf(MAX_SCOPE_CHARS),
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
