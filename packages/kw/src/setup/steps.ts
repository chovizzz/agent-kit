/**
 * `kw setup` 的步骤框架(CONTRACT §20.11):纯编排,不认识任何具体资源;gateway / ssh / cloudflare 只各自提供步骤表。
 *
 *  - 先把**全部**步骤的只读 `check` 跑一遍;有任一 `conflict` 即停,零 `apply`。
 *  - `checkOnly` 只做这一遍(零写)。
 *  - 按表内次序逐步:`done` -> 跳过;否则 `apply`,之后再 `check` 为 `done` 才算成功。
 *    任何一步 `apply` 过之后,后续步骤在动手前重新 `check`(前一步可能改变了它看到的状态)。
 *  - 失败只带步骤号与封闭形状的 reason;底层错误文本一律不带出(可能回显凭据 / 端点)。
 *
 * 状态只存在于被检查的资源本身,框架不落任何进度文件:中断后重跑 = 重新 `check`。
 */

export type CheckState = 'done' | 'missing' | 'conflict' | 'unverified';

export type CheckResult = { state: CheckState; reason?: string };

export type SetupStep = {
  /** 稳定的步骤号(与文档一一对应)。 */
  id: string;
  /** 文档锚点(固定文本)。 */
  anchor: string;
  /** 失败时打印的手动操作(固定文本;不得拼接任何运行时取值)。 */
  manual: (reason: string) => readonly string[];
  /** 只读:不得写任何东西。 */
  check: () => Promise<CheckResult>;
  /** 前置条件:`check` 刚返回 `missing` / `unverified`。失败抛 `StepError`(其他异常按 `apply_failed` 处理)。 */
  apply: () => Promise<void>;
};

/** 步骤内部的失败:`reason` 是固定枚举词。 */
export class StepError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'StepError';
  }
}

export type StepOutcome = 'skipped' | 'applied' | 'missing' | 'conflict' | 'unverified' | 'failed';

export type SetupFailure = {
  step: string;
  reason: string;
  anchor: string;
  manual: readonly string[];
};

export type SetupReport = {
  steps: Array<{ id: string; outcome: StepOutcome }>;
  failure: SetupFailure | null;
};

const REASON = /^[a-z][a-z0-9_]{0,47}$/;
/** reason 只放行固定形状的枚举词:别的内容(路径、值、外部输出)换成兜底词。 */
const reasonOf = (r: string | undefined, fallback: string): string =>
  r !== undefined && REASON.test(r) ? r : fallback;

async function safeCheck(step: SetupStep): Promise<CheckResult> {
  try {
    return await step.check();
  } catch (e) {
    // 检查本身出错 = 无法判定:按冲突处理(fail-closed,不做任何 apply)
    // MUTATION-ANCHOR: M-SETUP-CHECK-THROW
    return { state: 'conflict', reason: e instanceof StepError ? e.reason : 'check_failed' };
  }
}

export async function runSetup(
  steps: readonly SetupStep[],
  opts: { checkOnly: boolean },
): Promise<SetupReport> {
  const failureOf = (step: SetupStep, reason: string): SetupFailure => ({
    step: step.id,
    reason,
    anchor: step.anchor,
    manual: step.manual(reason),
  });
  const first: CheckResult[] = [];
  for (const s of steps) first.push(await safeCheck(s));
  const outcomeOfCheck = (r: CheckResult): StepOutcome =>
    r.state === 'done' ? 'skipped' : r.state;
  const conflictAt = first.findIndex((r) => r.state === 'conflict');
  // MUTATION-ANCHOR: M-SETUP-CHECK-NOWRITE
  if (opts.checkOnly || conflictAt >= 0) {
    // 报告的失败步:先冲突,后缺失(`unverified` 不算失败)
    // MUTATION-ANCHOR: M-SETUP-CONFLICT-REFUSE
    const bad = conflictAt >= 0 ? conflictAt : first.findIndex((r) => r.state === 'missing');
    return {
      steps: steps.map((s, i) => ({ id: s.id, outcome: outcomeOfCheck(first[i] as CheckResult) })),
      failure:
        bad < 0
          ? null
          : failureOf(
              steps[bad] as SetupStep,
              reasonOf(first[bad]?.reason, first[bad]?.state ?? 'missing'),
            ),
    };
  }
  const done: SetupReport['steps'] = [];
  let applied = false;
  for (const [i, step] of steps.entries()) {
    const fail = (outcome: StepOutcome, reason: string): SetupReport => ({
      steps: [...done, { id: step.id, outcome }],
      failure: failureOf(step, reason),
    });
    const before = applied ? await safeCheck(step) : (first[i] as CheckResult);
    // MUTATION-ANCHOR: M-SETUP-SKIP-EXISTING
    if (before.state === 'done') {
      done.push({ id: step.id, outcome: 'skipped' });
      continue;
    }
    if (before.state === 'conflict') return fail('conflict', reasonOf(before.reason, 'conflict'));
    applied = true;
    try {
      await step.apply();
    } catch (e) {
      return fail(
        'failed',
        reasonOf(e instanceof StepError ? e.reason : undefined, 'apply_failed'),
      );
    }
    const after = await safeCheck(step);
    // MUTATION-ANCHOR: M-SETUP-RECHECK
    if (after.state !== 'done') return fail('failed', reasonOf(after.reason, 'recheck_not_done'));
    done.push({ id: step.id, outcome: 'applied' });
  }
  return { steps: done, failure: null };
}
