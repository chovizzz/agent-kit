/**
 * V1.5 块 g:C6 缺失机制(R21-25.7 ⑥;计划 §4 g)。纯函数,无 I/O;随机源由调用方注入,种子写进结果。
 *
 *  - 输入每行 = 一个被随机的会话(C6 分母单位),`complete = false` 即「标记取不回」(缺失)。
 *  - 检验:缺失是否随 arm / agent / 项目 / 时间变化。每个维度做一次**双侧分层置换检验**(分层、统计量、置换全部复用 `analysis/{strata,stats,permute}.ts`):
 *      arm:按 agent 分层,统计量 = 完整率差(`completeness_diff`);
 *      agent:以 arm 分层,排序第一的 agent 对其余 agent;
 *      时间:以 agent × arm 分层,UTC 日中位数以前(含)对以后;
 *      项目:仅当每行都有项目(缺失会话通常关联不上项目,此时不可观测)且 ≥ 2 个项目:行数最多的项目对其余。
 *    保留层内 `complete` 全部恒定(含没有保留层)、分层后保留的会话数 < `RSI_CALIB_MIN_OBSERVED_SESSIONS`,或按层内人数算出的精确置换空间达不到阈值 → 该维度 `insufficient`(不算已检验)。
 *    各维度 p 做 Bonferroni(× 已检验的维度数,封顶 1)得总 p。
 *  - 结论(判据只引用块 a2 常量,不另设阈值):
 *      没有缺失行 → `not_applicable`,不输出 p;
 *      行数 < `RSI_CALIB_MIN_OBSERVED_SESSIONS`、全部缺失、没有任何可检验维度 → `inconclusive`;
 *      置换次数太少、使最小可达合并 p(2·维度数/(1+B))≥ `RSI_CALIB_MCAR_P_MIN` → `inconclusive`(检验无功效,不得记可忽略);
 *      总 p < `RSI_CALIB_MCAR_P_MIN` → `non_negligible`;
 *      否则 arm 维度不可检验 → `inconclusive`(MNAR 最关键的一侧没查过,不记可忽略),否则 `negligible`。
 *  - `worstCaseRateRatio`:Manski 式最坏情形边界(未分层的粗率比,只是敏感性,不是判据)。
 *  - `collectedThrough` 截断:只报告被截断(尚不可判)的行占比;契约没有给它的阈值,不进结论。
 */
import { AnalysisInputError, type Arm, type Unit } from '../analysis/types.js';
import { seededRandom, type AnalysisRandom } from '../analysis/rng.js';
import { buildStrata, type Stratum } from '../analysis/strata.js';
import {
  RSI_CALIB_MCAR_P_MIN,
  RSI_CALIB_MIN_OBSERVED_SESSIONS,
  RSI_PERMUTATIONS,
} from '../../contracts/rsi.js';
import { hasWithinStratumVariation, twoSidedPermutationP } from './two-sided.js';

export interface C6Line {
  agent: string;
  /** 缺失会话关联不上时为 `null` */
  project: string | null;
  arm: Arm;
  /** UTC 日序号(整数) */
  day: number;
  complete: boolean;
}

export const MISSINGNESS_DIMENSIONS = ['arm', 'agent', 'time', 'project'] as const;
export type MissingnessDimension = (typeof MISSINGNESS_DIMENSIONS)[number];
export type MissingnessConclusion =
  'negligible' | 'non_negligible' | 'not_applicable' | 'inconclusive';

export interface DimensionResult {
  dimension: MissingnessDimension;
  status: 'tested' | 'insufficient';
  p: number | null;
  dropped_sessions: number;
}

export interface ArmCounts {
  observed_sessions: number;
  events: number;
  missing_sessions: number;
  /** 单个会话事件数的上界(缺失会话在最坏情形下取它) */
  max_events_per_session: number;
}

export interface WorstCaseInterval {
  observed_only: number | null;
  lower: number | null;
  /** 控制组无事件且处理组有事件时为 `Infinity` */
  upper: number | null;
}

export interface MissingnessOptions {
  random?: AnalysisRandom;
  permutations?: number;
  /** `collectedThrough` 之后尚不可判、没进 C6 的行数(来自装配审计) */
  unjudgeableLines?: number;
  arms?: { treat: ArmCounts; control: ArmCounts };
}

export interface MissingnessResult {
  conclusion: MissingnessConclusion;
  /** `not_applicable` / `inconclusive`(无可检验维度)时为 `null` */
  p: number | null;
  seed: string;
  lines: number;
  missing: number;
  dimensions: DimensionResult[];
  truncation: { unjudgeable_lines: number; share: number };
  worst_case: WorstCaseInterval | null;
}

const PLACE = '-';

function validate(lines: readonly C6Line[]): void {
  for (const l of lines) {
    if (typeof l.agent !== 'string' || l.agent === '')
      throw new AnalysisInputError('c6 line agent');
    if (l.arm !== 'treat' && l.arm !== 'control') throw new AnalysisInputError('c6 line arm');
    if (!Number.isInteger(l.day)) throw new AnalysisInputError('c6 line day');
    if (l.project !== null && (typeof l.project !== 'string' || l.project === ''))
      throw new AnalysisInputError('c6 line project');
    if (typeof l.complete !== 'boolean') throw new AnalysisInputError('c6 line complete');
  }
}

const unit = (stratum: string, role: boolean, complete: boolean): Unit => ({
  agent: stratum,
  project: PLACE,
  arm: role ? 'treat' : 'control',
  v: complete ? 1 : 0,
});

/**
 * 精确置换空间够不够:单侧 p 不可能小于 1 / ∏C(层内人数, 处理组人数),双侧 ×2、Bonferroni × `dimensions` 后须仍能低于 `threshold`。
 * 在现值下「保留会话数 ≥ 下限且每层每组 ≥ 2」已蕴含可达(∏C ≥ C(150, 2)),这里是常量改动时的兜底。
 */
export function exactFloorReachable(
  strata: readonly Stratum[],
  dimensions: number,
  threshold: number,
): boolean {
  let logSpace = 0;
  for (const s of strata) {
    const n1 = s.treat.length;
    const n = n1 + s.control.length;
    for (let i = 1; i <= n1; i++) logSpace += Math.log((n - n1 + i) / i);
  }
  return Math.log(2 * dimensions) - logSpace < Math.log(threshold);
}

function testDimension(
  dimension: MissingnessDimension,
  units: readonly Unit[],
  perms: number,
  random: AnalysisRandom,
): DimensionResult {
  const built = buildStrata(units);
  const insufficient: DimensionResult = {
    dimension,
    status: 'insufficient',
    p: null,
    dropped_sessions: built.dropped_sessions,
  };
  // MUTATION-ANCHOR: missingness_constant_strata_tested(删掉下一行:保留层内 complete 全恒定也算已检验,缺失行全被丢掉时静默 negligible)
  if (!hasWithinStratumVariation(built.strata)) return insufficient;
  const retained = built.strata.reduce((n, s) => n + s.treat.length + s.control.length, 0);
  // MUTATION-ANCHOR: missingness_retained_unchecked(删掉下一行:分层丢掉大半行后仅剩几行也算已检验,可静默 negligible)
  if (retained < RSI_CALIB_MIN_OBSERVED_SESSIONS) return insufficient;
  if (!exactFloorReachable(built.strata, MISSINGNESS_DIMENSIONS.length, RSI_CALIB_MCAR_P_MIN))
    return insufficient;
  const t = twoSidedPermutationP(
    built.strata,
    'completeness_diff',
    perms,
    random,
    `miss:${dimension}`,
  );
  return { dimension, status: 'tested', p: t.p, dropped_sessions: built.dropped_sessions };
}

function dimensionUnits(dimension: MissingnessDimension, lines: readonly C6Line[]): Unit[] | null {
  if (dimension === 'arm') return lines.map((l) => unit(l.agent, l.arm === 'treat', l.complete));
  if (dimension === 'agent') {
    const agents = [...new Set(lines.map((l) => l.agent))].sort();
    if (agents.length < 2) return null;
    return lines.map((l) => unit(l.arm, l.agent === agents[0], l.complete));
  }
  if (dimension === 'time') {
    const days = lines.map((l) => l.day).sort((a, b) => a - b);
    const cut = days[Math.floor((days.length - 1) / 2)] as number;
    // 中位日并列到最大日时改按「严格早于中位日」切,避免整个时间维度被跳过
    if (days[0] === days[days.length - 1]) return null;
    const early = (d: number): boolean => (days[days.length - 1] === cut ? d < cut : d <= cut);
    return lines.map((l) => unit(`${l.agent}/${l.arm}`, early(l.day), l.complete));
  }
  if (lines.some((l) => l.project === null)) return null;
  const counts = new Map<string, number>();
  for (const l of lines)
    counts.set(l.project as string, (counts.get(l.project as string) ?? 0) + 1);
  if (counts.size < 2) return null;
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0];
  return lines.map((l) => unit(`${l.agent}/${l.arm}`, l.project === top, l.complete));
}

const rate = (events: number, sessions: number): number | null =>
  sessions > 0 ? events / sessions : null;

function ratio(num: number | null, den: number | null): number | null {
  if (num === null || den === null) return null;
  if (den === 0) return num === 0 ? null : Infinity;
  return num / den;
}

/**
 * 最坏情形(粗)率比 = 处理组 / 控制组每会话事件率。缺失会话的事件数未知,只知道每会话 ≤ `max_events_per_session`:
 * 上界 = 处理组缺失全取上界、控制组缺失全取 0;下界反之。`observed_only` = 只看有观测会话。
 */
export function worstCaseRateRatio(arms: {
  treat: ArmCounts;
  control: ArmCounts;
}): WorstCaseInterval {
  for (const a of [arms.treat, arms.control]) {
    for (const v of [a.observed_sessions, a.events, a.missing_sessions, a.max_events_per_session])
      if (!Number.isFinite(v) || v < 0) throw new AnalysisInputError('arm counts');
  }
  for (const a of [arms.treat, arms.control])
    if (a.events > a.observed_sessions * a.max_events_per_session)
      throw new AnalysisInputError('arm events exceed observed × max');
  const { treat: t, control: c } = arms;
  const nT = t.observed_sessions + t.missing_sessions;
  const nC = c.observed_sessions + c.missing_sessions;
  const hiT = rate(t.events + t.missing_sessions * t.max_events_per_session, nT);
  const loC = rate(c.events, nC);
  const loT = rate(t.events, nT);
  const hiC = rate(c.events + c.missing_sessions * c.max_events_per_session, nC);
  return {
    observed_only: ratio(rate(t.events, t.observed_sessions), rate(c.events, c.observed_sessions)),
    lower: ratio(loT, hiC),
    upper: ratio(hiT, loC),
  };
}

export function assessMissingness(
  lines: readonly C6Line[],
  options: MissingnessOptions = {},
): MissingnessResult {
  validate(lines);
  const random = options.random ?? seededRandom('rsi-calib-v1:missingness');
  const perms = options.permutations ?? RSI_PERMUTATIONS;
  if (!Number.isInteger(perms) || perms < 1) throw new AnalysisInputError('permutations');
  const unjudgeable = options.unjudgeableLines ?? 0;
  if (!Number.isInteger(unjudgeable) || unjudgeable < 0)
    throw new AnalysisInputError('unjudgeableLines');
  const missing = lines.filter((l) => !l.complete).length;
  const base = {
    seed: random.seed,
    lines: lines.length,
    missing,
    truncation: {
      unjudgeable_lines: unjudgeable,
      share: lines.length + unjudgeable === 0 ? 0 : unjudgeable / (lines.length + unjudgeable),
    },
    worst_case: options.arms === undefined ? null : worstCaseRateRatio(options.arms),
  };
  const done = (
    conclusion: MissingnessConclusion,
    p: number | null,
    dimensions: DimensionResult[],
  ): MissingnessResult => ({ ...base, conclusion, p, dimensions });
  // 没有任何行:无从判断
  if (lines.length === 0) return done('inconclusive', null, []);
  // 没有缺失:不检验、不输出 p(此时检验统计量退化,任何 p 都没有意义)
  if (missing === 0) return done('not_applicable', null, []);
  if (lines.length < RSI_CALIB_MIN_OBSERVED_SESSIONS || missing === lines.length)
    return done('inconclusive', null, []);
  const dimensions: DimensionResult[] = [];
  for (const d of MISSINGNESS_DIMENSIONS) {
    const units = dimensionUnits(d, lines);
    dimensions.push(
      units === null
        ? { dimension: d, status: 'insufficient', p: null, dropped_sessions: 0 }
        : testDimension(d, units, perms, random),
    );
  }
  const tested = dimensions.filter((d) => d.status === 'tested');
  if (tested.length === 0) return done('inconclusive', null, dimensions);
  // MUTATION-ANCHOR: missingness_ignores_arm(arm 维度的 p 不进最小值:只检其余维度,arm 相关缺失被放过)
  const minP = Math.min(...tested.map((d) => d.p as number));
  const p = Math.min(1, minP * tested.length);
  // 置换 p 的下限 = (1 + 0)/(1 + B);双侧 ×2,Bonferroni ×维度数。下限 ≥ 阈值时检验永远拒绝不了,
  // 此时「p ≥ 阈值」不是证据,静默记 negligible 即漏检:fail-closed 记 inconclusive(置换次数须由调用方调大)。
  // MUTATION-ANCHOR: missingness_underpowered_permutations_negligible(删掉下面这个 if:置换次数不足时静默 negligible)
  if ((2 * tested.length) / (1 + perms) >= RSI_CALIB_MCAR_P_MIN)
    return done('inconclusive', p, dimensions);
  // MUTATION-ANCHOR: missingness_threshold_inverted(< 改成 >= :显著反记可忽略)
  if (p < RSI_CALIB_MCAR_P_MIN) return done('non_negligible', p, dimensions);
  const armTested = dimensions.some((d) => d.dimension === 'arm' && d.status === 'tested');
  return done(armTested ? 'negligible' : 'inconclusive', p, dimensions);
}
