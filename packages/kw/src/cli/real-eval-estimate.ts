/**
 * `kw eval --estimate`(real 语料)的估算入口(CONTRACT §19.22,S5.2b-2)。
 * 能力面与 `real-estimate.ts` 同款:入口只收 `EstimateEnv`(精确五键:只读 fs / 时钟 / uid / 工具仓库根 / 语料锁带外摘要),
 * 拿不到环境对象、适配器与传输工厂、完整 `CliHost`、写类 fs 方法;不读 key / 端点 / 另三个 pin,不读控制脚本与标准答案,不发网络。
 * 读取:语料锁 pin、配置、语料锁、语料导出目录(`verifyRealCorpus`)、eval 锁 + 摘要文件、题集(只经投影)、一份 build 估算报告。
 * 不读账本(今日已计不进 eval 估算:`over` 只含 `call`)。写端口(`ReportSink`)是独立的可选末位参数,不是 `EstimateEnv` 的成员。
 */
import { httpWireVersion } from '../adapters/codecs.js';
import { answerModelNames, wireInputUpperBound } from '../adapters/wire-bound.js';
import type { ValidatedConfig } from '../config/types.js';
import { readOnlyFsOf, fsPortOfReadOnly } from '../fs/read-only.js';
import type { QuestionProjection } from '../eval/estimate-input.js';
import type { FreezeLockV2 } from '../eval/freeze.js';
import { assertAnswerModelMatchesLock } from '../eval/answer-model.js';
import { estimateAnswerControl, estimateAnswerWiki } from '../eval/answer-estimate.js';
import type { AnswerEstimateInput } from '../eval/answer-estimate.js';
import {
  ANSWER_FIXED_USER_CHARS,
  ANSWER_MAX_OUTPUT_BYTES,
  ANSWER_PER_ROUND_FRAMING_CHARS,
  ANSWER_PROMPT_VERSION,
  ANSWER_SYSTEM_CONTROL,
  ANSWER_SYSTEM_WIKI,
} from '../eval/answer-prompt.js';
import { KwError } from '../ports/errors.js';
import { assertRealEvalEstimateGate } from '../realcorpus/eval-estimate-gate.js';
import type { ReportSink } from '../realcorpus/estimate-report.js';
import { publicExceptionFacts, PUBLIC_EXCEPTION_NOTE } from '../realcorpus/facts.js';
import { readLockPinOnly } from '../realcorpus/pins.js';
import { evalPlanOf, planDigest } from '../realcorpus/run-plan.js';
import type { EvalPlan } from '../realcorpus/run-plan.js';
import { assertEstimateEnvKeys, assertEstimateNamesDisjoint } from './real-estimate.js';
import type { EstimateEnv, EstimateHost } from './real-estimate.js';

export type EvalEstimateArgs = {
  evalLock: string;
  evalLockSha256: string;
  questions: string;
  buildPlanSha256: string;
};

export type RealEvalEstimateResult = {
  fields: Record<string, unknown>;
  exit: 0 | 4;
  report?: 'written' | 'unchanged';
};

/**
 * eval 计划的**唯一**构造点(S5.2c-1b 抽出,行为不变):`kw eval --estimate`(落盘报告)与完整闸 G9 位置的运行计划重算(`cli/real-plan.ts`)共用。
 * 入参是纯数据(配置、冻结锁的 `arms` / `sample_size`、锁摘要、题集投影、build 计划摘要),不含任何路径或读取能力。
 */
export function evalPlanFromEstimate(i: {
  cfg: ValidatedConfig;
  lock: { readonly arms: FreezeLockV2['arms']; readonly sample_size: number };
  lockSha256: string;
  projection: QuestionProjection;
  buildPlanSha256: string;
}): { plan: EvalPlan; wikiOverCall: boolean; controlOverCall: boolean } {
  const c = i.cfg;
  const adapterId = c.model.adapter;
  if (adapterId !== 'gateway' && adapterId !== 'claude-api')
    throw new KwError('E_CONFIG', { path: 'model.adapter', reason: 'wire_version' });
  const wire = httpWireVersion(adapterId, c.model.protocol);
  if (c.model.models === undefined)
    throw new KwError('E_CONFIG', { path: 'model.models', reason: 'missing' });
  // 答题模型必须等于冻结锁声明的两臂模型(缺省不推断:缺 -> E_CONFIG_HALF)
  const answerModel = assertAnswerModelMatchesLock(c, i.lock.arms.model_id);
  // 与接了答题的真适配器同一个取表函数(§19.26-c6)
  const models = answerModelNames(c.model.models, answerModel);
  const bound = (r: { system: string; user: string }): number =>
    wireInputUpperBound(wire, models, r);
  const { count, question_max_chars } = i.projection;
  const retry = c.model.retry.max_attempts;
  const outCap = c.model.params.max_output_tokens;
  const callMax = c.model.budget.call_max_tokens;
  const input = (system: string): AnswerEstimateInput => ({
    bound,
    system,
    question_count: count,
    question_max_chars,
    fixed_user_chars: ANSWER_FIXED_USER_CHARS,
    max_tool_calls: i.lock.arms.budget.max_tool_calls,
    max_read_chars: i.lock.arms.budget.max_read_chars,
    output_cap_tokens: outCap,
    output_max_bytes: ANSWER_MAX_OUTPUT_BYTES,
    per_round_framing_chars: ANSWER_PER_ROUND_FRAMING_CHARS,
    // 计划里存**单次尝试**的两臂数,重试乘数由计划统一乘(与 build 计划同形:`worst = per × retry`)
    retry_max_attempts: 1,
    // eval / 日额度不进 eval 估算(`--eval-max-tokens` 在估算入口不接受;不读账本):给「不限」,`over` 只报 `call`
    limits: {
      call_max_tokens: callMax,
      eval_max_tokens: Number.MAX_SAFE_INTEGER,
      daily_max_tokens: Number.MAX_SAFE_INTEGER,
      today_charged: 0,
    },
  });
  const wiki = estimateAnswerWiki(input(ANSWER_SYSTEM_WIKI));
  const control = estimateAnswerControl(input(ANSWER_SYSTEM_CONTROL));
  const plan = evalPlanOf({
    build_plan_sha256: i.buildPlanSha256,
    eval_lock_sha256: i.lockSha256,
    arms: i.lock.arms,
    answer_model: answerModel,
    wire_version: wire,
    protocol: c.model.protocol ?? null,
    answer_prompt_version: ANSWER_PROMPT_VERSION,
    output_cap_tokens: outCap,
    output_max_bytes: ANSWER_MAX_OUTPUT_BYTES,
    retry_max_attempts: retry,
    sample_size: i.lock.sample_size,
    tokens: { answer_wiki: wiki.tokens, answer_control: control.tokens },
  });
  return { plan, wikiOverCall: wiki.over.call, controlOverCall: control.over.call };
}

export async function estimateRealEval(
  env: EstimateEnv,
  cfg: ValidatedConfig,
  configPath: string,
  args: EvalEstimateArgs,
  sink?: ReportSink<EvalPlan>,
): Promise<RealEvalEstimateResult> {
  assertEstimateEnvKeys(env);
  const uid = env.uid;
  const toolRepoRoot = env.toolRepoRoot;
  const lockPin = env.lockPin;
  const ro = readOnlyFsOf(env.fs);
  const fs = fsPortOfReadOnly(ro);
  // MUTATION-ANCHOR: M-EVALEST-ZERO-READ(估算入口 / 闸改为读 grant / 验收 / 预算 / 质量报告 / 控制脚本 / 账本 -> 零读取矩阵与依赖闭包用例红)
  const pass = await assertRealEvalEstimateGate({
    cfg,
    configPath,
    fs,
    uid,
    toolRepoRoot,
    lockPin,
    evalLock: args.evalLock,
    evalLockDigest: args.evalLockSha256,
    questions: args.questions,
    buildPlanSha256: args.buildPlanSha256,
  });
  const { plan, wikiOverCall, controlOverCall } = evalPlanFromEstimate({
    cfg: pass.base.cfg,
    lock: pass.lock,
    lockSha256: pass.lockSha256,
    projection: pass.projection,
    buildPlanSha256: pass.buildPlanSha256,
  });
  const overCall = wikiOverCall || controlOverCall;
  const fields: Record<string, unknown> = {
    estimate_scope: 'eval',
    eval_plan_sha256: planDigest(plan),
    build_plan_sha256: plan.build_plan_sha256,
    sample_size: plan.sample_size,
    rounds: plan.rounds,
    attempts_k: plan.attempts_k,
    answer_wiki_tokens: plan.tokens.answer_wiki,
    answer_control_tokens: plan.tokens.answer_control,
    per_attempt_tokens: plan.tokens.per_attempt,
    worst_per_attempt_tokens: plan.tokens.worst_per_attempt,
    worst_total_tokens: plan.tokens.worst_total,
    over: { call: overCall },
    endpoint_facts: { ...publicExceptionFacts() },
    public_exception_note: PUBLIC_EXCEPTION_NOTE,
    note: 'not_a_budget_confirmation',
  };
  const exit = overCall ? 4 : 0;
  // MUTATION-ANCHOR: M-EVALEST-DEFAULT-ZERO-WRITE(不带写端口也提交 / 构造落盘 -> 默认路径零写入用例红)
  if (sink === undefined) return { fields, exit };
  const r = await sink.commit(plan);
  return { fields, exit, report: r.written ? 'written' : 'unchanged' };
}

/** 命令入口:先核变量名(读任何环境变量之前),再只读 `KW_REAL_PIN_LOCK`,然后交给 `estimateRealEval`。 */
export async function runRealEvalEstimate(
  host: EstimateHost,
  cfg: ValidatedConfig,
  configPath: string,
  args: EvalEstimateArgs,
  sink?: ReportSink<EvalPlan>,
): Promise<RealEvalEstimateResult> {
  assertEstimateNamesDisjoint(cfg);
  const lockPin = readLockPinOnly(host.env);
  return await estimateRealEval(
    { fs: host.fs, clock: host.clock, uid: host.uid, toolRepoRoot: host.toolRepoRoot, lockPin },
    cfg,
    configPath,
    args,
    sink,
  );
}
