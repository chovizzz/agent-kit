/**
 * 运行计划 `kw_run_plan:1`(CONTRACT §19.21,S5.2b-1):`kw build --estimate` 的**计划**与它的摘要。
 * 纯函数、零 IO(只引 `util/hash` 与错误类型):同一入参恒得同一字节;计划里没有路径、时间、主机名与端点 URL。
 * 计划**含估算数值**(各用途调用数、token 上界):提示词文本 / 上界公式 / 切块变化都会改变摘要,旧的预算确认随之失效。
 * `worst = per_pass × retry_max_attempts`(BigInt 精确;超出安全整数 -> `E_CONFIG{reason:'overflow'}`):这才是 G9 所说的上界,
 * 现有 stdout 的 `estimate` 只是单趟值(每个计划调用只计一次)。
 */
import { KwError } from '../ports/errors.js';
import { canonicalJson, sha256Hex } from '../util/hash.js';
import type { SyntheticPlan } from './synthetic-plan.js';

export const RUN_PLAN_VERSION = 'kw_run_plan:1';

export type BuildPlan = {
  readonly kw_run_plan: typeof RUN_PLAN_VERSION;
  readonly kind: 'build';
  readonly corpus_lock_sha256: string;
  readonly adapter: string;
  /** 网关协议;非网关适配器没有该概念 -> `null`(显式,不省略)。 */
  readonly protocol: string | null;
  readonly wire_version: string;
  readonly models: { readonly extract: string; readonly verify: string };
  readonly prompt_versions: { readonly extract: string; readonly verify: string };
  readonly chunker_version: string;
  readonly output_caps: { readonly extract: number; readonly verify: number };
  readonly retry_max_attempts: number;
  readonly calls: { readonly extract: number; readonly verify: number };
  readonly tokens: {
    readonly extract: number;
    readonly verify: number;
    readonly curate: 0;
    readonly per_pass: number;
    readonly worst: number;
  };
};

/**
 * 运行计划联合(`kw_run_plan:1` 版本键不变,新 `kind` 值只增):`build`(S5.2b-1)与合成批的 `judge_quality` / `smoke`(S5.2c-2,§19.25)。
 * 已发布的 build 计划摘要不变(有 golden 向量钉住)。
 */
export type RunPlan = BuildPlan | SyntheticPlan;

/** 构造计划的入参:派生字段(`per_pass` / `worst` / `curate`)不由调用方给。 */
export type BuildPlanInput = {
  corpus_lock_sha256: string;
  adapter: string;
  protocol: string | null;
  wire_version: string;
  models: { extract: string; verify: string };
  prompt_versions: { extract: string; verify: string };
  chunker_version: string;
  output_caps: { extract: number; verify: number };
  retry_max_attempts: number;
  calls: { extract: number; verify: number };
  tokens: { extract: number; verify: number };
};

const HEX64 = /^[0-9a-f]{64}$/;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const bad = (field: string): never => {
  throw new KwError('E_CONFIG', { path: `run_plan.${field}`, reason: 'bad_value' });
};
const obj = (v: unknown, field: string): void => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) bad(field);
};
const count = (v: unknown, field: string, min: number): number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= min ? v : bad(field);
// eslint-disable-next-line no-control-regex
const NO_CONTROL = /^[^\u0000-\u001f\u007f]{1,128}$/;
const text = (v: unknown, field: string): string =>
  typeof v === 'string' && NO_CONTROL.test(v) ? v : bad(field);

/**
 * 校验并构造计划(严格键集;入参一次性读取)。
 * `worst` 用 BigInt:`per_pass` 与 `retry_max_attempts` 的乘积超出安全整数 -> overflow(不返回丢精度的数)。
 */
export function buildPlanOf(i: BuildPlanInput): BuildPlan {
  obj(i, 'input');
  for (const k of ['models', 'prompt_versions', 'output_caps', 'calls', 'tokens'] as const)
    obj(i[k], k);
  const sha = i.corpus_lock_sha256;
  if (typeof sha !== 'string' || !HEX64.test(sha)) bad('corpus_lock_sha256');
  const protocol = i.protocol === null ? null : text(i.protocol, 'protocol');
  const extract = count(i.tokens.extract, 'tokens.extract', 0);
  const verify = count(i.tokens.verify, 'tokens.verify', 0);
  const retry = count(i.retry_max_attempts, 'retry_max_attempts', 1);
  const perPass = BigInt(extract) + BigInt(verify);
  // MUTATION-ANCHOR: M-RUNPLAN-PLAN-RETRY-MULT(worst 不乘 retry_max_attempts -> 估算低估最坏花费,计划 / 报告数值断言红)
  const worst = perPass * BigInt(retry);
  if (perPass > MAX_SAFE || worst > MAX_SAFE)
    throw new KwError('E_CONFIG', { path: 'run_plan.tokens', reason: 'overflow' });
  return Object.freeze({
    kw_run_plan: RUN_PLAN_VERSION,
    kind: 'build' as const,
    corpus_lock_sha256: sha,
    adapter: text(i.adapter, 'adapter'),
    protocol,
    wire_version: text(i.wire_version, 'wire_version'),
    models: Object.freeze({
      extract: text(i.models.extract, 'models.extract'),
      verify: text(i.models.verify, 'models.verify'),
    }),
    prompt_versions: Object.freeze({
      extract: text(i.prompt_versions.extract, 'prompt_versions.extract'),
      verify: text(i.prompt_versions.verify, 'prompt_versions.verify'),
    }),
    chunker_version: text(i.chunker_version, 'chunker_version'),
    output_caps: Object.freeze({
      extract: count(i.output_caps.extract, 'output_caps.extract', 1),
      verify: count(i.output_caps.verify, 'output_caps.verify', 1),
    }),
    retry_max_attempts: retry,
    calls: Object.freeze({
      extract: count(i.calls.extract, 'calls.extract', 0),
      verify: count(i.calls.verify, 'calls.verify', 0),
    }),
    tokens: Object.freeze({
      extract,
      verify,
      curate: 0 as const,
      per_pass: Number(perPass),
      worst: Number(worst),
    }),
  });
}

/** 规范 JSON 文本(键序无关)。 */
export const planCanonical = (p: RunPlan): string => {
  // MUTATION-ANCHOR: M-RUNPLAN-PLAN-INCLUDES-ESTIMATE(摘要不含 tokens -> 改提示词 / 上界公式后旧摘要仍相等)
  // MUTATION-ANCHOR: M-RUNPLAN-PLAN-FIELD-COVERAGE(摘要漏任一字段 -> 单点变更属性红)
  // MUTATION-ANCHOR: M-RUNPLAN-PLAN-NO-PATH-TIME(摘要口径混入路径 / 时间 -> 确定性与金丝雀红)
  return canonicalJson(p);
};
/** 计划摘要 = sha256(规范 JSON);计划自身不含路径 / 时间,摘要只取计划本身。 */
export const planDigest = (p: RunPlan): string => sha256Hex(planCanonical(p));
