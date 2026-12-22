/**
 * 分层 Miettinen–Nurminen(MN)得分检验:C6(完整率差 control − treat,取值 0 / 1)的网格点检验(docs/contracts.md §21.7a ①)。
 * V1.5 校准用,**不接任何判定**;不得被生产闭包引用。纯函数,无 I/O、无随机。
 *
 * 对网格点 θ0 检验 H0「每层的 p_control − p_treat = θ0」:
 *  - 每层在约束 p_control − p_treat = θ0 下求受限 MLE(MN 1985 的闭式三次方程解,见 {@link restrictedMle});
 *  - 层权重 w = n_t · n_c / (n_t + n_c)(与 analysis/stats.ts 点估计的权重相同,所以 Z(点估计) = 0);
 *  - Z(θ0) = Σ w (d̂ − θ0) / sqrt(Σ w² · Ṽ),Ṽ = n/(n−1) · [p̃_c(1−p̃_c)/n_c + p̃_t(1−p̃_t)/n_t](MN 的 n/(n−1) 校正);
 *  - 双侧 p = 2 (1 − Φ(|Z|)) = erfc(|Z| / √2)。
 * 对称:θ0 < 0 时把两组角色对调再算(p 只依赖 |Z|),所以两组互换后 θ0 取负的 p 与原 p 逐位相同。
 * 边界与退化(fail-closed,不得出 NaN):
 *  - |θ0| > 1 抛 RangeError;
 *  - 没有层、或某层某组 0 个会话:抛 RangeError;
 *  - Σ w² Ṽ 不是正数(|θ0| = 1:受限 MLE 被钉死,Ṽ = 0;θ0 = 0 且每层取值全相同:Ṽ = 0):不做浮点容差比较,用整数精确判相容:
 *    H0 下该数据概率为 1(每层都恰为「|θ0| = 1:高组全 1、低组全 0;θ0 = 0:两组全 0 或全 1」)→ p = 1,否则(H0 下概率为 0)p = 0;其余 θ0 在这里一律 p = 0(理论上不会发生,fail-closed);
 *  - Z 非有限 → p = 0(拒绝)。
 */
import type { Cell } from '../analysis/stats.js';

const SQRT_PI = Math.sqrt(Math.PI);

/**
 * 受限 MLE:p1 − p2 = δ(0 ≤ δ ≤ 1)约束下的 (p̃1, p̃2)。第 1 组 (n1, x1),第 2 组 (n2, x2)。
 *  - δ = 0:合并率;δ = 1:钉死 (1, 0);
 *  - 否则 MN 闭式解:θ = n2/n1,a = 1+θ,b = −(1+θ+p̂1+θp̂2+δ(θ+2)),c = δ²+δ(2p̂1+θ+1)+p̂1+θp̂2,d = −p̂1δ(1+δ),
 *    v = b³/(27a³) − bc/(6a²) + d/(2a),u = sign(v)·sqrt(b²/(9a²) − c/(3a)),w = (π + acos(v/u³))/3,p̃1 = 2u cos(w) − b/(3a),p̃2 = p̃1 − δ。
 */
export function restrictedMle(
  n1: number,
  x1: number,
  n2: number,
  x2: number,
  delta: number,
): { p1: number; p2: number } {
  if (!(delta >= 0 && delta <= 1)) throw new RangeError('restrictedMle: δ 须在 [0, 1] 内');
  if (!(Number.isSafeInteger(n1) && Number.isSafeInteger(n2) && n1 >= 1 && n2 >= 1))
    throw new RangeError('restrictedMle: 每组须为正整数个会话');
  if (!(
    Number.isSafeInteger(x1) &&
    Number.isSafeInteger(x2) &&
    x1 >= 0 &&
    x1 <= n1 &&
    x2 >= 0 &&
    x2 <= n2
  ))
    throw new RangeError('restrictedMle: 取值 1 的个数须为 0..n 的整数');
  if (delta === 0) {
    const p = (x1 + x2) / (n1 + n2);
    return { p1: p, p2: p };
  }
  if (delta === 1) return { p1: 1, p2: 0 };
  // 边界 MLE(三次方程在这里有重根,acos 的条件数差,只有 sqrt(eps) 精度):第 1 组全 1 且似然沿约束线仍上升 → p̃1 = 1;
  // 第 2 组全 0 且似然沿约束线仍下降 → p̃2 = 0。「全 1 / 全 0」用整数精确判,似然沿约束线的导数符号用浮点算(切点处真 MLE 本身就是边界,数值上无差别)。
  if (x1 === n1 && x1 + (x2 === 0 ? 0 : x2 / (1 - delta)) - (n2 - x2) / delta >= 0)
    return { p1: 1, p2: 1 - delta };
  if (x2 === 0 && (x1 === 0 ? 0 : x1 / delta) - (n1 - x1) / (1 - delta) - n2 <= 0)
    return { p1: delta, p2: 0 };
  const ph1 = x1 / n1;
  const ph2 = x2 / n2;
  const t = n2 / n1;
  const a = 1 + t;
  // MUTATION-ANCHOR: interval_mn_restricted_mle
  const b = -(1 + t + ph1 + t * ph2 + delta * (t + 2));
  const c = delta * delta + delta * (2 * ph1 + t + 1) + ph1 + t * ph2;
  const d = -ph1 * delta * (1 + delta);
  const v = (b * b * b) / (27 * a * a * a) - (b * c) / (6 * a * a) + d / (2 * a);
  const u2 = (b * b) / (9 * a * a) - c / (3 * a);
  let p1: number;
  if (!(u2 > 0)) p1 = -b / (3 * a);
  else {
    const u = (v < 0 ? -1 : 1) * Math.sqrt(u2);
    const cosArg = Math.max(-1, Math.min(1, v / (u * u * u)));
    const w = (Math.PI + Math.acos(cosArg)) / 3;
    p1 = 2 * u * Math.cos(w) - b / (3 * a);
  }
  // 数值夹紧到可行域:p̃1 ∈ [δ, 1]
  p1 = Math.max(delta, Math.min(1, p1));
  return { p1, p2: p1 - delta };
}

/** erfc(x),x ≥ 0。x < 2.5:erf 的无抵消级数;否则连分式(Lentz 反向求值)。绝对误差 < 1e-15 量级 */
export function erfcNonNeg(x: number): number {
  if (x === 0) return 1;
  if (x < 2.5) {
    const x2 = 2 * x * x;
    let term = x;
    let sum = x;
    for (let n = 1; n < 200; n++) {
      term *= x2 / (2 * n + 1);
      sum += term;
      if (term < 1e-18 * sum) break;
    }
    return Math.max(0, 1 - (2 / SQRT_PI) * Math.exp(-x * x) * sum);
  }
  let f = x;
  for (let m = 80; m >= 1; m--) f = x + m / 2 / f;
  return Math.exp(-x * x) / (SQRT_PI * f);
}

/** 双侧正态 p = 2 (1 − Φ(|z|)) */
export const twoSidedNormalP = (z: number): number =>
  Math.min(1, erfcNonNeg(Math.abs(z) / Math.SQRT2));

/** Ṽ = 0 时,该层数据在 H0(θ0)下是否以概率 1 出现(整数精确比较) */
function degenerateCompatible(c: Cell, theta0: number): boolean {
  if (theta0 === 1) return c.s0 === c.n0 && c.s1 === 0;
  if (theta0 === -1) return c.s0 === 0 && c.s1 === c.n1;
  if (theta0 === 0) return (c.s0 === 0 && c.s1 === 0) || (c.s0 === c.n0 && c.s1 === c.n1);
  return false;
}

/**
 * 分层 MN 得分检验的双侧 p。`cells`:每层 (n1 = 处理组会话数、n0 = 对照组会话数、s1 / s0 = 两组取值 1 的个数);
 * `theta0`:H0 的差值 control − treat,小数(不是百分点),[-1, 1]。
 */
export function mnScoreP(cells: readonly Cell[], theta0: number): number {
  if (!(Math.abs(theta0) <= 1)) throw new RangeError('mnScoreP: θ0 须在 [-1, 1] 内');
  if (cells.length === 0) throw new RangeError('mnScoreP: 没有层');
  const swap = theta0 < 0; // 把「率更高」的一组放在第 1 组
  const delta = Math.abs(theta0);
  let num = 0;
  let den = 0;
  for (const c of cells) {
    const n1 = swap ? c.n1 : c.n0;
    const x1 = swap ? c.s1 : c.s0;
    const n2 = swap ? c.n0 : c.n1;
    const x2 = swap ? c.s0 : c.s1;
    if (!(Number.isSafeInteger(n1) && Number.isSafeInteger(n2) && n1 >= 1 && n2 >= 1))
      throw new RangeError('mnScoreP: 每层每组须为正整数个会话');
    // x 的范围由 restrictedMle 校验
    const n = n1 + n2;
    // MUTATION-ANCHOR: interval_mn_weight
    const w = (n1 * n2) / n;
    num += w * (x1 / n1 - x2 / n2 - delta);
    const { p1, p2 } = restrictedMle(n1, x1, n2, x2, delta);
    // MUTATION-ANCHOR: interval_mn_z_denominator
    const v = (n / (n - 1)) * ((p1 * (1 - p1)) / n1 + (p2 * (1 - p2)) / n2);
    den += w * w * v;
  }
  // MUTATION-ANCHOR: interval_mn_boundary
  if (!(den > 0)) return cells.every((c) => degenerateCompatible(c, theta0)) ? 1 : 0;
  const z = num / Math.sqrt(den);
  if (!Number.isFinite(z)) return 0;
  return twoSidedNormalP(z);
}
