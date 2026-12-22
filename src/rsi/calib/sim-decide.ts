/**
 * V1.5 块 d:模拟版正向决策函数 `simDecide`(docs/contracts.md R21-7.3、R21-7.4、R21-7.4a、R21-7.6、R21-7.13、§21.7a、R21-25.6)。
 * V1.5 校准用,**不接任何判定**(`RSI_DECIDE_BETTER_ENABLED` 与本模块无关);不得被 `assemble*`、`personal/**`、`canary/**`、`worker*`、`hook-entry.ts`、`l0/**` 引用。
 *
 * 判生效的整套规则(只在两个时点查看,各单侧 α = `RSI_ALPHA_BETTER_LOOK` = 0.025,即双侧 95% 区间口径):
 *  - 查看时点:检查点 = 每 `RSI_LOOK_EVERY` 个有观测会话(与变差序贯同一节奏);「门槛首次满足」的检查点是第一次查看,「到上限」(任一组到 `RSI_MAX_SESSIONS_PER_ARM`)是第二次;
 *    两者重合只算一次。门槛不满足就不查看(不消耗查看)。
 *  - 三重门槛:每组会话 ≥ `minSessionsPerArm`;对照组主判据事件 ≥ `RSI_MIN_CONTROL_EVENTS`(分层后可用层内);主判据率比的双侧 90% 区间宽度 ≤ `RSI_MAX_RR_CI_WIDTH`(区间任一端 `null` = 不满足)。
 *  - 主判据:单侧置换 p(变好方向)≤ 0.025 且双侧 95% 区间上界 ≤ `RSI_RR_BETTER_UPPER`(0.7)。p 落在 (0.025, 0.05] 不生效。
 *  - 保护指标非劣效:C1、C2、C3 率比 / 几何均值比的双侧 95% 区间上界**严格小于**界限,C6 差值(control − treat,百分点)上界严格小于界限;区间不可判或任一端 `null` = 不满足。
 *    C3 对照组事件 < `RSI_MIN_CONTROL_EVENTS_C3` → C3 不可判 → 不生效。C5 在 V1.5 恒不可用,输入里即使有也不读。
 *  - C4 未越限(`null` = 取不到 = 不满足;越限是变差,直接 `harm`);每会话工具调用数降幅 ≤ `RSI_TOOLCALL_DROP_SUSPECT`(两组任一缺 = 不满足)。
 *  - 变差序贯(与生产同一份计算):每个检查点对 C1、C2、C3、C6 做单侧置换检验,边界取 OBF 累计 α*(t),每项 α = `ALPHA_PER_METRIC`;越界 → `harm`(不生效)。
 * 分层、统计量、置换、OBF 一律直接调用 `analysis/{strata,stats,permute,math}.ts`,区间一律调用 `calib/interval.ts`,本文件**不另写统计**。
 * 随机源经 {@link AnalysisRandom} 注入,种子写进结果;同种子同输入同结论。缺任一输入(指标缺失、两组零事件)一律「证据不足」,不生效。
 * 随机流:每个检查点单独派生区间随机源({@link simIntervalRandom}),置换检验的标签带检查点 / 查看序号。
 * 简化(契约未定处):查看节奏按总会话数每 10 个一次;主判据事件与 C3 事件按分层后可用层计;所有会话资格成立。
 */
import {
  RSI_LOOK_EVERY,
  RSI_MAX_RR_CI_WIDTH,
  RSI_MAX_SESSIONS_PER_ARM,
  RSI_MIN_CONTROL_EVENTS,
  RSI_MIN_CONTROL_EVENTS_C3,
  RSI_MIN_SESSIONS_PER_ARM,
  RSI_PERMUTATIONS,
  RSI_PROTECT_BOUNDS,
  RSI_RR_BETTER_UPPER,
  RSI_ALPHA_BETTER_LOOK,
  RSI_TOOLCALL_DROP_SUSPECT,
} from '../../contracts/rsi.js';
import { informationTime, obfCumulativeAlpha } from '../analysis/math.js';
import { permutationP } from '../analysis/permute.js';
import type { AnalysisRandom } from '../analysis/rng.js';
import { cellOf, totalValue, type StatKind } from '../analysis/stats.js';
import { buildStrata, type Stratum } from '../analysis/strata.js';
import { ALPHA_PER_METRIC, type Unit } from '../analysis/types.js';
import { INTERVAL_ALPHA_90 } from './grid.js';
import { constructInterval, type IntervalResult } from './interval.js';
import { SIM_AGENTS, type SimSession } from './sim-types.js';

/** 契约常量的集合(R21-7.1:不可配置)。**仅为模拟的接缝**:校准扫界限 / 用小置换次数跑夹具;缺省全取契约常量 */
export interface SimConfig {
  permutations: number;
  lookEvery: number;
  maxPerArm: number;
  minSessionsPerArm: number;
  minControlEvents: number;
  minControlEventsC3: number;
  maxWidth90: number;
  betterUpper: number;
  /** 每次正向查看的单侧 α;区间口径 = 双侧 2α */
  alphaLook: number;
  toolcallDropMax: number;
  bounds: { c1_rr: number; c2_gmr: number; c3_rr: number; c6_pp: number };
  c4LimitBytes: number;
}

export const DEFAULT_SIM_CONFIG: SimConfig = Object.freeze({
  permutations: RSI_PERMUTATIONS,
  lookEvery: RSI_LOOK_EVERY,
  maxPerArm: RSI_MAX_SESSIONS_PER_ARM,
  minSessionsPerArm: RSI_MIN_SESSIONS_PER_ARM.medium,
  minControlEvents: RSI_MIN_CONTROL_EVENTS,
  minControlEventsC3: RSI_MIN_CONTROL_EVENTS_C3,
  maxWidth90: RSI_MAX_RR_CI_WIDTH,
  // MUTATION-ANCHOR: sim_better_bound_loosened
  betterUpper: RSI_RR_BETTER_UPPER,
  // MUTATION-ANCHOR: sim_look_alpha_used_whole
  alphaLook: RSI_ALPHA_BETTER_LOOK,
  toolcallDropMax: RSI_TOOLCALL_DROP_SUSPECT,
  bounds: Object.freeze({
    c1_rr: RSI_PROTECT_BOUNDS.c1_rr,
    c2_gmr: RSI_PROTECT_BOUNDS.c2_gmr,
    c3_rr: RSI_PROTECT_BOUNDS.c3_rr,
    c6_pp: RSI_PROTECT_BOUNDS.c6_pp,
  }),
  c4LimitBytes: RSI_PROTECT_BOUNDS.c4_canary_bytes,
});

/** 区间的两端(`null` = unbounded,不是截断值);整个区间不可判用外层 `null` 表示 */
export interface Bounds {
  lower: number | null;
  upper: number | null;
}

export const SIM_FAILURES = Object.freeze([
  'sessions_below_min',
  'primary_events_below_min',
  'primary_ci_undecidable',
  'primary_ci_too_wide',
  'primary_undecidable',
  'primary_not_significant',
  'primary_upper_too_high',
  'c1_undecidable',
  'c1_not_noninferior',
  'c2_undecidable',
  'c2_not_noninferior',
  'c3_events_below_floor',
  'c3_undecidable',
  'c3_not_noninferior',
  'c6_undecidable',
  'c6_not_noninferior',
  'c4_unavailable',
  'c4_exceeded',
  'toolcalls_unavailable',
  'toolcalls_drop_too_large',
] as const);
export type SimFailure = (typeof SIM_FAILURES)[number];

/** 不生效的原因里属于「证据不足」(缺指标 / 不可判 / 门槛未满足)的码;其余是「证据足够但不满足」 */
const INSUFFICIENT: ReadonlySet<SimFailure> = new Set<SimFailure>([
  'sessions_below_min',
  'primary_events_below_min',
  'primary_ci_undecidable',
  'primary_ci_too_wide',
  'primary_undecidable',
  'c1_undecidable',
  'c2_undecidable',
  'c3_events_below_floor',
  'c3_undecidable',
  'c6_undecidable',
  'c4_unavailable',
  'toolcalls_unavailable',
]);

// --- 判据谓词(纯函数;simDecide 与测试共用同一份) ---

export interface GateCounts {
  treat_sessions: number;
  control_sessions: number;
  control_primary_events: number;
}

/** 三重门槛的前两项(会话数、对照组主判据事件) */
export function gateCountFailures(
  g: GateCounts,
  cfg: SimConfig = DEFAULT_SIM_CONFIG,
): SimFailure[] {
  const out: SimFailure[] = [];
  if (!(g.treat_sessions >= cfg.minSessionsPerArm && g.control_sessions >= cfg.minSessionsPerArm))
    out.push('sessions_below_min');
  // MUTATION-ANCHOR: sim_threshold_events_off
  if (!(g.control_primary_events >= cfg.minControlEvents)) out.push('primary_events_below_min');
  return out;
}

/** 三重门槛的第三项:主判据率比双侧 90% 区间宽度 ≤ 上限(任一端 `null` 或整体不可判 = 不满足) */
export function gateWidthFailures(
  ci90: Bounds | null,
  cfg: SimConfig = DEFAULT_SIM_CONFIG,
): SimFailure[] {
  if (ci90 === null) return ['primary_ci_undecidable'];
  if (ci90.lower === null || ci90.upper === null) return ['primary_ci_too_wide'];
  return ci90.upper - ci90.lower <= cfg.maxWidth90 ? [] : ['primary_ci_too_wide'];
}

/** 主判据之一:单侧 p ≤ α_look(`null` = 不可判;p 落在 (α_look, 2·α_look] 不生效) */
export function primaryPFailures(
  p: number | null,
  cfg: SimConfig = DEFAULT_SIM_CONFIG,
): SimFailure[] {
  if (p === null) return ['primary_undecidable'];
  return p <= cfg.alphaLook ? [] : ['primary_not_significant'];
}

/** 主判据之二:双侧 95% 区间上界 ≤ 0.7(整体不可判 = 不可判;上界 `null` = 不满足) */
export function primaryCiFailures(
  ci95: Bounds | null,
  cfg: SimConfig = DEFAULT_SIM_CONFIG,
): SimFailure[] {
  if (ci95 === null) return ['primary_undecidable'];
  return ci95.upper !== null && ci95.upper <= cfg.betterUpper ? [] : ['primary_upper_too_high'];
}

export function primaryFailures(
  p: number | null,
  ci95: Bounds | null,
  cfg: SimConfig = DEFAULT_SIM_CONFIG,
): SimFailure[] {
  return [...primaryPFailures(p, cfg), ...primaryCiFailures(ci95, cfg)];
}

export interface ProtectiveEvidence {
  c1: Bounds | null;
  c2: Bounds | null;
  c3: Bounds | null;
  c6: Bounds | null;
  control_c3_events: number;
}

type NiVerdict = 'ok' | 'undecidable' | 'fail';
function noninferior(b: Bounds | null, bound: number): NiVerdict {
  if (b === null) return 'undecidable';
  // MUTATION-ANCHOR: sim_null_bound_satisfied
  return b.upper !== null && b.upper < bound ? 'ok' : 'fail';
}

/** C1、C2、C3、C6 非劣效(上界严格小于界限);C3 另有对照组事件门槛。C5 不参与 */
export function protectiveFailures(
  e: ProtectiveEvidence,
  cfg: SimConfig = DEFAULT_SIM_CONFIG,
): SimFailure[] {
  // MUTATION-ANCHOR: sim_noninferiority_skipped
  const out: SimFailure[] = [];
  const push = (v: NiVerdict, undecidable: SimFailure, fail: SimFailure): void => {
    if (v === 'undecidable') out.push(undecidable);
    else if (v === 'fail') out.push(fail);
  };
  push(noninferior(e.c1, cfg.bounds.c1_rr), 'c1_undecidable', 'c1_not_noninferior');
  push(noninferior(e.c2, cfg.bounds.c2_gmr), 'c2_undecidable', 'c2_not_noninferior');
  if (Number.isNaN(e.control_c3_events)) out.push('c3_events_below_floor');
  // MUTATION-ANCHOR: sim_c3_floor_ignored
  if (e.control_c3_events < cfg.minControlEventsC3) out.push('c3_events_below_floor');
  else push(noninferior(e.c3, cfg.bounds.c3_rr), 'c3_undecidable', 'c3_not_noninferior');
  push(noninferior(e.c6, cfg.bounds.c6_pp), 'c6_undecidable', 'c6_not_noninferior');
  return out;
}

/** C4 与工具调用降幅:越限 / 取不到 = 不满足(降幅 = 1 − 处理组均值 / 对照组均值) */
export function guardFailures(
  c4Bytes: number | null,
  toolDrop: number | null,
  cfg: SimConfig = DEFAULT_SIM_CONFIG,
): SimFailure[] {
  const out: SimFailure[] = [];
  if (c4Bytes === null || Number.isNaN(c4Bytes)) out.push('c4_unavailable');
  else if (c4Bytes > cfg.c4LimitBytes) out.push('c4_exceeded');
  if (toolDrop === null || Number.isNaN(toolDrop)) out.push('toolcalls_unavailable');
  // MUTATION-ANCHOR: sim_toolcall_drop_ignored
  else if (toolDrop > cfg.toolcallDropMax) out.push('toolcalls_drop_too_large');
  return out;
}

export interface LookEvidence extends GateCounts, ProtectiveEvidence {
  ci90: Bounds | null;
  primary_p: number | null;
  primary_ci95: Bounds | null;
  c4_bytes: number | null;
  tool_drop: number | null;
}

/** 一次正向查看的整套判据(全部谓词的并集;空 = 生效)。simDecide 逐阶段短路,结论与它一致 */
export function judgeEffect(e: LookEvidence, cfg: SimConfig = DEFAULT_SIM_CONFIG): SimFailure[] {
  return [
    ...gateCountFailures(e, cfg),
    ...gateWidthFailures(e.ci90, cfg),
    ...guardFailures(e.c4_bytes, e.tool_drop, cfg),
    ...primaryFailures(e.primary_p, e.primary_ci95, cfg),
    ...protectiveFailures(e, cfg),
  ];
}

// --- 输入 / 输出 ---

export interface SimDecideInput {
  /** 时间顺序的会话(每个都是被随机、有完整观测的会话) */
  sessions: readonly SimSession[];
  random: AnalysisRandom;
  /** 每个 treat 会话的注入字节数;`null` = 取不到 */
  c4Bytes: number | null;
  /** C5 在 V1.5 恒不可用:即使给了也**不读**(绑定测试:有无它结论逐位相同) */
  c5?: unknown;
  config?: Partial<SimConfig>;
}

export type SimOutcome = 'adopt' | 'harm' | 'no_adopt';
export type SimReason =
  | 'effective'
  | 'harm_c1'
  | 'harm_c2'
  | 'harm_c3'
  | 'harm_c4'
  | 'harm_c6'
  | 'insufficient_evidence'
  | 'not_effective'
  | 'pending';

export interface HarmMetricTrace {
  metric: 'c1' | 'c2' | 'c3' | 'c6';
  status: 'tested' | 'insufficient' | 'no_usable_strata';
  p: number | null;
  label: string;
  crossed: boolean;
}
export interface HarmTrace {
  k: number;
  n: number;
  t: number;
  boundary: number;
  metrics: readonly HarmMetricTrace[];
}
export interface LookTrace {
  /** 第几次正向查看(1 或 2) */
  look: number;
  k: number;
  n: number;
  /** 本次查看的证据(逐阶段短路:没算到的字段缺键,以 `failed` 为准) */
  evidence: Partial<LookEvidence>;
  failed: readonly SimFailure[];
  primary_p_label: string;
}

export interface SimDecision {
  outcome: SimOutcome;
  reason: SimReason;
  /** 最后一次评估(查看或门槛检查)不满足的判据;生效 / 变差时为空 */
  failed: readonly SimFailure[];
  /** 已做的正向查看次数(0–2) */
  looks: number;
  /** 按数据排出的检查点总数(计划值,提前退出时大于实际执行到的个数;实际执行到的见 `harm_trace.length`) */
  checkpoints: number;
  /** 数据里是否有一组到了上限(`maxPerArm`);与「是否执行到上限查看」无关 */
  cap_reached: boolean;
  seed: string;
  harm: {
    metric: 'c1' | 'c2' | 'c3' | 'c4' | 'c6';
    k: number;
    p: number | null;
    boundary: number | null;
  } | null;
  harm_trace: readonly HarmTrace[];
  look_trace: readonly LookTrace[];
}

const HARM_KIND: Readonly<Record<'c1' | 'c2' | 'c3' | 'c6', StatKind>> = Object.freeze({
  c1: 'mh_rr',
  c2: 'mean_diff',
  c3: 'mh_rr',
  c6: 'completeness_diff',
});
const HARM_METRICS = ['c1', 'c2', 'c3', 'c6'] as const;

function resolveConfig(over: Partial<SimConfig> | undefined): SimConfig {
  const cfg: SimConfig = {
    ...DEFAULT_SIM_CONFIG,
    ...over,
    bounds: { ...DEFAULT_SIM_CONFIG.bounds, ...over?.bounds },
  };
  for (const k of ['permutations', 'lookEvery', 'maxPerArm', 'minSessionsPerArm'] as const)
    if (!Number.isSafeInteger(cfg[k]) || cfg[k] < 1)
      throw new RangeError(`simDecide: config.${k} 须为正整数`);
  for (const k of ['minControlEvents', 'minControlEventsC3'] as const)
    if (!Number.isSafeInteger(cfg[k]) || cfg[k] < 0)
      throw new RangeError(`simDecide: config.${k} 须为非负整数`);
  if (!(cfg.alphaLook > 0 && cfg.alphaLook < 0.25))
    throw new RangeError('simDecide: config.alphaLook 须在 (0, 0.25) 内');
  for (const k of ['c1_rr', 'c2_gmr', 'c3_rr', 'c6_pp'] as const)
    if (!Number.isFinite(cfg.bounds[k]))
      throw new RangeError(`simDecide: config.bounds.${k} 须为有限数`);
  for (const k of ['maxWidth90', 'betterUpper', 'toolcallDropMax', 'c4LimitBytes'] as const)
    if (!Number.isFinite(cfg[k]) || cfg[k] < 0)
      throw new RangeError(`simDecide: config.${k} 须为非负有限数`);
  return cfg;
}

const isCount = (x: number | null): boolean => x === null || (Number.isSafeInteger(x) && x >= 0);

function checkSessions(sessions: readonly SimSession[]): void {
  for (const s of sessions) {
    if (!SIM_AGENTS.includes(s.agent)) throw new RangeError('simDecide: 只模拟 claude 与 pi');
    if (s.arm !== 'treat' && s.arm !== 'control') throw new RangeError('simDecide: 未知的组别');
    if (!(
      isCount(s.primary) &&
      isCount(s.c1) &&
      isCount(s.c3) &&
      isCount(s.retry_chain_max) &&
      isCount(s.tool_calls)
    ))
      throw new RangeError('simDecide: 计数取值须为非负整数或 null');
    if (s.complete !== null && typeof s.complete !== 'boolean')
      throw new RangeError('simDecide: complete 须为布尔或 null');
  }
}

type Pick = (s: SimSession) => number | null;
const PICK: Readonly<Record<'primary' | 'c1' | 'c2' | 'c3', Pick>> = Object.freeze({
  primary: (s) => s.primary,
  c1: (s) => s.c1,
  c3: (s) => s.c3,
  c2: (s) => (s.retry_chain_max === null ? null : Math.log1p(s.retry_chain_max)),
});

function unitsOf(sessions: readonly SimSession[], pick: Pick): Unit[] {
  const out: Unit[] = [];
  for (const s of sessions) {
    const v = pick(s);
    if (v !== null) out.push({ agent: s.agent, project: s.project, arm: s.arm, v });
  }
  return out;
}

/** C6:每个会话一条账行(完整 = 1),无项目,按 agent 分层(与生产同口径) */
function c6Units(sessions: readonly SimSession[]): Unit[] {
  const out: Unit[] = [];
  for (const s of sessions)
    if (s.complete !== null)
      out.push({ agent: s.agent, project: '*', arm: s.arm, v: s.complete ? 1 : 0 });
  return out;
}

/**
 * 第 `k` 个检查点上区间构造用的随机源:`constructInterval` 按指标取固定标签,不加前缀会让各检查点复用同一串随机数。
 * 同一检查点的 90% 与 95% 区间**故意**共用(公共随机数,保证两者嵌套)。
 */
export function simIntervalRandom(random: AnalysisRandom, k: number): AnalysisRandom {
  return { seed: random.seed, stream: (label) => random.stream(`sim-ci:${k}:${label}`) };
}

const boundsOf = (r: IntervalResult): Bounds | null =>
  r.status === 'undecidable' ? null : { lower: r.lower, upper: r.upper };

/** 变好方向的单侧 p:两组对调后「统计量 ≥ 观测」的置换 p(统计量越大越差,对调后越大 = 处理组越好) */
const swapArms = (strata: readonly Stratum[]): Stratum[] =>
  strata.map((s) => ({ ...s, treat: s.control, control: s.treat }));

function toolDropOf(prefix: readonly SimSession[]): number | null {
  const sum = { treat: 0, control: 0 };
  const n = { treat: 0, control: 0 };
  for (const s of prefix) {
    if (s.tool_calls === null) continue;
    sum[s.arm] += s.tool_calls;
    n[s.arm] += 1;
  }
  if (n.treat === 0 || n.control === 0 || sum.control === 0) return null;
  return 1 - sum.treat / n.treat / (sum.control / n.control);
}

const classify = (failed: readonly SimFailure[]): SimReason =>
  failed.some((f) => INSUFFICIENT.has(f)) ? 'insufficient_evidence' : 'not_effective';

export function simDecide(input: SimDecideInput): SimDecision {
  const cfg = resolveConfig(input.config);
  const { sessions, random } = input;
  checkSessions(sessions);
  if (input.c4Bytes !== null && !(Number.isFinite(input.c4Bytes) && input.c4Bytes >= 0))
    throw new RangeError('simDecide: c4Bytes 须为非负有限数或 null');
  const base = { seed: random.seed };
  const harmTrace: HarmTrace[] = [];
  const lookTrace: LookTrace[] = [];
  const done = (
    outcome: SimOutcome,
    reason: SimReason,
    p: {
      failed?: readonly SimFailure[];
      looks: number;
      checkpoints: number;
      capReached: boolean;
      harm?: SimDecision['harm'];
    },
  ): SimDecision => ({
    outcome,
    reason,
    failed: p.failed ?? [],
    looks: p.looks,
    checkpoints: p.checkpoints,
    cap_reached: p.capReached,
    ...base,
    harm: p.harm ?? null,
    harm_trace: harmTrace,
    look_trace: lookTrace,
  });

  // 到上限:任一组会话数到 maxPerArm 的那个前缀
  let capLen: number | null = null;
  const seen = { treat: 0, control: 0 };
  for (let i = 0; i < sessions.length; i++) {
    seen[(sessions[i] as SimSession).arm] += 1;
    if (seen.treat >= cfg.maxPerArm || seen.control >= cfg.maxPerArm) {
      capLen = i + 1;
      break;
    }
  }
  // C4 绝对上限:越限即变差(不看别的)
  const anyTreat = sessions.some((s) => s.arm === 'treat');
  if (anyTreat && input.c4Bytes !== null && input.c4Bytes > cfg.c4LimitBytes)
    return done('harm', 'harm_c4', {
      looks: 0,
      checkpoints: 0,
      capReached: capLen !== null,
      harm: { metric: 'c4', k: 0, p: null, boundary: null },
    });

  const horizon = capLen ?? sessions.length;
  const checkpoints: number[] = [];
  for (let n = cfg.lookEvery; n <= horizon; n += cfg.lookEvery) checkpoints.push(n);
  if (capLen !== null && checkpoints[checkpoints.length - 1] !== capLen) checkpoints.push(capLen);

  let looks = 0;
  let firstDone = false;
  let failed: readonly SimFailure[] = ['sessions_below_min'];
  for (const [idx, n] of checkpoints.entries()) {
    const k = idx + 1;
    const prefix = sessions.slice(0, n);
    const controlN = prefix.filter((s) => s.arm === 'control').length;
    const treatN = n - controlN;

    // 变差序贯(每个检查点;越界 → harm)
    const t = informationTime(controlN, cfg.maxPerArm);
    const boundary = obfCumulativeAlpha(ALPHA_PER_METRIC, t);
    const metrics: HarmMetricTrace[] = [];
    // MUTATION-ANCHOR: sim_harm_sequential_skipped
    for (const m of HARM_METRICS) {
      const label = `sim-harm:${m}:${k}`;
      const units = m === 'c6' ? c6Units(prefix) : unitsOf(prefix, PICK[m]);
      const built = buildStrata(units);
      if (built.strata.length === 0) {
        metrics.push({ metric: m, status: 'no_usable_strata', p: null, label, crossed: false });
        continue;
      }
      if (m !== 'c6' && totalValue(built.strata.map(cellOf)) === 0) {
        metrics.push({ metric: m, status: 'insufficient', p: null, label, crossed: false });
        continue;
      }
      // MUTATION-ANCHOR: sim_stats_reimplemented
      const r = permutationP(built.strata, HARM_KIND[m], cfg.permutations, random.stream(label));
      metrics.push({ metric: m, status: 'tested', p: r.p, label, crossed: r.p <= boundary });
    }
    harmTrace.push({ k, n, t, boundary, metrics });
    const hit = metrics.find((x) => x.crossed);
    if (hit !== undefined)
      return done('harm', `harm_${hit.metric}`, {
        looks,
        checkpoints: checkpoints.length,
        capReached: capLen !== null,
        harm: { metric: hit.metric, k, p: hit.p, boundary },
      });

    // 正向查看:门槛首次满足的检查点,或到上限
    const isCap = n === capLen;
    if (firstDone && !isCap) continue;
    const primaryBuilt = buildStrata(unitsOf(prefix, PICK.primary));
    const primaryCells = primaryBuilt.strata.map(cellOf);
    const controlEvents = primaryCells.reduce((a, c) => a + c.s0, 0);
    const counts: GateCounts = {
      treat_sessions: treatN,
      control_sessions: controlN,
      control_primary_events: controlEvents,
    };
    const countFail = gateCountFailures(counts, cfg);
    if (countFail.length > 0) {
      failed = countFail;
      continue;
    }
    const alpha2 = 2 * cfg.alphaLook;
    const primaryUnits = unitsOf(prefix, PICK.primary);
    // MUTATION-ANCHOR: sim_interval_stream_shared
    const ciRandom = simIntervalRandom(random, k);
    const ci90 = boundsOf(
      constructInterval(primaryUnits, 'primary', ciRandom, {
        alpha: INTERVAL_ALPHA_90,
        permutations: cfg.permutations,
      }),
    );
    const widthFail = gateWidthFailures(ci90, cfg);
    if (widthFail.length > 0) {
      failed = widthFail;
      continue;
    }
    // 三重门槛满足:这是一次正向查看
    firstDone = true;
    looks += 1;
    const evidence: Partial<LookEvidence> = { ...counts, ci90, c4_bytes: input.c4Bytes };
    const primaryLabel = `sim-look:${looks}:primary`;
    const trace = (f: readonly SimFailure[]): void => {
      lookTrace.push({
        look: looks,
        k,
        n,
        evidence: { ...evidence },
        failed: f,
        primary_p_label: primaryLabel,
      });
    };
    // 阶段 1:C4 与工具调用降幅(便宜)
    const toolDrop = toolDropOf(prefix);
    evidence.tool_drop = toolDrop;
    let stage = guardFailures(input.c4Bytes, toolDrop, cfg);
    if (stage.length === 0) {
      // 阶段 2:主判据 p 与 95% 区间
      const pBuilt = primaryBuilt.strata;
      const p =
        pBuilt.length === 0 || totalValue(primaryCells) === 0
          ? null
          : permutationP(swapArms(pBuilt), 'mh_rr', cfg.permutations, random.stream(primaryLabel))
              .p;
      evidence.primary_p = p;
      stage = primaryPFailures(p, cfg);
      if (stage.length === 0) {
        const ci95 = boundsOf(
          constructInterval(primaryUnits, 'primary', ciRandom, {
            alpha: alpha2,
            permutations: cfg.permutations,
          }),
        );
        evidence.primary_ci95 = ci95;
        stage = primaryCiFailures(ci95, cfg);
      }
      if (stage.length === 0) {
        // 阶段 3:保护指标非劣效(C5 不参与)
        const c3Built = buildStrata(unitsOf(prefix, PICK.c3));
        const c3Events = c3Built.strata.map(cellOf).reduce((a, c) => a + c.s0, 0);
        const interval = (metric: 'c1' | 'c2' | 'c3' | 'c6', units: Unit[]): Bounds | null =>
          boundsOf(
            constructInterval(units, metric, ciRandom, {
              alpha: alpha2,
              permutations: cfg.permutations,
            }),
          );
        const prot: ProtectiveEvidence = {
          c1: interval('c1', unitsOf(prefix, PICK.c1)),
          c2: interval('c2', unitsOf(prefix, PICK.c2)),
          c3: c3Events < cfg.minControlEventsC3 ? null : interval('c3', unitsOf(prefix, PICK.c3)),
          c6: interval('c6', c6Units(prefix)),
          control_c3_events: c3Events,
        };
        Object.assign(evidence, prot);
        stage = protectiveFailures(prot, cfg);
      }
    }
    trace(stage);
    failed = stage;
    if (stage.length === 0)
      return done('adopt', 'effective', {
        looks,
        checkpoints: checkpoints.length,
        capReached: capLen !== null,
      });
  }
  const capReached = capLen !== null;
  return done('no_adopt', capReached ? classify(failed) : 'pending', {
    failed,
    looks,
    checkpoints: checkpoints.length,
    capReached,
  });
}
