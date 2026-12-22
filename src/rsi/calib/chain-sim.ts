/**
 * V1.5 块 e:全链模拟 canary → adopted(20% 留出)→ stable → 静态监视回滚(docs/contracts.md R21-7.5、R21-7.12、R21-8.4、R21-25.7)。
 * V1.5 校准用,**不接任何判定**;不得被生产闭包引用。
 *
 *  - 注入阶段 = {@link evaluateCandidate}(逐段 `simDecide`),与无效果模拟、功效模拟同一实现。
 *  - 留出阶段:变差序贯复用 `simDecide`(把样本门槛调到不可达,使它只跑变差序贯,检查点取它的 `harm_trace`);非劣效查看在「留出组首次 ≥ 门槛」与「到上限」两处,
 *    区间用 `constructInterval`,判据用 `protectiveFailures`。「到上限」与 `simDecide` 同口径:任一组到 `maxPerArm`(缺省下注入组 120 时留出组约 30)。
 *    这个口径下留出组的信息时间 t = 留出会话数 / 上限 ≤ 0.25,OBF 边界约 1e-5,变差序贯在留出阶段实际检不出、非劣效在契约界限下也凑不齐;
 *    状态机文字「留出组到上限(120 会话)」是另一种读法,需要 `simDecide` 支持「按对照组计上限」,本模块不另写序贯。`adoptedConfig` 可做敏感性分析。
 *  - 静态阶段 = `simMonitor`:转后 = 全部注入;转前缺省 = 此前两阶段的全部会话(含注入的,R21-8.4「转前 vs 转后」);
 *    `monitorBaseline: 'uninjected_pre'` 只取此前未注入的会话(敏感性分析)。
 *  - 回滚比例 = 在 stable 监视期被回滚的候选 / 注入阶段生效的候选(R21-7.12);监视期 = 伤害检出(R21-8.4①)那一段。监视期结束后的控制图回滚(R21-8.7)、
 *    留出阶段的回滚与到期都单独计数,不进分子。
 * 模型边界:见块 d 的 `SIM_MODEL_BOUNDARIES`;另不模拟 90 天日历上限。
 */
import type { AnalysisRandom } from '../analysis/rng.js';
import { cellOf } from '../analysis/stats.js';
import { buildStrata } from '../analysis/strata.js';
import type { Unit } from '../analysis/types.js';
import { generateSessions, type GenSpec } from './generate.js';
import { constructInterval } from './interval.js';
import { checkShard, clopperPearsonUpper, evaluateCandidate, repRandom } from './null-sim.js';
import {
  DEFAULT_SIM_CONFIG,
  protectiveFailures,
  simDecide,
  simIntervalRandom,
  type Bounds,
  type ProtectiveEvidence,
  type SimConfig,
  type SimFailure,
} from './sim-decide.js';
import {
  DEFAULT_MONITOR_CONFIG,
  simMonitor,
  type MonitorConfig,
  type MonitorDecision,
  type MonitorSession,
} from './sim-monitor.js';
import { SIM_AGENTS, type SimSession } from './sim-types.js';

/** 留出比例(R21-7.5:注入 0.8 / 留出 0.2) */
export const SIM_HOLDOUT_SHARE = 0.2;

/** 注入组上限为 `treatCap` 时对应的留出组人数(注入 0.8 / 留出 0.2) */
export function holdoutSessions(treatCap: number): number {
  return Math.round((treatCap * SIM_HOLDOUT_SHARE) / (1 - SIM_HOLDOUT_SHARE));
}

function stageRandom(random: AnalysisRandom, stage: string): AnalysisRandom {
  return { seed: `${random.seed}:${stage}`, stream: (l) => random.stream(`${stage}:${l}`) };
}

function mergeConfig(over: Partial<SimConfig> | undefined): SimConfig {
  return {
    ...DEFAULT_SIM_CONFIG,
    ...over,
    bounds: { ...DEFAULT_SIM_CONFIG.bounds, ...over?.bounds },
  };
}

function unitsOf(
  sessions: readonly SimSession[],
  value: (s: SimSession) => number | null,
  pooledProject = false,
): Unit[] {
  const out: Unit[] = [];
  for (const s of sessions) {
    const v = value(s);
    if (v !== null)
      out.push({ agent: s.agent, project: pooledProject ? '*' : s.project, arm: s.arm, v });
  }
  return out;
}

/**
 * 保护指标的区间证据。单位构造与 `simDecide` 同口径(C2 = log(1 + 值);C6 按 agent 分层;C3 对照事件不足 → 不构造);
 * 测试用「同一随机源、同一前缀下与 `simDecide` 的查看证据逐位相等」锁住,两处漂移即红。
 */
export function protectiveEvidence(
  sessions: readonly SimSession[],
  random: AnalysisRandom,
  cfg: SimConfig,
): ProtectiveEvidence {
  const c3Units = unitsOf(sessions, (s) => s.c3);
  const c3Events = buildStrata(c3Units)
    .strata.map(cellOf)
    .reduce((a, c) => a + c.s0, 0);
  const interval = (metric: 'c1' | 'c2' | 'c3' | 'c6', units: Unit[]): Bounds | null => {
    const r = constructInterval(units, metric, random, {
      alpha: 2 * cfg.alphaLook,
      permutations: cfg.permutations,
    });
    return r.status === 'undecidable' ? null : { lower: r.lower, upper: r.upper };
  };
  return {
    c1: interval(
      'c1',
      unitsOf(sessions, (s) => s.c1),
    ),
    c2: interval(
      'c2',
      unitsOf(sessions, (s) => (s.retry_chain_max === null ? null : Math.log1p(s.retry_chain_max))),
    ),
    c3: c3Events < cfg.minControlEventsC3 ? null : interval('c3', c3Units),
    c6: interval(
      'c6',
      unitsOf(sessions, (s) => (s.complete === null ? null : s.complete ? 1 : 0), true),
    ),
    control_c3_events: c3Events,
  };
}

export interface HoldoutResult {
  outcome: 'stable' | 'rolled_back' | 'expired' | 'pending';
  /** 定局时已经历的会话数 */
  sessions_used: number;
  failed: readonly SimFailure[];
}

/** 留出阶段(`treat` = 注入组,`control` = 留出组;时间顺序) */
export function evaluateHoldout(input: {
  sessions: readonly SimSession[];
  random: AnalysisRandom;
  c4Bytes: number | null;
  config?: Partial<SimConfig>;
}): HoldoutResult {
  const cfg = mergeConfig(input.config);
  // 下面要覆盖 minSessionsPerArm,所以先让块 d 校验一遍调用者给的原始配置(空会话,不做任何计算)
  simDecide({
    sessions: [],
    random: input.random,
    c4Bytes: input.c4Bytes,
    ...(input.config === undefined ? {} : { config: input.config }),
  });
  const harmRun = simDecide({
    sessions: input.sessions,
    random: input.random,
    c4Bytes: input.c4Bytes,
    // 样本门槛不可达 → simDecide 只跑变差序贯,不做任何正向查看
    config: { ...input.config, minSessionsPerArm: Number.MAX_SAFE_INTEGER },
  });
  const harmed = harmRun.outcome === 'harm';
  if (harmed && harmRun.harm?.metric === 'c4')
    return { outcome: 'rolled_back', sessions_used: 0, failed: [] };
  // 同一检查点上变差优先:越界的那个检查点不再做非劣效查看
  const trace = harmed ? harmRun.harm_trace.slice(0, -1) : harmRun.harm_trace;
  let looked = false;
  let failed: readonly SimFailure[] = ['sessions_below_min'];
  for (const [i, t] of trace.entries()) {
    const prefix = input.sessions.slice(0, t.n);
    const holdout = prefix.filter((s) => s.arm === 'control').length;
    const isCap = !harmed && harmRun.cap_reached && i === trace.length - 1;
    const isFirst = !looked && holdout >= cfg.minSessionsPerArm;
    if (!isFirst && !isCap) continue;
    looked = true;
    failed =
      holdout < cfg.minSessionsPerArm
        ? ['sessions_below_min']
        : protectiveFailures(
            protectiveEvidence(prefix, simIntervalRandom(input.random, t.k), cfg),
            cfg,
          );
    if (failed.length === 0) return { outcome: 'stable', sessions_used: t.n, failed };
  }
  if (harmed)
    return {
      outcome: 'rolled_back',
      sessions_used: harmRun.harm_trace.at(-1)?.n ?? 0,
      failed: [],
    };
  if (!harmRun.cap_reached)
    return { outcome: 'pending', sessions_used: input.sessions.length, failed };
  return { outcome: 'expired', sessions_used: harmRun.harm_trace.at(-1)?.n ?? 0, failed };
}

/** 按权重把 `total` 个名额分给各项(最大余数法:合计恰为 `total`,每项与精确份额差 < 1;余数相同取靠前者) */
function apportion(total: number, weights: readonly number[]): number[] {
  const sum = weights.reduce((a, w) => a + w, 0);
  const exact = weights.map((w) => (total * w) / sum);
  const out = exact.map(Math.floor);
  const order = exact
    .map((x, i) => ({ i, rest: x - Math.floor(x) }))
    .sort((a, b) => b.rest - a.rest || a.i - b.i);
  const left = total - out.reduce((a, x) => a + x, 0);
  for (const { i } of order.slice(0, left)) out[i] = (out[i] as number) + 1;
  return out;
}

/** 按注入阶段的层比例造另一阶段的层规格:注入组合计恰为 `treat`,留出组合计恰为 `control` */
export function stageStrata(spec: GenSpec, treat: number, control: number): GenSpec['strata'] {
  const weights = spec.strata.map((s) => s.n_treat + s.n_control);
  if (!weights.some((w) => w > 0)) throw new RangeError('chain: 生成规格没有任何会话');
  const t = apportion(treat, weights);
  const c = apportion(control, weights);
  return spec.strata.map((s, i) => ({
    agent: s.agent,
    project: s.project,
    n_treat: t[i] as number,
    n_control: c[i] as number,
  }));
}

/** 静态阶段的层规格:全部注入;每个出现过的 agent 各 `perAgent` 个转后会话(`simMonitor` 按 agent 独立监视) */
export function staticStrata(spec: GenSpec, perAgent: number): GenSpec['strata'] {
  return SIM_AGENTS.flatMap((agent) => {
    const strata = spec.strata.filter((s) => s.agent === agent && s.n_treat + s.n_control > 0);
    return strata.length === 0 ? [] : stageStrata({ ...spec, strata }, perAgent, 0);
  });
}

export type ChainOutcome =
  | 'canary_no_adopt'
  | 'canary_harm'
  | 'adopted_rolled_back'
  | 'adopted_expired'
  | 'adopted_pending'
  | 'stable_rolled_back'
  | 'stable_chart_rolled_back'
  | 'stable_survived';

/** 静态监视结果归类:任一 agent 在监视期内检出伤害 → 进回滚比例分子;只有控制图(监视期之后)越限 → 单列 */
export function staticOutcome(
  monitor: MonitorDecision,
): 'stable_rolled_back' | 'stable_chart_rolled_back' | 'stable_survived' {
  // MUTATION-ANCHOR: chain_sim_monitor_disabled
  if (monitor.agents.some((a) => a.cause?.kind === 'harm')) return 'stable_rolled_back';
  return monitor.rolled_back ? 'stable_chart_rolled_back' : 'stable_survived';
}

export interface ChainInput {
  /** 注入阶段的生成规格(层与各组人数、各指标发生率与率比) */
  spec: GenSpec;
  /** 静态阶段的效应(缺省 = `spec`;层比例仍取 `spec`) */
  staticSpec?: GenSpec;
  seed: string;
  reps: number;
  firstRep?: number;
  c4Bytes: number | null;
  config?: Partial<SimConfig>;
  /** 留出阶段的接缝(缺省 = `config`) */
  adoptedConfig?: Partial<SimConfig>;
  monitorConfig?: Partial<MonitorConfig>;
  monitorBaseline?: 'all_pre' | 'uninjected_pre';
}

const toMonitor = (s: SimSession, phase: 'pre' | 'post'): MonitorSession => ({
  agent: s.agent,
  project: s.project,
  phase,
  c1: s.c1,
  c3: s.c3,
  retry_chain_max: s.retry_chain_max,
  complete: s.complete,
});

/** 静态阶段之前的结果:候选已在注入 / 留出阶段定局,或进了 stable(带两阶段实际经历的会话) */
export type ChainPrefix =
  | { done: Exclude<ChainOutcome, `stable_${string}`> }
  | { done: null; before: readonly SimSession[] };

type CandidateChainInput = Omit<ChainInput, 'reps' | 'firstRep'>;

/** 注入 + 留出两阶段(不读 `staticSpec` / `monitorConfig` / `monitorBaseline`) */
export function runChainPrefix(input: CandidateChainInput, rep: number): ChainPrefix {
  const random = repRandom(input.seed, rep);
  const canary = generateSessions(input.spec, random, 'gen');
  const first = evaluateCandidate({
    sessions: canary,
    random,
    c4Bytes: input.c4Bytes,
    ...(input.config === undefined ? {} : { config: input.config }),
  });
  if (first.outcome !== 'adopt')
    return { done: first.outcome === 'harm' ? 'canary_harm' : 'canary_no_adopt' };

  const adoptedConfig = input.adoptedConfig ?? input.config;
  const cap = mergeConfig(adoptedConfig).maxPerArm;
  const adoptedSpec: GenSpec = {
    ...input.spec,
    strata: stageStrata(input.spec, cap, holdoutSessions(cap)),
  };
  const adopted = generateSessions(adoptedSpec, random, 'adopted');
  const holdout = evaluateHoldout({
    sessions: adopted,
    random: stageRandom(random, 'holdout'),
    c4Bytes: input.c4Bytes,
    ...(adoptedConfig === undefined ? {} : { config: adoptedConfig }),
  });
  if (holdout.outcome !== 'stable') return { done: `adopted_${holdout.outcome}` };
  return {
    done: null,
    before: [...canary.slice(0, first.sessions_used), ...adopted.slice(0, holdout.sessions_used)],
  };
}

/** 静态监视阶段。随机源只由 (seed, rep) 按标签派生,所以与前两阶段是否在同一次调用里算无关 */
export function runStaticStage(
  input: CandidateChainInput,
  rep: number,
  before: readonly SimSession[],
): ChainOutcome {
  const random = repRandom(input.seed, rep);
  // 每个 agent 的转后会话 = 监视期的两倍:前一半做伤害检出,后一半进控制图
  const monitorPost =
    input.monitorConfig?.monitorPostSessions ?? DEFAULT_MONITOR_CONFIG.monitorPostSessions;
  const staticSpec = input.staticSpec ?? input.spec;
  const staticSessions = generateSessions(
    { ...staticSpec, strata: staticStrata(input.spec, 2 * monitorPost) },
    random,
    'static',
  );
  const pre =
    input.monitorBaseline === 'uninjected_pre' ? before.filter((s) => s.arm === 'control') : before;
  const monitor = simMonitor({
    sessions: [
      ...pre.map((s) => toMonitor(s, 'pre')),
      ...staticSessions.map((s) => toMonitor(s, 'post')),
    ],
    random: stageRandom(random, 'static'),
    ...(input.monitorConfig === undefined ? {} : { config: input.monitorConfig }),
  });
  return staticOutcome(monitor);
}

/** 一个候选走完全链 */
export function runChainCandidate(input: CandidateChainInput, rep: number): ChainOutcome {
  const prefix = runChainPrefix(input, rep);
  return prefix.done ?? runStaticStage(input, rep, prefix.before);
}

export interface ChainSummary {
  reps: number;
  /** 注入阶段生效的候选数(无效果场景下 = 误生效数) */
  adopted: number;
  canary_harm: number;
  adopted_rolled_back: number;
  adopted_expired: number;
  adopted_pending: number;
  stable: number;
  /** stable 监视期内被回滚的候选数 */
  rolled_back: number;
  /** 监视期之后被控制图回滚的候选数(不进回滚比例) */
  chart_rolled_back: number;
  /** `rolled_back / adopted`;没有生效候选时为 `null`(不是 0,也不是通过) */
  rollback_share: number | null;
  /** 生效率的单侧 Clopper–Pearson 上界 */
  cp_upper: number;
}

export function summarizeChain(outcomes: readonly ChainOutcome[]): ChainSummary {
  const n = (o: ChainOutcome): number => outcomes.filter((x) => x === o).length;
  const rolledBack = n('stable_rolled_back');
  const chartRolledBack = n('stable_chart_rolled_back');
  const stable = rolledBack + chartRolledBack + n('stable_survived');
  const adoptedRolledBack = n('adopted_rolled_back');
  const expired = n('adopted_expired');
  const pending = n('adopted_pending');
  const adopted = stable + adoptedRolledBack + expired + pending;
  return {
    reps: outcomes.length,
    adopted,
    canary_harm: n('canary_harm'),
    adopted_rolled_back: adoptedRolledBack,
    adopted_expired: expired,
    adopted_pending: pending,
    stable,
    rolled_back: rolledBack,
    chart_rolled_back: chartRolledBack,
    // MUTATION-ANCHOR: chain_sim_rollback_denominator_wrong
    rollback_share: adopted === 0 ? null : rolledBack / adopted,
    cp_upper: clopperPearsonUpper(adopted, outcomes.length),
  };
}

export function runChain(input: ChainInput): ChainSummary & { seed: string } {
  const first = input.firstRep ?? 0;
  checkShard('runChain', input.reps, first);
  const outcomes: ChainOutcome[] = [];
  for (let rep = first; rep < first + input.reps; rep++)
    outcomes.push(runChainCandidate(input, rep));
  return { seed: input.seed, ...summarizeChain(outcomes) };
}
