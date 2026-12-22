/**
 * 网格反演求区间(docs/contracts.md §21.7a ①③,R21-7.13)。V1.5 校准用,**不接任何判定**;不得被生产闭包引用。
 *
 * 做法(对每个网格点 θ0 检验「效应 = θ0」,接受的网格点构成区间):
 *  - C1、C3、主判据(MH 率比)与 C2(几何均值比):效应的 sharp 零假设 treat 取值 = control 潜在取值 × θ0(C2 的取值已是 log(1 + len),
 *    所以是加性平移 −ln(θ0))。把 treat 取值按 θ0 还原后,在每层内保持两组人数随机重分组。统计量、分层、置换一律直接调用 analysis/{stats,strata,permute}.ts
 *    (同一份实现,不另写):统计量方向 = 越大越差。双侧 p = min(1, 2 × min(单侧 p「≥ 观测」, 单侧 p「≤ 观测」));「≤」一侧把两组对调后再调同一个置换检验。
 *    每个网格点用同一个 (种子, 标签) 的随机流(公共随机数),所以 90% 与 95% 的接受集严格嵌套;两组对调后的区间互为倒数(下标取负;率比类的取值量化到 2^-36 的整数倍,量化误差远小于步长,属性测试逐例核对)。
 *  - C6(0/1 取值,control − treat):0/1 数据在 θ0 ≠ 0 时没有 sharp 平移零假设,改用分层 Miettinen–Nurminen 得分检验({@link mnScoreP},mn.ts);
 *    不消耗随机流,审计 `method = 'mn_score'`(其余指标 `'permutation'`)。
 *  - 网格点被接受 ⇔ 双侧 p > alpha(alpha = 双侧显著性水平:0.10 → 双侧 90% 区间,0.05 → 双侧 95% 区间,每侧 alpha / 2)。
 *  - 区间 = 从点估计最近的网格点出发、沿网格向两侧连续接受的最大范围;端点取最外侧被接受的网格点。碰到网格边界仍被接受 → 该侧标 unbounded,端点 `null`,**不截断为边界值**。
 *  - 点估计在网格边界(越界被夹到边界)且该边界点被拒绝 → 整个区间在网格之外:`unbounded` 且 `out_of_grid`(`above` / `below`)。C6 不会出现这种情形(概率差在 ±100pp 内),边界点被拒绝时退到内侧紧邻点。
 * 不可判:没有可用层(R21-7.13 ③)、两组零事件与一组零事件(率比类)、可用层内取值全部相同(`no_variation`,保守处理:率比类与 C2 在 sharp 零假设下效应被「精确识别」,区间宽度为零,不可信;C6 沿用同一规则以保持口径一致)、点估计处的网格点不被接受。
 */
import { RSI_PERMUTATIONS } from '../../contracts/rsi.js';
import { permutationP } from '../analysis/permute.js';
import type { AnalysisRandom } from '../analysis/rng.js';
import { cellOf, statistic, totalValue, type StatKind } from '../analysis/stats.js';
import { buildStrata, type Stratum } from '../analysis/strata.js';
import type { Unit } from '../analysis/types.js';
import { gridOf, isC6, nearestIndex, gridValue, type IntervalMetric } from './grid.js';
import { mnScoreP } from './mn.js';

const KIND: Readonly<Record<IntervalMetric, StatKind>> = Object.freeze({
  c1: 'mh_rr',
  c2: 'mean_diff',
  c3: 'mh_rr',
  primary: 'mh_rr',
  // MUTATION-ANCHOR: interval_c6_direction_flipped
  c6: 'completeness_diff',
});

export interface IntervalOptions {
  /** 双侧显著性水平,(0, 0.5) 内:0.10 = 双侧 90%,0.05 = 双侧 95% */
  alpha: number;
  /** 置换次数,缺省 `RSI_PERMUTATIONS` */
  permutations?: number;
}

/** 分层审计(R21-7.4a 同口径):并层 / 剔除的层与会话数 */
export interface IntervalAudit {
  /** 网格点检验的方法:C6 = 分层 MN 得分检验(不消耗随机流),其余 = 分层置换 */
  method: 'mn_score' | 'permutation';
  strata: number;
  pooled_sessions: number;
  dropped_strata: number;
  dropped_sessions: number;
}

export type IntervalUndecidableReason =
  | 'no_usable_strata'
  | 'zero_events'
  | 'arm_zero_events'
  | 'no_variation'
  | 'no_accepted_grid_point';

export interface IntervalUndecidable extends IntervalAudit {
  status: 'undecidable';
  reason: IntervalUndecidableReason;
  metric: IntervalMetric;
  alpha: number;
}

export interface IntervalFound extends IntervalAudit {
  /** `ok`:两端都在网格内;`unbounded`:至少一端碰到网格边界(该端 `null`) */
  status: 'ok' | 'unbounded';
  metric: IntervalMetric;
  alpha: number;
  /** 点估计,报告口径:率比 / 几何均值比(一组零事件时为 0 或 Infinity)/ C6 百分点(control − treat,越大越差) */
  estimate: number;
  lower: number | null;
  upper: number | null;
  /** 端点的网格下标(`null` = unbounded) */
  lower_k: number | null;
  upper_k: number | null;
  lower_unbounded: boolean;
  upper_unbounded: boolean;
  /** 整个区间落在网格之外:点估计在网格边界,且边界点被拒绝 */
  out_of_grid: 'above' | 'below' | null;
}

export type IntervalResult = IntervalFound | IntervalUndecidable;

function checkAlpha(alpha: number): void {
  if (!(alpha > 0 && alpha < 0.5)) throw new RangeError('interval: alpha 须在 (0, 0.5) 内');
}

function checkUnits(metric: IntervalMetric, units: readonly Unit[]): void {
  for (const u of units) {
    if (!Number.isFinite(u.v) || u.v < 0) throw new RangeError('interval: 取值须为非负有限数');
    // MUTATION-ANCHOR: interval_checkunits_integer
    if (KIND[metric] === 'mh_rr' && !Number.isSafeInteger(u.v))
      throw new RangeError('interval: 率比类(c1 / c3 / primary)取值须为非负整数(事件数)');
    if (isC6(metric) && u.v !== 0 && u.v !== 1) throw new RangeError('interval: C6 取值须为 0 / 1');
  }
}

/** 置换次数须为正整数(C6 不用置换也校验,fail-closed) */
function checkPermutations(permutations: number): void {
  if (!Number.isInteger(permutations) || permutations < 1)
    throw new RangeError('interval: permutations 须为正整数');
}

/** 点估计(报告口径) */
function estimateOf(metric: IntervalMetric, strata: readonly Stratum[]): number {
  const cells = strata.map(cellOf);
  const kind = KIND[metric];
  const v = statistic(kind, cells);
  if (kind === 'mean_diff') return Math.exp(v);
  return kind === 'completeness_diff' ? v * 100 : v;
}

const QUANT = 2 ** 36;

/** 把 treat 取值还原到「效应 = 第 k 点」之下(sharp 零假设,仅率比类与 C2);param:ln 比 */
function shiftTreat(
  kind: 'mh_rr' | 'mean_diff',
  treat: readonly number[],
  control: readonly number[],
  param: number,
): number[] {
  if (kind === 'mh_rr') {
    // 取值量化到 2^-36 的整数倍:池里所有数都是二进制小数,任意求和顺序精确,分母为 0 的置换才会被 permute.ts 稳定地数成「无穷」
    // (否则 totals − s1 的浮点残差会随机地把 0 变成 ±1e-17,p 值随两组互换而漂移)。量化误差 < 1.5e-11,远小于网格步长。
    // 精确的前提:层内(缩放处理组 + 对照组)的总和 × 2^36 是安全整数(各值非负,总和已涵盖单值);超了就抛错,不静默失精。
    const f = Math.exp(-param) * QUANT;
    let total = 0;
    const out = treat.map((x) => {
      const y = Math.round(x * f);
      total += y;
      return y / QUANT;
    });
    for (const c of control) total += c * QUANT;
    // MUTATION-ANCHOR: interval_shift_safe_total
    if (!(total <= Number.MAX_SAFE_INTEGER))
      throw new RangeError('interval: 层内取值之和超出安全整数范围(2^-36 量化将失精)');
    return out;
  }
  return treat.map((x) => x - param);
}

const paramOf = (metric: IntervalMetric, k: number): number =>
  isC6(metric) ? (k * gridOf(metric).step) / 100 : k * gridOf(metric).step;

function twoSidedP(
  strata: readonly Stratum[],
  metric: IntervalMetric,
  k: number,
  random: AnalysisRandom,
  permutations: number,
): number {
  const kind = KIND[metric];
  const param = paramOf(metric, k);
  if (kind === 'completeness_diff') return mnScoreP(strata.map(cellOf), param);
  const label = `calib-interval:${metric}`;
  const adj: Stratum[] = strata.map((s) => ({
    ...s,
    treat: shiftTreat(kind, s.treat, s.control, param),
  }));
  const swapped: Stratum[] = adj.map((s) => ({ ...s, treat: s.control, control: s.treat }));
  const pGe = permutationP(adj, kind, permutations, random.stream(label)).p;
  const pLe = permutationP(swapped, kind, permutations, random.stream(label)).p;
  // MUTATION-ANCHOR: interval_alpha_one_sided
  return Math.min(1, 2 * Math.min(pGe, pLe));
}

const hasVariation = (strata: readonly Stratum[]): boolean =>
  strata.some((s) => {
    const all = [...s.treat, ...s.control];
    return all.some((x) => x !== all[0]);
  });

function auditOf(metric: IntervalMetric, r: ReturnType<typeof buildStrata>): IntervalAudit {
  return {
    method: isC6(metric) ? 'mn_score' : 'permutation',
    strata: r.strata.length,
    pooled_sessions: r.pooled_sessions,
    dropped_strata: r.dropped_strata,
    dropped_sessions: r.dropped_sessions,
  };
}

/** 第 k 个网格点的双侧 p(C6:MN 得分检验;其余:置换。k = 网格下标)。与 {@link constructInterval} 用同一实现、同一随机流;没有可用层时抛错 */
export function inversionP(
  units: readonly Unit[],
  metric: IntervalMetric,
  k: number,
  random: AnalysisRandom,
  permutations: number = RSI_PERMUTATIONS,
): number {
  checkPermutations(permutations);
  checkUnits(metric, units);
  gridValue(metric, k); // 校验下标在网格内
  const built = buildStrata(units);
  if (built.strata.length === 0) throw new RangeError('inversionP: 没有可用的层');
  return twoSidedP(built.strata, metric, k, random, permutations);
}

export function constructInterval(
  units: readonly Unit[],
  metric: IntervalMetric,
  random: AnalysisRandom,
  opts: IntervalOptions,
): IntervalResult {
  checkAlpha(opts.alpha);
  // MUTATION-ANCHOR: interval_level_ignored
  const alpha = opts.alpha;
  const permutations = opts.permutations ?? RSI_PERMUTATIONS;
  checkPermutations(permutations);
  checkUnits(metric, units);
  const built = buildStrata(units);
  const audit = auditOf(metric, built);
  const undecidable = (reason: IntervalUndecidableReason): IntervalUndecidable => ({
    status: 'undecidable',
    reason,
    metric,
    alpha,
    ...audit,
  });
  // MUTATION-ANCHOR: interval_sparse_stratum_kept
  if (built.strata.length === 0) return undecidable('no_usable_strata');
  const strata = built.strata;
  if (KIND[metric] === 'mh_rr' && totalValue(strata.map(cellOf)) === 0)
    return undecidable('zero_events');
  // 一组零事件(率比为 0 或无穷):统计量对网格点不敏感,且分母为 0 的置换计数受浮点残差影响,不构造
  if (KIND[metric] === 'mh_rr') {
    const cells = strata.map(cellOf);
    if (cells.every((c) => c.s1 === 0) || cells.every((c) => c.s0 === 0))
      return undecidable('arm_zero_events');
  }
  if (!hasVariation(strata)) return undecidable('no_variation');

  const half = gridOf(metric).halfSteps;
  const cache = new Map<number, boolean>();
  const accepted = (k: number): boolean => {
    let a = cache.get(k);
    if (a === undefined) {
      a = twoSidedP(strata, metric, k, random, permutations) > alpha;
      cache.set(k, a);
    }
    return a;
  };
  const estimate = estimateOf(metric, strata);
  let start = nearestIndex(metric, estimate);
  // C6 是概率差,恒在 [-100, 100]pp 内,不存在「整个区间在网格之外」:点估计在 [99.75, 100)pp 被舍入到边界点,而边界点只在「数据与 H0 完全相容」时才被接受;
  // 边界点被拒绝时退到紧邻的内侧网格点(k = ±199)再沿网格扩展,那一点也被拒绝才不可判
  // MUTATION-ANCHOR: interval_c6_edge_fallback
  if (isC6(metric) && Math.abs(start) === half && !accepted(start)) start -= Math.sign(start);
  if (!accepted(start)) {
    if (Math.abs(start) !== half) return undecidable('no_accepted_grid_point');
    return {
      status: 'unbounded',
      metric,
      alpha,
      estimate,
      lower: null,
      upper: null,
      lower_k: null,
      upper_k: null,
      lower_unbounded: true,
      upper_unbounded: true,
      out_of_grid: start > 0 ? 'above' : 'below',
      ...audit,
    };
  }
  let kLo = start;
  while (kLo > -half && accepted(kLo - 1)) kLo -= 1;
  let kHi = start;
  while (kHi < half && accepted(kHi + 1)) kHi += 1;
  // MUTATION-ANCHOR: interval_unbounded_truncated
  const reachedEdge = (k: number, edge: number): boolean => k === edge;
  const lowerUnbounded = reachedEdge(kLo, -half);
  const upperUnbounded = reachedEdge(kHi, half);
  // MUTATION-ANCHOR: interval_swap_upper_lower
  const ends = { lower_k: lowerUnbounded ? null : kLo, upper_k: upperUnbounded ? null : kHi };
  return {
    status: lowerUnbounded || upperUnbounded ? 'unbounded' : 'ok',
    metric,
    alpha,
    estimate,
    lower: ends.lower_k === null ? null : gridValue(metric, ends.lower_k),
    upper: ends.upper_k === null ? null : gridValue(metric, ends.upper_k),
    lower_k: ends.lower_k,
    upper_k: ends.upper_k,
    lower_unbounded: lowerUnbounded,
    upper_unbounded: upperUnbounded,
    out_of_grid: null,
    ...audit,
  };
}
