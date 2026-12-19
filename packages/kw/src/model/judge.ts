import type { DenyLayer, ModelPipeline, UnauthorizedModelRequest } from '../ports/model.js';
import type { SendSpec, TaggedModelRequest } from '../ports/provenance.js';
import type {
  FieldName,
  JudgeRequest,
  JudgeResult,
  SupportJudge,
  Verdict,
} from '../ports/types.js';
import {
  MAX_ATTRIBUTE_BYTES,
  MAX_ENTITY_TYPE_BYTES,
  MAX_KEY_BYTES,
  MAX_LONG_BYTES,
  MAX_QUOTE_BYTES,
  MAX_SCOPE_BYTES,
} from '../evidence/bind.js';
import { canonicalJson, jsonBytes, sha256Hex } from '../util/hash.js';

/** 判定输出只是几个枚举值的 JSON:输出上界固定为小值(估算与真实调用共用)。 */
export const VERIFY_OUTPUT_CAP = 512;

/**
 * 判定提示词版本(单一来源):改 JUDGE_SYSTEM 的文本必须同时起新版本号,并更新 test/eval/judge-run.test.ts 的文本摘要钉
 * (M-JUDGE-PROMPT-PIN)。质量报告的 `prompt_version` 取自这里。KW2 未经真模型调优,提示词仍是冻结时的 v1。
 */
export const JUDGE_PROMPT_VERSION = 'kw verify v1';

export const JUDGE_SYSTEM = [
  `${JUDGE_PROMPT_VERSION}. Judge whether the quote supports each field. Return JSON only:`,
  '{"verdicts":{"<field>":"supported"|"unsupported"|"partial"}} covering every requested field.',
].join('\n');

/** 判定请求的 user 部分(估算与真实调用共用)。 */
export const judgeUser = (req: JudgeRequest): string => canonicalJson(req);

/**
 * 对块文本 `chunkText` 的保守上界判定请求(估算用;经真实序列化 {@link judgeUser} 计量)。
 * 各字段取绑定阶段的序列化字节上限(evidence/bind.ts 同源常量;超限候选已被拒收),
 * 因此任何通过绑定的候选所构造的请求,发送字节都不超过它(转义膨胀已计入上限的度量,不需要再放大)。
 * 引文是块文本里的字段值(md:块的子串;json / csv:字段解码值,块文本里的呈现只会更长),
 * 故其序列化字节不超过块文本的序列化字节,并受 MAX_QUOTE_BYTES 限制。
 */
export function worstCaseJudgeRequest(chunkText: string): JudgeRequest {
  const x = (bytes: number): string => 'x'.repeat(bytes);
  const long = x(MAX_LONG_BYTES);
  return {
    chunk_text: chunkText,
    quote: x(Math.min(jsonBytes(chunkText), MAX_QUOTE_BYTES)),
    fields: {
      // 实体字段 = `<类型>:<绑定后的键>`
      entity: x(MAX_ENTITY_TYPE_BYTES + 1 + MAX_KEY_BYTES),
      attribute: x(MAX_ATTRIBUTE_BYTES),
      statement: long,
      value: long,
      effective: long, // effective 取 statement 的值(issue.ts buildJudgeRequest)
      effective_date: '2026-01-01', // 绑定阶段已校验为真实日期(10 字节)
      scope: x(MAX_SCOPE_BYTES),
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

/**
 * 判定侧对来源标签实例的窄依赖(§19.26-w5):真语料的 `Provenance` 与合成批的 `SyntheticProvenance` 都满足它。
 * 返回值带 `request`(`call_id` 由它派生);null = 无证据 -> 零请求。
 */
export type VerifySendSource = {
  verifySend(req: JudgeRequest): Extract<SendSpec, { send: 'verify' | 'synthetic_verify' }> | null;
};

export type ModelJudgeDeps = {
  pipeline: ModelPipeline;
  buildId: string;
  /** 将发送的数据类别(块文本所在源的类别并集)。 */
  categories: string[];
  maxOutputTokens: number;
  /** 真路径才给(§19.16):请求只带来源;块 / 候选没有生成记录 -> 零请求、记 `provenance` 拒绝。不给 = 既有行为。 */
  provenance?: VerifySendSource;
};

/** 经 ModelPipeline 的语义判定器(§5.4);失败语义与 §6 一致。预算 / 审批拒绝记入 denied(Pipeline 据此否决)。 */
export function createModelSupportJudge(d: ModelJudgeDeps): SupportJudge & { denied: DenyLayer[] } {
  const denied: DenyLayer[] = [];
  return {
    denied,
    async judge(req: JudgeRequest): Promise<JudgeResult> {
      const callIdOf = (user: string): string => `v-${sha256Hex(user).slice(0, 24)}`;
      let request: UnauthorizedModelRequest | TaggedModelRequest;
      if (d.provenance !== undefined) {
        // 形状不符 / 链断(块 / 候选无本实例签发的记录)= 不构造请求:零请求,记 provenance 拒绝供构建否决;
        // 先校验再取值:`call_id` 从 send 里已校验的冻结副本派生,与实际发送的正文同源
        const send = d.provenance.verifySend(req);
        if (send === null) {
          denied.push('provenance');
          return { kind: 'failed', cause: 'protocol_error' };
        }
        request = {
          purpose: 'verify',
          max_output_tokens: d.maxOutputTokens,
          call_id: callIdOf(judgeUser(send.request)),
          send,
        };
      } else {
        const user = judgeUser(req);
        request = {
          purpose: 'verify',
          system: JUDGE_SYSTEM,
          user,
          max_output_tokens: d.maxOutputTokens,
          call_id: callIdOf(user),
        };
      }
      const r = await d.pipeline.call(request, { buildId: d.buildId, categories: d.categories });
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
