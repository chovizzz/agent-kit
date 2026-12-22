/**
 * 区间构造的网格(docs/contracts.md §21.7a ①,R21-7.13 ①)。纯常量与纯函数,无 I/O、无随机。
 * V1.5 校准用:不得被生产闭包(assemble* / personal / canary / worker* / hook-entry / l0)引用。
 *
 *  - 率比类(C1、C3、主判据的 MH 率比;C2 的几何均值比):对数网格,第 k 点 = exp(k × 步长),k ∈ [-300, 300],
 *    即 [e^-3, e^3] ≈ [0.0498, 20.09],相邻点相差约 1%。
 *  - C6:差值网格,单位百分点(control − treat,越大越差,与 analysis/stats.ts 一致),第 k 点 = k × 0.5,k ∈ [-200, 200],即 [-100, 100]。
 *  - 区间端点只取网格点;端点碰到网格边界就标 unbounded(见 interval.ts),不截断。
 */

/** 区间构造覆盖的指标:c1 / c3 / primary 用 MH 率比;c2 用 log(1 + retry_chain_len) 的均值差(报告为几何均值比);c6 用完整率差 */
export const INTERVAL_METRICS = Object.freeze(['c1', 'c2', 'c3', 'primary', 'c6'] as const);
export type IntervalMetric = (typeof INTERVAL_METRICS)[number];

export interface GridSpec {
  /** 相邻网格点的间距(对数网格:ln 单位;C6 网格:百分点) */
  readonly step: number;
  /** 单侧网格点数:k ∈ [-halfSteps, halfSteps] */
  readonly halfSteps: number;
}

// MUTATION-ANCHOR: interval_grid_step_coarse
export const LOG_GRID: GridSpec = Object.freeze({ step: 0.01, halfSteps: 300 });
export const C6_GRID_PP: GridSpec = Object.freeze({ step: 0.5, halfSteps: 200 });

/** 双侧显著性水平:90% 区间(`RSI_MAX_RR_CI_WIDTH` 的宽度口径)与 95% 区间(两次正向查看各单侧 0.025 的口径) */
export const INTERVAL_ALPHA_90 = 0.1;
export const INTERVAL_ALPHA_95 = 0.05;

export const isC6 = (metric: IntervalMetric): boolean => metric === 'c6';

export const gridOf = (metric: IntervalMetric): GridSpec => (isC6(metric) ? C6_GRID_PP : LOG_GRID);

/** 第 k 个网格点在报告口径下的值:率比 / 几何均值比 = exp(k·step);C6 = k·step 个百分点 */
export function gridValue(metric: IntervalMetric, k: number): number {
  const g = gridOf(metric);
  if (!Number.isInteger(k) || Math.abs(k) > g.halfSteps)
    throw new RangeError(`gridValue: k=${k} 不在网格内`);
  return isC6(metric) ? k * g.step + 0 : Math.exp(k * g.step); // + 0:把 -0 归一成 0
}

/** 点估计(报告口径:率比 / 几何均值比 / 百分点)落到的最近网格下标;±Infinity / 0(率比的一组零事件)落到网格边界;越界夹到边界 */
export function nearestIndex(metric: IntervalMetric, estimate: number): number {
  const g = gridOf(metric);
  if (Number.isNaN(estimate)) throw new RangeError('nearestIndex: NaN');
  let x: number;
  if (isC6(metric)) x = estimate / g.step;
  else if (estimate <= 0) x = -Infinity;
  else x = Math.log(estimate) / g.step;
  if (x === Infinity) return g.halfSteps;
  if (x === -Infinity) return -g.halfSteps;
  // 对称舍入(.5 远离 0):互换两组后下标恰好取负,与网格对称一致
  const k = Math.sign(x) * Math.round(Math.abs(x));
  return Math.max(-g.halfSteps, Math.min(g.halfSteps, k)) + 0;
}
