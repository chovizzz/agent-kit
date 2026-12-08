/**
 * W9b:判官裁决接入后台个人层——**减影响侧**(S2P 4b 的 `JudgeReduceSlot.run`)与**增影响侧**(D 的 G8 `JudgeGrowthSlot.check`)的真实现
 * (docs/contracts.md §21.24 W0-27 与 W0-31;设计 `verify_r21-w9-design.md` §3 / §4 / §5)。槽的类型与缺省实现归 `judge-slot.ts`(C1a 冻结,本文件只实现它)。
 *
 * **只收紧,永不放行、不加速**:裁决只能把候选推向终止(`proposed|shadow → rejected`、`canary|rolling_back → rolling_back → rolled_back`),
 * 判定 `none` 时零转移;读不出 / 来源缺失只让该候选**本 tick 不得增影响**(经 `blocked` 报告与 `check` 的拒绝码),不改状态、不中断 worker。
 *
 * 读侧判定(`judge-signal.ts` 的 `evaluateJudgeSignal`)经注入的 {@link JudgeEvaluate} 进来;本文件不读盘、不取时间、不自带时钟:
 * 转移的事件时间由 `applyEvent` 内的封存区域 `stampFirst` 给(W0-26),观察行的 `at` 取注入的 `apply.now()`(与 `runPersonalStep` 的观察行同口径)。
 *
 * 每个候选的顺序固定(W0-31 第 3 条):**读(无写)→ 观察行 `judge_signal` → 转移 → 确认 `judge_seen`**。
 *  - 行在转移之前:「转移已提交、行未写」不会发生;崩溃在行与转移之间 = 下轮重评,至多多一行(`judge_seen` 未确认);
 *  - 行被拒(`clock_regressed` / 写失败):丢行、报告 `judge_row_dropped`、**不确认** `judge_seen`(时钟恢复后补写),转移照做;
 *  - 确认 `judge_seen` 时**重读最新工作副本只改该键**,失败只报告 `judge_mark_failed`;终态候选无需确认;工作副本缺失 = 不写行、不确认,转移照做。
 * `judge_seen` **永不参与安全判定**(每次都重新读 / 判定),只决定「要不要再写一行」。
 *
 * 失败语义(逐候选继续的只有枚举集合):读不出(`unreadable`)、`sealed_interval`、引擎拒绝(含 `phase_not_available`)、观察行 / `judge_seen` 失败;
 * **丢锁(原样上抛)、仓库完整性(`repo_invalid` / `commit_failed` / `candidate_invalid`)、权威状态不明**一律写进 `halted` 并停止本步,不被逐候选容错吞掉。
 * 停步时尚未处理的候选统一报 `judge_indeterminate`(本 tick 不得增影响)。
 */
import type { JudgeSeen } from '../../contracts/judge-signal.js';
import { capabilityAvailable } from '../../contracts/rsi.js';
import type { PersonalLifecycleRecord, RsiAuditLine } from '../../contracts/rsi-personal.js';
import type { ApplyDeps } from './candidate-apply.js';
import type { StepHalt } from './candidate-ports.js';
import {
  evaluateJudgeSignal,
  growthBlockOf,
  judgeResultCode,
  judgeSeenOf,
  type GrowthBlock,
  type JudgeEnv,
  type JudgeNone,
  type JudgeSignal,
  type ProposalJudgeSource,
} from './judge-signal.js';
import type {
  JudgeGrowthDeny,
  JudgeGrowthSlot,
  JudgeGrowthVerdict,
  JudgeReduceReport,
  JudgeReduceSlot,
} from './judge-slot.js';
import { makeStepRunner, type RunnerOut } from './reduce-step.js';
import type { RollbackOutcome, RollbackRequest } from './rollback.js';
import { classify } from './stage/errors.js';
import {
  isTerminalLifecycle,
  terminationReason,
  type TransitionEvent,
} from './transition-table.js';

/** 读侧判定(装配处把 `evaluateJudgeSignal` + 读端口 + `JudgeEnv` 绑进来);**每次调用现读现算**,不缓存 */
export type JudgeEvaluate = (link: unknown) => Promise<JudgeSignal>;

/** 把读端口与纯函数环境绑成 {@link JudgeEvaluate}(`source` 为 `null` = 读端口未装配:判定给 `unreadable('unwired')`,绝不当成无裁决) */
export function makeJudgeEvaluate(
  source: ProposalJudgeSource | null,
  env: JudgeEnv,
): JudgeEvaluate {
  return (link) => evaluateJudgeSignal(link, source, env);
}

// ---------------------------------------------------------------------------
// 增影响侧:`check` 的取值表(显式映射;每一行有用例与变异)
// ---------------------------------------------------------------------------
type CheckKey = Exclude<ReturnType<typeof growthBlockOf>, null> | 'clear';
/**
 * 判定 → `check` 的结果。`signal` 一律 `judge_signal_pending`(终止转移落定之前不得增影响;候选已终止则引擎本身拒绝增影响);
 * `indeterminate`(读不出 / 端口未装配 / `source_proposal` 损坏)与 `source_gone`(来源 run 目录不存在,W0-27 第 1 条第③类:同样本 tick 拒绝增影响)→ `judge_indeterminate`;
 * `no_source` 只在 `source_proposal` 缺失时出现,而缺失的候选在 `check` 入口就按冻结契约返回 `ok`(来源缺失由 G6 另行拒绝)——走到这里是不变量被破坏,拒绝;
 * `clear`(确定的 `none` 且无信号:`run_excluded` / `not_verified` / `rule_changed` / `not_tightening` / 内容类 `invalid`)→ `ok`,**不阻增影响**(W0-27 第 1 条第①类)。
 */
export const GROWTH_CHECK_TABLE: Readonly<Record<CheckKey, JudgeGrowthVerdict>> = Object.freeze({
  signal: Object.freeze({ ok: false, code: 'judge_signal_pending' }),
  indeterminate: Object.freeze({ ok: false, code: 'judge_indeterminate' }),
  source_gone: Object.freeze({ ok: false, code: 'judge_indeterminate' }),
  no_source: Object.freeze({ ok: false, code: 'judge_indeterminate' }),
  clear: Object.freeze({ ok: true }),
});

export function growthVerdictOf(s: JudgeSignal): JudgeGrowthVerdict {
  return GROWTH_CHECK_TABLE[growthBlockOf(s) ?? 'clear'];
}

const UNREADABLE: JudgeNone = Object.freeze({
  kind: 'none',
  reason: 'unreadable',
  display: 'invalid',
  growth: 'indeterminate',
  why: 'evaluate_threw',
});

export interface JudgeGrowthDeps {
  /** `null` = 判决能力未装配:带 `source_proposal` 的候选恒 `judge_unavailable` */
  readonly evaluate: JudgeEvaluate | null;
}

/** D 的 G8 读端:每次**现算一次读**(不用 S2 缓存);`source_proposal` 为 `null` / 缺失 = 不消费 = `ok`;抛错由调用方的 `checkJudgeGrowth` 收敛成 `judge_indeterminate` */
export function makeJudgeGrowthSlot(deps: JudgeGrowthDeps): JudgeGrowthSlot {
  return {
    async check(rec: PersonalLifecycleRecord): Promise<JudgeGrowthVerdict> {
      const link = rec.source_proposal;
      if (link === null || link === undefined) return { ok: true };
      if (deps.evaluate === null) return { ok: false, code: 'judge_unavailable' };
      let s: JudgeSignal;
      try {
        s = await deps.evaluate(link);
      } catch {
        s = UNREADABLE;
      }
      return growthVerdictOf(s);
    },
  };
}

// ---------------------------------------------------------------------------
// 减影响侧
// ---------------------------------------------------------------------------
export interface JudgeReduceDeps {
  /** `null` = 判决能力未装配:`run` 空操作并报告 `unavailable: true`(与缺省槽同语义) */
  readonly evaluate: JudgeEvaluate | null;
  /**
   * 候选的权威 / 工作副本 / 撤销凭据 / 环境 / 时钟 / 封存区域端口(与 S2 的对账、到期同一份 `ApplyDeps`)。
   * `proposed` / `shadow` 的转移经 {@link makeStepRunner}(即 `applyEvent`);**不经「写凭据→对账」**(对账原因是 `revocation_reconciled`,会丢 reject / injection 之分)。
   */
  readonly apply: ApplyDeps;
  /** canary / rolling_back:`startRollback`(journal → 凭据 → 记录 → 仓库 → HOME);装配处负责预算计数 */
  rollback(req: RollbackRequest): Promise<RollbackOutcome>;
  /** 无键观察行出口(`store.appender.appendObservation`):日 ≤ W → 抛(`clock_regressed`)= 丢行 */
  observe(row: RsiAuditLine): Promise<void>;
}

const UNAVAILABLE_REPORT = (): JudgeReduceReport => ({
  evaluated: 0,
  transitioned: [],
  blocked: [],
  deferred: [],
  halted: null,
  unavailable: true,
});

const sameSeen = (a: JudgeSeen | undefined, b: JudgeSeen): boolean =>
  a !== undefined &&
  a.result === b.result &&
  a.binding === b.binding &&
  a.indeterminate === b.indeterminate;

/** 信号 → 引擎事件:`injection` 与 `reject` 同时成立取 `injection`(`terminationReason`);`evidence = judge:<binding>`(幂等键区分 binding 与 reject / injection) */
export function judgeEventOf(s: Extract<JudgeSignal, { kind: 'signal' }>): TransitionEvent {
  return {
    kind: 'judge_reject',
    evidence: `judge:${s.binding_sha256}`,
    validated: true,
    verdict_reject: s.verdict === 'reject',
    injection_suspected: s.verdict === 'injection',
  };
}

/** 这些原因下 `run` 必须让异常上抛(丢锁由 S2 的 `classify` 处置,不被逐候选容错吞掉) */
const mustRethrow = (e: unknown): boolean => {
  const c = classify(e);
  // 丢锁类(rsi 上抛 / 个人锁结束本轮)与写适配器的内部用法错误(`internal`:嵌套写 = 装配 bug)都不得被逐候选容错吞掉
  return c.kind !== 'fault' || c.fault.code === 'internal';
};

/** 观察行的字段:`reason` 取 R20-18.34 的 8 个原因或两个转移原因;有信号时带 binding 的前 16 位(同结果换 binding 的行才可区分) */
function observationRow(rec: PersonalLifecycleRecord, s: JudgeSignal, at: string): RsiAuditLine {
  return {
    at,
    kind: 'judge_signal',
    id: rec.id,
    reason: judgeResultCode(s),
    ...(s.kind === 'signal' ? { hashes: [s.binding_sha256.slice(0, 16)] } : {}),
  };
}

/** 转移之后候选是否已到终态 / 推进完成(终态无需确认 `judge_seen`) */
type Moved = 'terminated' | 'in_flight' | 'not_moved';

export function makeJudgeReduceSlot(deps: JudgeReduceDeps): JudgeReduceSlot {
  return {
    async run(a: { readonly ids?: readonly string[] }): Promise<JudgeReduceReport> {
      const evaluate = deps.evaluate;
      if (evaluate === null) return UNAVAILABLE_REPORT();
      const ap = deps.apply;
      const report = {
        evaluated: 0,
        transitioned: [] as string[],
        blocked: [] as { id: string; code: JudgeGrowthDeny }[],
        deferred: [] as { id: string; why: string }[],
        halted: null as StepHalt | null,
        unavailable: false,
      };
      const finish = (): JudgeReduceReport => report;
      const halt = (h: StepHalt): JudgeReduceReport => {
        report.halted = h;
        return report;
      };

      // 权威记录:读不出 = 停步(absent / deferred 不使本轮 unsettled,invalid 才是完整性问题;由 `classifyHalt` 处置)
      let all: Awaited<ReturnType<typeof ap.store.readAll>>;
      try {
        all = await ap.store.readAll();
      } catch (e) {
        if (mustRethrow(e)) throw e;
        return halt('repo_invalid');
      }
      // 合法的 bootstrap journal 在场(`invalid{bootstrap_pending}`:建仓被中断、尚未建成)不是仓库损坏:还没有任何候选可评估,本步跳过、不 halt
      // (halt `repo_invalid` 会使本轮 unsettled,进而否决 S3 的续做授权);其余 `invalid` 仍 halt
      if (all.kind === 'invalid' && all.why === 'bootstrap_pending') return finish();
      if (all.kind !== 'ok') {
        return halt(
          all.kind === 'absent'
            ? 'repo_absent'
            : all.kind === 'deferred'
              ? 'repo_deferred'
              : 'repo_invalid',
        );
      }
      let copies: Awaited<ReturnType<typeof ap.working.list>>;
      try {
        copies = await ap.working.list();
      } catch (e) {
        if (mustRethrow(e)) throw e;
        return halt('candidate_invalid');
      }
      const working = new Map(copies.map((w) => [w.id, w]));
      const want = a.ids === undefined ? null : new Set(a.ids);
      const cands = all.value
        .filter((r) => !isTerminalLifecycle(r.lifecycle) && (want === null || want.has(r.id)))
        .sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));

      const rout: RunnerOut = { halted: null, breaker: null, effectsFailed: [], transitions: [] };
      const run = makeStepRunner(ap, working, rout);

      for (let i = 0; i < cands.length; i++) {
        const rec = cands[i] as PersonalLifecycleRecord;
        const stopHere = (h: StepHalt): JudgeReduceReport => {
          // 停步:尚未处理的候选(含当前)本 tick 不得增影响
          for (const r of cands.slice(i)) {
            if (!report.blocked.some((b) => b.id === r.id)) {
              report.blocked.push({ id: r.id, code: 'judge_indeterminate' });
            }
          }
          return halt(h);
        };

        // ① 读(无写):`evaluate` 不该抛;抛 = 读不出(丢锁类除外)
        let sig: JudgeSignal;
        try {
          sig = await evaluate(rec.source_proposal ?? null);
        } catch (e) {
          if (mustRethrow(e)) throw e;
          sig = UNREADABLE;
        }
        report.evaluated += 1;
        const seen = judgeSeenOf(sig);
        const block: GrowthBlock | 'signal' | null = growthBlockOf(sig);

        // ② 观察行(基线一行,之后「三元组任一不同」才写;工作副本缺失 = 不写、不确认)
        const wc = working.get(rec.id);
        let rowWritten = false;
        if (wc !== undefined && !sameSeen(wc.judge_seen, seen)) {
          try {
            await deps.observe(observationRow(rec, sig, ap.now().toISOString()));
            rowWritten = true;
          } catch (e) {
            if (mustRethrow(e)) throw e;
            report.deferred.push({ id: rec.id, why: 'judge_row_dropped' });
          }
        }

        // ③ 转移(只有信号才转移;`none` 与「无记录」逐字节相同)
        let moved: Moved = 'not_moved';
        if (sig.kind === 'signal') {
          const ev = judgeEventOf(sig);
          if (rec.lifecycle === 'canary' || rec.lifecycle === 'rolling_back') {
            let env: Awaited<ReturnType<typeof ap.env.read>>;
            try {
              env = await ap.env.read();
            } catch (e) {
              if (mustRethrow(e)) throw e;
              return stopHere('commit_failed');
            }
            if (!capabilityAvailable('rollback_four_phase', env.phase)) {
              report.deferred.push({ id: rec.id, why: 'phase_not_available' });
            } else {
              let out: RollbackOutcome;
              try {
                out = await deps.rollback({
                  candidate_id: rec.id,
                  content_sha256: rec.content_sha256,
                  kind: 'rollback',
                  reason: terminationReason(ev),
                  by: 'worker',
                  target_terminal: 'rolled_back',
                  event: ev,
                });
              } catch (e) {
                if (mustRethrow(e)) throw e;
                // 回滚途中抛错:journal 可能已落盘、凭据 / 记录状态不明 → 完整性不明,停步(下轮由 journal 续做)
                return stopHere('commit_failed');
              }
              if (out.status === 'complete') {
                moved = 'terminated';
                report.transitioned.push(rec.id);
              } else if (out.status === 'revocation_complete') {
                // 撤销已完成、仓库移除被 R21-9.3a 推迟:记录仍在 rolling_back,journal 保留
                moved = 'in_flight';
                report.transitioned.push(rec.id);
              } else {
                moved = 'in_flight';
                report.deferred.push({ id: rec.id, why: `rollback_${out.status}:${out.cause}` });
              }
            }
          } else {
            // proposed / shadow(以及本期引擎没有行的状态:引擎拒绝 `phase_not_available`,worker 不中断)
            const r = await run(rec, ev);
            if (rout.halted !== null) {
              const h = rout.halted;
              if (h === 'sealed_interval') {
                // 时钟回拨:该候选本轮转移被拒,其余候选照常(仍有信号 = 下面报 judge_signal_pending)
                rout.halted = null;
                report.deferred.push({ id: rec.id, why: 'judge_sealed' });
              } else {
                return stopHere(h);
              }
            } else if (r === 'transitioned') {
              moved = 'terminated';
              report.transitioned.push(rec.id);
              if (rout.effectsFailed.length > 0) {
                report.deferred.push({ id: rec.id, why: 'effects_pending' });
                rout.effectsFailed.length = 0;
              }
            } else {
              report.deferred.push({ id: rec.id, why: 'transition_not_applied' });
            }
          }
        }

        // ④ 确认 `judge_seen`(只有行追加成功才确认;终态无需确认;重读最新工作副本只改该键)
        if (rowWritten && moved !== 'terminated') {
          try {
            const latest = (await ap.working.list()).find((w) => w.id === rec.id);
            if (latest !== undefined) {
              const next = { ...latest, judge_seen: seen };
              await ap.working.put(next);
              working.set(rec.id, next);
            }
          } catch (e) {
            if (mustRethrow(e)) throw e;
            report.deferred.push({ id: rec.id, why: 'judge_mark_failed' });
          }
        }

        // ⑤ 本 tick 增影响拦截(单调只加严,传给 `check` 的 latch):信号未落定 → pending;读不出 / 来源 run 缺失 → indeterminate
        if (block === 'signal') {
          if (moved !== 'terminated') {
            report.blocked.push({ id: rec.id, code: 'judge_signal_pending' });
          }
        } else if (block === 'indeterminate' || block === 'source_gone') {
          report.blocked.push({ id: rec.id, code: 'judge_indeterminate' });
        }
      }
      return finish();
    },
  };
}
