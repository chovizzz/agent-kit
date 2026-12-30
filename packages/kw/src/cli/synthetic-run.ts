/**
 * 合成批(`judge_quality` / `smoke`)的跑批与终态登记(CONTRACT §19.26-w6,§3.2.7):装配(`cli/synthetic-gate.ts`)完成并已登记 `start` 之后才会走到这里。
 * - `judge_quality`:跑冻结对集全部对(`judgePairs`),写 `D/eval/judge-quality-<run_id>.json`(既有 `buildQualityReport`),`verifyQualityReport` 同口径;
 *   `outcome = {passed: 报告判定 PASS, accepted: 验证通过}`。
 * - `smoke`:取对集中**按 id 字节序最小**的一对(确定性),至多一次判定;`outcome = {round_trip_ok}`;**不写质量报告、不产生判定**(冒烟通过不能充当质量通过,§19.8)。
 * - 终态映射:正常结束 `completed`;被预算层(build / daily / call)拒 -> `budget_exhausted`;信号中止 -> `aborted`;其余(含其它层拒绝、抛错)-> `failed`。
 * - `recordResult` 在收尾路径内**一定**执行(成功 / 失败 / 中止都登记);写失败不盖原错(只记固定码到 stderr),无原错时以 `E_REGISTRY{io}` 上抛。
 * 输出是一份固定字段对象(无 URL / 路径 / 引文):`{kind, run_id, <outcome 标量>, tokens_charged, terminal}`。
 * 本模块只经注入的端口(预算闸 / 管线 / 登记写入口 / 报告落盘闭包 / 时钟)工作,不碰环境与进程。
 */
import { judgePairs, buildQualityReport } from '../eval/judge-run.js';
import { pairRequestOf, pairsDeclareSubject } from '../eval/judge-pairs.js';
import type { Freeze, JudgePair } from '../eval/judge-pairs.js';
import { verifyQualityReport } from '../eval/judge-quality.js';
import type { QualityReport } from '../eval/judge-quality.js';
import type { BudgetGate } from '../budget/gate.js';
import { createModelSupportJudge, judgePromptOf, VERIFY_OUTPUT_CAP } from '../model/judge.js';
import type { VerifySendSource } from '../model/judge.js';
import { KwError } from '../ports/errors.js';
import type { DenyLayer, ModelPipeline } from '../ports/model.js';
import type { JudgeResult } from '../ports/types.js';
import type {
  AttemptStarted,
  ResultInput,
  SynthKind,
  SyntheticRegistry,
  Terminal,
} from './attempt-wire.js';
import { JUDGE_EVAL_CATEGORY } from './compose.js';

export type SyntheticRunInput = {
  kind: SynthKind;
  run_id: string;
  build_id: string;
  budget: BudgetGate;
  model: ModelPipeline;
  freeze: Freeze;
  pairs: readonly JudgePair[];
  /** 合成来源标签实例(请求只带来源发送;集外 / 形状不符 -> 零请求,记 provenance 拒绝)。 */
  provenance: VerifySendSource;
  /** 报告里的来源标记(自报字段:组合根按解析出的 origin 写入)。 */
  identity: {
    adapter: 'gateway' | 'claude-api';
    model: string;
    endpoint_kind: 'loopback' | 'remote';
    endpoint_origin_sha256: string;
    wire_version: string;
  };
  registry: SyntheticRegistry;
  cap: AttemptStarted;
  now: () => Date;
  /** 质量报告落盘(只有 `judge_quality` 且正常结束才调用)。 */
  writeReport: (report: QualityReport) => Promise<void>;
  /** 记结果写失败的固定码(不带细节)。 */
  warn: (line: string) => void;
  signal?: AbortSignal;
};

export type SyntheticRunResult = {
  fields: Record<string, unknown>;
  /** null = 通过;否则是判定不通过 / 未正常结束的固定原因(供 `E_EVAL_JUDGE_FAIL`)。 */
  fail: string | null;
};

const BUDGET_LAYERS: readonly DenyLayer[] = ['build', 'daily', 'call'];

/** 冒烟取哪一对:按 id 字节序(UTF-16 码元序,对 ASCII id 即字节序)最小;空集 -> 拒。 */
export function smokePairOf(pairs: readonly JudgePair[]): JudgePair {
  let best: JudgePair | undefined;
  for (const p of pairs) if (best === undefined || p.id < best.id) best = p;
  if (best === undefined) throw new KwError('E_EVAL_JUDGE_PAIRS', { reason: 'empty' });
  return best;
}

export async function runSyntheticBatch(i: SyntheticRunInput): Promise<SyntheticRunResult> {
  const judge = createModelSupportJudge({
    pipeline: i.model,
    buildId: i.build_id,
    categories: [JUDGE_EVAL_CATEGORY],
    maxOutputTokens: VERIFY_OUTPUT_CAP,
    provenance: i.provenance,
  });
  let terminal: Terminal = 'failed';
  let passed = false;
  let accepted = false;
  let roundTrip = false;
  let failReasons: string | null = 'not_completed';
  let primary: { e: unknown } | null = null;
  try {
    await i.budget.openBuild(i.build_id);
    const aborted = (): boolean => i.signal?.aborted === true;
    // 中止后不再发新请求:判定器包一层,已中止则不进管线(judgePairs 把它记为失败对,随后整批按 aborted 收尾)
    const guarded = {
      judge: (req: Parameters<typeof judge.judge>[0]): ReturnType<typeof judge.judge> =>
        aborted()
          ? Promise.resolve<JudgeResult>({ kind: 'failed', cause: 'retryable' })
          : judge.judge(req),
    };
    if (i.kind === 'judge_quality') {
      const { rejected } = await judgePairs(i.pairs, guarded);
      if (!aborted()) {
        // 预算层拒绝 / 其它层拒绝都不算正常结束:不写报告(记漏 / 误拒的 fail-closed 计分对它无意义)
        if (judge.denied.length === 0) {
          const usage = await i.budget.usage(i.build_id);
          const report = buildQualityReport(i.pairs, rejected, i.freeze, {
            adapter: i.identity.adapter,
            model: i.identity.model,
            endpoint_kind: i.identity.endpoint_kind,
            endpoint_origin_sha256: i.identity.endpoint_origin_sha256,
            prompt_version: judgePromptOf(pairsDeclareSubject(i.pairs)).version,
            wire_version: i.identity.wire_version,
            tokens_charged: usage.build_charged,
            run_at: i.now().toISOString(),
          });
          await i.writeReport(report);
          const v = verifyQualityReport(report, i.freeze, {
            n_unsupported: report.n_unsupported,
            n_supported: report.n_supported,
          });
          passed = report.verdict === 'PASS';
          accepted = v.ok;
          failReasons = v.ok ? null : v.reasons.join(',');
        }
      }
    } else {
      // MUTATION-ANCHOR: M-WIRE-SMOKE-ONE(冒烟发多次 / 发全对集 -> 冒烟恰 1 次请求的用例红)
      const p = smokePairOf(i.pairs);
      const r = await guarded.judge(pairRequestOf(p));
      roundTrip = r.kind === 'ok';
      failReasons = roundTrip ? null : 'round_trip';
    }
    terminal = aborted()
      ? 'aborted'
      : judge.denied.some((l) => BUDGET_LAYERS.includes(l))
        ? 'budget_exhausted'
        : judge.denied.length > 0
          ? 'failed'
          : 'completed';
    if (terminal !== 'completed') {
      // 未正常结束:结果一律不算通过
      passed = false;
      accepted = false;
      roundTrip = false;
      failReasons = terminal;
    }
  } catch (e) {
    primary = { e };
    terminal = i.signal?.aborted === true ? 'aborted' : 'failed';
    passed = false;
    accepted = false;
    roundTrip = false;
  }
  // 收尾:关账、取用量、登记终态——不论上面成败都执行(M-WIRE-RESULT-ALWAYS)
  try {
    await i.budget.closeBuild(i.build_id, terminal === 'completed' ? 'stopped' : 'failed');
  } catch {
    /* 关账失败不盖原错;账本本身已有预留 / 结算行 */
  }
  let tokens = 0;
  try {
    tokens = (await i.budget.usage(i.build_id)).build_charged;
  } catch {
    if (terminal === 'completed') {
      terminal = 'failed';
      passed = false;
      accepted = false;
      roundTrip = false;
    }
  }
  const outcome: ResultInput['outcome'] =
    i.kind === 'judge_quality' ? { passed, accepted } : { round_trip_ok: roundTrip };
  let resultFailed = false;
  try {
    // MUTATION-ANCHOR: M-WIRE-RESULT-ALWAYS(不在收尾路径写终态 / 失败路径跳过 -> 失败 / 中止 / 预算耗尽用例里登记缺 result.json,聚合按失联)
    await i.registry.result(i.cap, {
      terminal,
      tokens_charged: tokens,
      outcome,
      ended_at: i.now().toISOString(),
    });
  } catch {
    resultFailed = true;
    i.warn('error: E_REGISTRY {"reason":"result_io"}\n');
  }
  if (primary !== null) throw primary.e;
  if (resultFailed) throw new KwError('E_REGISTRY', { reason: 'io' });
  const fields: Record<string, unknown> =
    i.kind === 'judge_quality'
      ? { kind: i.kind, run_id: i.run_id, passed, accepted, tokens_charged: tokens, terminal }
      : {
          kind: i.kind,
          run_id: i.run_id,
          round_trip_ok: roundTrip,
          tokens_charged: tokens,
          terminal,
        };
  return { fields, fail: terminal === 'completed' ? failReasons : terminal };
}
