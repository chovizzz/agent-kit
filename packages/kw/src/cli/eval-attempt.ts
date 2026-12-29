/**
 * `kw eval` 真装配的终态口径(CONTRACT §25):把一次评测的结局映射成登记库的 `terminal` 与 `EvalOutcome`(纯函数);
 * 「登记 -> 装配 -> 跑 -> 终态登记」的顺序与 build 共用 `runAttempt`(`cli/build-attempt.ts`),这里只给口径,不另造一套。
 * 任何非正常结束(抛错 / 中止 / 预算耗尽 / 发送被装配层拒过)一律 `passed: false`;报告里的 `passed` 与登记的是同一次计算。
 */
import type { Gate } from '../eval/scoring.js';
import { KwError } from '../ports/errors.js';
import type { DenyLayer } from '../ports/model.js';
import type { EvalOutcome, Terminal } from './attempt-wire.js';
import { BUDGET_LAYERS, runAttempt } from './build-attempt.js';
import type { AttemptInput } from './build-attempt.js';

/** 判分口径 v2 的全部门槛名(与 `judgeGatesV2` 的产出一一对应,有用例钉住):没评到的一律写 false。 */
export const EVAL_THRESHOLDS = Object.freeze([
  'wrong_current',
  'should_refuse_answered',
  'conflict_missed',
  'kind_mismatch',
  'answer_rate',
  'citation_support',
  'answered_any',
  'sample_complete',
] as const);

export type EvalSettled = { readonly terminal: Terminal; readonly outcome: EvalOutcome };

const thresholdsOf = (gates: readonly Pick<Gate, 'name' | 'status'>[]): Record<string, boolean> =>
  Object.fromEntries(
    EVAL_THRESHOLDS.map((name) => {
      const hit = gates.filter((g) => g.name === name);
      return [name, hit.length === 1 && hit[0]?.status === 'pass'];
    }),
  );

/**
 * 被拒过的层 -> 终态:预算层 = 额度耗尽;`outbound_scan` 是按题计错的内容拒绝(判分口径不变),不影响终态;
 * 其余(审批 / 登记 / 账本忙 / 来源标签等)是装配层拒绝,这次运行不是一次完整的评测 -> failed。
 */
function terminalOfDenied(denied: readonly DenyLayer[]): Terminal {
  if (denied.some((l) => BUDGET_LAYERS.includes(l))) return 'budget_exhausted';
  return denied.some((l) => l !== 'outbound_scan') ? 'failed' : 'completed';
}

/** 评测跑完(两臂都判过分、同模型证明已出结论)之后的映射。 */
// MUTATION-ANCHOR: M-EVALREAL-TERMINAL(被预算层拒过仍记 completed / 中止不优先 / passed 不核终态 -> 各终态用例红)
export function evalSettledOf(i: {
  readonly aborted: boolean;
  readonly denied: readonly DenyLayer[];
  readonly verdict: {
    readonly passed: boolean;
    readonly gates: readonly Pick<Gate, 'name' | 'status'>[];
  };
  readonly identity_proof: 'ok' | 'absent';
}): EvalSettled {
  const terminal = i.aborted ? 'aborted' : terminalOfDenied(i.denied);
  const thresholds_passed = thresholdsOf(i.verdict.gates);
  const passed =
    terminal === 'completed' &&
    i.identity_proof === 'ok' &&
    i.verdict.passed &&
    Object.values(thresholds_passed).every((v) => v);
  return { terminal, outcome: { passed, identity_proof: i.identity_proof, thresholds_passed } };
}

/** 对账 / 同模型证明不成立时抛的错(`E_EVAL_ARMS{reason:'model'}`)。 */
const isIdentityFailure = (e: unknown): boolean =>
  e instanceof KwError && e.code === 'E_EVAL_ARMS' && e.detail['reason'] === 'model';

/** 运行抛了错:没有判分结论,门槛全 false。 */
export function evalFailedOf(i: {
  readonly error: unknown;
  readonly aborted: boolean;
  readonly denied: readonly DenyLayer[];
}): EvalSettled {
  const byLayer = terminalOfDenied(i.denied);
  return {
    terminal: i.aborted ? 'aborted' : byLayer === 'budget_exhausted' ? byLayer : 'failed',
    outcome: {
      passed: false,
      // MUTATION-ANCHOR: M-EVALREAL-IDENTITY-FAILED(对账 / 同模型证明失败记成 absent / ok -> 用例红)
      identity_proof: isIdentityFailure(i.error) ? 'failed' : 'absent',
      thresholds_passed: thresholdsOf([]),
    },
  };
}

/** 跑一次 eval attempt:摘要自带已算好的终态(报告用的就是它),其余顺序同 build。 */
export function runEvalAttempt<S extends { readonly settled: EvalSettled }>(
  i: AttemptInput<S>,
): Promise<S> {
  return runAttempt(i, {
    settle: ({ done, error, aborted, denied }) =>
      done !== null ? done.summary.settled : evalFailedOf({ error, aborted, denied }),
    failedOutcome: evalFailedOf({ error: undefined, aborted: false, denied: [] }).outcome,
  });
}
