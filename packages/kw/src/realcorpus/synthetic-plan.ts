/**
 * 合成批运行计划(CONTRACT §19.25,S5.2c-2):`judge_quality`(冻结对集全量判定,calls = 对集大小)与 `smoke`(冒烟,calls ≤ 1)。
 * 同 `build` 计划:纯函数、零 IO;计划含估算数值(输入上界 / 输出上界)与 `wire_version`(§19.12 ②:只换协议 -> 摘要变 -> 旧确认失效);
 * 不含路径、时间、端点 URL;`worst = per_pass × retry_max_attempts`(BigInt 精确,超出安全整数 -> overflow)。
 * 本模块只做计划的构造与校验;输入上界由组合根层用 `wireInputUpperBound` 算好后传入(本目录不引适配器层)。
 */
import { CONTRACT_TEST_SET_SCALE } from '../eval/judge-pairs.js';
import { KwError } from '../ports/errors.js';
import { RUN_PLAN_VERSION } from './run-plan.js';

export type SyntheticKind = 'judge_quality' | 'smoke';

export type SyntheticPlan = {
  readonly kw_run_plan: typeof RUN_PLAN_VERSION;
  readonly kind: SyntheticKind;
  readonly pairs_sha256: string;
  readonly wire_version: string;
  readonly judge_prompt_version: string;
  /** 判定用的 verify 模型名。 */
  readonly model: string;
  readonly output_cap: number;
  readonly retry_max_attempts: number;
  readonly calls: number;
  readonly tokens: {
    readonly input: number;
    readonly output: number;
    readonly per_pass: number;
    readonly worst: number;
  };
};
export type QualityPlan = SyntheticPlan & { readonly kind: 'judge_quality' };
export type SmokePlan = SyntheticPlan & { readonly kind: 'smoke' };

/** 构造入参:派生字段(`output` / `per_pass` / `worst`)不由调用方给。 */
export type SyntheticPlanInput = {
  pairs_sha256: string;
  wire_version: string;
  judge_prompt_version: string;
  model: string;
  output_cap: number;
  retry_max_attempts: number;
  calls: number;
  /** 全部调用的输入上界合计(字节;1 字节 ≤ 1 token)。 */
  input_tokens: number;
};

/** 质量批的调用数 = 冻结对集大小(契约规模 28 + 20)。 */
export const QUALITY_CALLS =
  CONTRACT_TEST_SET_SCALE.unsupported + CONTRACT_TEST_SET_SCALE.supported;
/** 冒烟批的调用数上限。 */
export const SMOKE_CALLS_MAX = 1;

const HEX64 = /^[0-9a-f]{64}$/;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const bad = (field: string): never => {
  throw new KwError('E_CONFIG', { path: `run_plan.${field}`, reason: 'bad_value' });
};
const count = (v: unknown, field: string, min: number): number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= min ? v : bad(field);
const NO_CONTROL = /^[^\u0000-\u001f\u007f]{1,128}$/;
const text = (v: unknown, field: string): string =>
  typeof v === 'string' && NO_CONTROL.test(v) ? v : bad(field);

function planOf(kind: SyntheticKind, i: SyntheticPlanInput): SyntheticPlan {
  if (typeof i !== 'object' || i === null || Array.isArray(i)) bad('input');
  const sha = i.pairs_sha256;
  if (typeof sha !== 'string' || !HEX64.test(sha)) bad('pairs_sha256');
  const cap = count(i.output_cap, 'output_cap', 1);
  const retry = count(i.retry_max_attempts, 'retry_max_attempts', 1);
  // MUTATION-ANCHOR: M-SYNBATCH-CALLS(质量批 calls 不等于对集大小 / 冒烟 calls 放宽到 > 1 -> 调用数属性红)
  const calls =
    kind === 'judge_quality'
      ? i.calls === QUALITY_CALLS
        ? QUALITY_CALLS
        : bad('calls')
      : count(i.calls, 'calls', 0) <= SMOKE_CALLS_MAX
        ? i.calls
        : bad('calls');
  const input = count(i.input_tokens, 'tokens.input', 0);
  const output = BigInt(calls) * BigInt(cap);
  const perPass = BigInt(input) + output;
  // MUTATION-ANCHOR: M-SYNBATCH-RETRY-MULT(worst 不乘 retry_max_attempts -> 估算低估最坏花费,计划 / 报告数值断言红)
  const worst = perPass * BigInt(retry);
  if (perPass > MAX_SAFE || worst > MAX_SAFE)
    throw new KwError('E_CONFIG', { path: 'run_plan.tokens', reason: 'overflow' });
  return Object.freeze({
    kw_run_plan: RUN_PLAN_VERSION,
    kind,
    pairs_sha256: sha,
    // MUTATION-ANCHOR: M-SYNBATCH-PLAN-WIRE(计划不含 wire_version -> 只切协议旧确认仍有效,§19.12 ② 负例红)
    wire_version: text(i.wire_version, 'wire_version'),
    judge_prompt_version: text(i.judge_prompt_version, 'judge_prompt_version'),
    model: text(i.model, 'model'),
    output_cap: cap,
    retry_max_attempts: retry,
    calls,
    tokens: Object.freeze({
      input,
      output: Number(output),
      per_pass: Number(perPass),
      worst: Number(worst),
    }),
  });
}

export const qualityPlanOf = (i: SyntheticPlanInput): QualityPlan =>
  planOf('judge_quality', i) as QualityPlan;
export const smokePlanOf = (i: SyntheticPlanInput): SmokePlan => planOf('smoke', i) as SmokePlan;
