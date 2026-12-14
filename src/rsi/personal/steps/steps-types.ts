/**
 * §21 V1 装配块 C2——S1 / S2 / 污染 / 压缩调度的**窄端口类型与常量**(C v2 §11.1;不改 C1a 冻结的 `stage/ports.ts` / `stage/taint-types.ts`,只在它们之上加)。
 * 只有类型与常量,无 I/O。生产实现在 `src/rsi/assemble-personal.ts`(唯一拿真实写出口的装配层);本目录其余文件是纯编排,经这些端口注入。
 */
import type { StepHalt } from '../candidate-ports.js';
import type { PersonalFault } from '../stage/errors.js';
import type { JudgeReduceSlot } from '../judge-slot.js';
import type {
  Compactor,
  RecoveryPort,
  ReducePort,
  SafetyPort,
  StepOutcome,
} from '../stage/ports.js';
import type { BothRound } from '../stage/round.js';
import type { TaintCandidate, TaintScanner } from '../stage/taint-types.js';
import type { PersonalCtx } from '../stage/types.js';

/**
 * `RoundBudget` 的 `startRollback` 上限(C1b 把它留给 C2;契约里没有对应常量,故落在这里并有测试钉住)。
 * 取法:全局评估名额只有 1 个(`evaluationSlotOccupied`:任一 canary / adopted / 观察中的 stable 即占用)× 三个调用方(污染 / 分析 / 到期)+ 1 个 S1 对账余量。
 */
export const START_ROLLBACK_LIMIT = 4;

/**
 * 污染凭据 / 回滚写失败(写结果不可判定):装配层的 `applyTaint` 抛它(写适配器据此使本轮 unsettled,下轮幂等重试),
 * S2 编排把它归成稳定码 `taint_apply_failed` + 失败候选 id 进 faults(不再是 `step_threw:TaintApplyFailed`)。
 */
export class TaintApplyFailed extends Error {
  override readonly name = 'TaintApplyFailed';
  /** 失败候选 id */
  readonly ids: readonly string[];
  constructor(ids: readonly string[]) {
    super('taint_apply_failed');
    this.ids = ids;
  }
}

/** 候选列表(S2 的输入):权威副本读不出 / 不存在时不判、不转移(读端口契约:读失败 = `unavailable`,从不返回空列表冒充成功) */
export type CandidateListing =
  | {
      readonly kind: 'ok';
      /** 非终态候选的污染扫描输入 */
      readonly cands: readonly TaintCandidate[];
      /** lifecycle = canary 的候选 id(分析链 / 到期 / unknown 来源的只停注入都只对它们) */
      readonly canaryIds: readonly string[];
    }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unavailable'; readonly why: string };
export interface CandidateSource {
  list(): Promise<CandidateListing>;
}

/** 污染扫描的事实端口(只读;`readPurgeJournal` / `readMark` 的窄化。purge journal **只经** `services/purge-journal.ts` 的同一个解析函数) */
export type PurgeJournalFacts =
  | { readonly kind: 'absent' }
  | { readonly kind: 'ok'; readonly runs: readonly string[] }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'unreadable' };
export type RunTaintState = 'tainted' | 'clean' | 'missing' | 'unreadable';
export type StagingBound = 'ok' | 'too_large' | 'unsafe_entry' | 'untrusted';
export interface TaintFactsPort {
  journal(): Promise<PurgeJournalFacts>;
  /** 暂存 run 的 `TAINTED` 标记 + 目录是否在 */
  runState(runId: string): Promise<RunTaintState>;
  stagingBound(): Promise<StagingBound>;
}

/** 到期轮的重扫(幂等的减影响:新命中排除 key 的暂存 run 先落 `TAINTED`);非 due 的轮不调 */
export interface ExcludeRescan {
  rescan(): Promise<StepOutcome>;
}

/**
 * 审计派生扫描端口(CAP-AS;W0-47 占位):S1 第 6 步(最后一步)。窄端口,放在冻结的 `RecoveryPort` 之外(`stage/ports.ts` 是 C1a 冻结面,不加方法)。
 * 实现 = 装配层把权威记录里 W 之后的转移条目与审计文件对账、缺的按键补行(`store/audit-sweep.ts`);结果语义同 S1 其余步:`done` / `skipped` 无事,`incomplete` / `failed` 进 faults。
 */
export interface AuditSweepPort {
  sweepAudits(): Promise<StepOutcome>;
}

/** S1 的端口束(`RecoveryPort` 即冻结的端口) */
export interface S1Ports {
  readonly recovery: RecoveryPort;
  /** 缺省 = 不扫描(只有测试装配缺它;生产装配必须注入,`capas-wiring` 钉住) */
  readonly auditSweep?: AuditSweepPort;
}

/** S2 的端口束 */
export interface S2Ports {
  readonly reduce: ReducePort;
  readonly safety: SafetyPort;
  readonly scanner: TaintScanner;
  readonly candidates: CandidateSource;
  readonly rescan: ExcludeRescan;
  /** W9 槽 4b(缺省 `UNAVAILABLE_JUDGE.reduce`) */
  readonly judge: JudgeReduceSlot;
}

export type { Compactor };

/** 步骤结果 → 故障的稳定短标签(只放 `[a-z0-9_:]`,≤ 48;不放错误消息 / 路径) */
export const tagOf = (s: string): string => s.replace(/[^a-z0-9_:]/gi, '_').slice(0, 48);

export const faultOfOutcome = (step: string, o: StepOutcome): PersonalFault | null => {
  switch (o.kind) {
    case 'done':
    case 'skipped':
      return null;
    case 'incomplete':
      return { code: 'step_halted', detail: tagOf(`${step}_incomplete:${o.why}`) };
    case 'failed':
      return { code: 'step_halted', detail: tagOf(`${step}_failed:${o.why}`) };
  }
};

/**
 * S3(增影响阶段)的入口与报告(D3d;W0-40第 2 条)。**只有 `GrowthAccess` 为 `open` 时才被调用**(`personal_busy` / `personal_fault` / `update_busy` / `lock_lost` 一律不进);
 * `PersonalRound`(C1a 冻结面)**不加字段**:结果只经返回值给装配层 / 日志,`halted` 由个人步按 `classifyHalt` 处置。
 */
export interface GrowthStepInput {
  readonly ctx: PersonalCtx;
  readonly round: BothRound;
  /** 本轮 L0 是否到期(G9 / G6 的输入) */
  readonly l0DueNow: boolean;
  /** 本轮 S0 是否干净(`false` → G3 `safety_fault`) */
  readonly s0Clean: boolean;
}
export interface GrowthStepReport {
  /** 非 `null` = 步骤被中止(完整性类);个人步据 `classifyHalt` 使本轮未决 */
  readonly halted: StepHalt | null;
  readonly created: readonly string[];
  readonly denied: readonly { readonly op: string; readonly code: string }[];
  readonly effectsFailed: readonly string[];
}
export type GrowthStepFn = (input: GrowthStepInput) => Promise<GrowthStepReport>;
