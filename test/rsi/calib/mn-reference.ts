/**
 * 分层 MN 得分检验的独立参考实现(只给测试用;不 import src/rsi/calib/mn.ts,公式从定义直接写):
 *  - 受限 MLE:不用闭式三次方程,直接对二项对数似然的导数做二分(似然关于 p_treat 严格凹,导数单调递减);
 *  - 正态尾:Simpson 数值积分,不用 erfc 展开;
 *  - 不做「率更高的组放第 1 组」的对调:始终以对照组为第 1 组、θ0 带符号,所以顺带检验被测实现的对调对称。
 * 返回双侧 p。θ0 是小数(不是百分点)。
 */

export interface RefStratum {
  /** 处理组取值(0 / 1) */
  t: readonly number[];
  /** 对照组取值(0 / 1) */
  c: readonly number[];
}

const sum = (a: readonly number[]): number => a.reduce((x, y) => x + y, 0);

/** 二项对数似然的 p 导数项:x / p − (n − x) / (1 − p),计数为 0 的项省略(避免 0 · ∞) */
const dterm = (n: number, x: number, p: number): number =>
  (x === 0 ? 0 : x / p) - (n - x === 0 ? 0 : (n - x) / (1 - p));

/** 受限 MLE:p_c − p_t = θ0 下的 (p_c, p_t)。二分 p_t ∈ [max(0, −θ0), min(1, 1 − θ0)] */
export function refRestricted(
  nc: number,
  xc: number,
  nt: number,
  xt: number,
  theta0: number,
): { pc: number; pt: number } {
  let lo = Math.max(0, -theta0);
  let hi = Math.min(1, 1 - theta0);
  const g = (pt: number): number => dterm(nc, xc, pt + theta0) + dterm(nt, xt, pt);
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (mid <= lo || mid >= hi) break;
    if (g(mid) > 0) lo = mid;
    else hi = mid;
  }
  const pt = (lo + hi) / 2;
  return { pc: pt + theta0, pt };
}

/** 双侧正态尾 2(1 − Φ(z)) = 2 ∫_z^∞ φ,Simpson,[z, z + 14],24000 段 */
export function refTwoSidedNormal(z: number): number {
  const a = Math.abs(z);
  const b = a + 14;
  const n = 24_000;
  const h = (b - a) / n;
  const f = (x: number): number => Math.exp((-x * x) / 2) / Math.sqrt(2 * Math.PI);
  let s = f(a) + f(b);
  for (let i = 1; i < n; i++) s += f(a + i * h) * (i % 2 === 1 ? 4 : 2);
  return Math.min(1, 2 * ((s * h) / 3));
}

export function refMnP(strata: readonly RefStratum[], theta0: number): number {
  let num = 0;
  let den = 0;
  for (const s of strata) {
    const nc = s.c.length;
    const nt = s.t.length;
    const xc = sum(s.c);
    const xt = sum(s.t);
    const n = nc + nt;
    const w = (nt * nc) / n;
    num += w * (xc / nc - xt / nt - theta0);
    const { pc, pt } = refRestricted(nc, xc, nt, xt, theta0);
    den += w * w * (n / (n - 1)) * ((pc * (1 - pc)) / nc + (pt * (1 - pt)) / nt);
  }
  if (den === 0) return num === 0 ? 1 : 0; // 退化:θ0 = ±1(受限 MLE 钉死)或 θ0 = 0 且每层取值全 0 / 全 1;分子为 0 即相容,H0 下数据概率为 1
  return refTwoSidedNormal(num / Math.sqrt(den));
}
