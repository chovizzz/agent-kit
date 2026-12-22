/**
 * V1.5 块 c:区间端点与精确参考值的对照(R21-7.13 ①,绑定网格步长)。
 * C1 / C2 / 主判据:精确置换反演;C6:分层 MN 得分检验的独立参考实现(mn-reference.ts),逐网格点核对接受集与端点。
 * 样本小到能穷举全部分组:本文件自己用穷举得到「精确双侧 p」,在比网格细 20 倍的连续扫描上找出精确区间 [a, b];
 * 实现的端点是落在 [a, b] 内最靠外的网格点,所以端点与精确值的差必须小于一个网格步长(等价于:端点处的「网格格子中点」与精确值相差不超过半个步长)。
 * 步长在这里写成字面量 0.01 / 0.5(不引用被测常量),粗网格(如步长翻倍)会在两端同时越界。
 * 置换次数取大值,使蒙特卡洛 p 与精确 p 的差远小于相邻跳变的间隔。
 */
import { describe, expect, it } from 'vitest';
import { seededRandom } from '../../../src/rsi/analysis/rng.js';
import type { Unit } from '../../../src/rsi/analysis/types.js';
import type { IntervalMetric } from '../../../src/rsi/calib/grid.js';
import { constructInterval } from '../../../src/rsi/calib/interval.js';
import { refMnP, type RefStratum } from './mn-reference.js';

// 置换次数:精确置换分布的蒙特卡洛近似,p 的分辨率约 1/PERMS;端点比较已留半个网格步长(fine)的余量吸收这一误差
const PERMS = 20_000;

/** 全部 n1-子集的取值和 */
function subsetSums(pool: readonly number[], n1: number): number[] {
  const out: number[] = [];
  const go = (start: number, left: number, acc: number): void => {
    if (left === 0) {
      out.push(acc);
      return;
    }
    for (let i = start; i <= pool.length - left; i++)
      go(i + 1, left - 1, acc + (pool[i] as number));
  };
  go(0, n1, 0);
  return out;
}

/** 精确双侧 p:单层时三种统计量都是「处理组取值和」的单调函数,双侧 p = 2 × min(P(S ≥ obs), P(S ≤ obs)) */
function exactTwoSided(
  kind: 'ratio' | 'diff',
  treat: readonly number[],
  control: readonly number[],
  x: number,
): number {
  const shift = (v: number): number => (kind === 'ratio' ? v * Math.exp(-x) : v - x);
  const adj = treat.map(shift);
  const obs = adj.reduce((a, v) => a + v, 0);
  const sums = subsetSums([...adj, ...control], adj.length);
  const tol = 1e-9 * Math.max(1, Math.abs(obs));
  const ge = sums.filter((s) => s >= obs - tol).length / sums.length;
  const le = sums.filter((s) => s <= obs + tol).length / sums.length;
  return Math.min(1, 2 * Math.min(ge, le));
}

/** 从点估计出发向两侧扫描,取连续被接受的范围 [a, b](x 的单位:率比类为 ln,C6 为百分点) */
function exactInterval(
  kind: 'ratio' | 'diff',
  treat: readonly number[],
  control: readonly number[],
  alpha: number,
  x0: number,
  fine: number,
  edge: number,
): [number, number] {
  const ok = (x: number): boolean => exactTwoSided(kind, treat, control, x) > alpha;
  let a = x0;
  while (a - fine >= -edge && ok(a - fine)) a -= fine;
  let b = x0;
  while (b + fine <= edge && ok(b + fine)) b += fine;
  return [a, b];
}

const mk = (treat: readonly number[], control: readonly number[]): Unit[] => [
  ...treat.map((v) => ({ agent: 'claude', project: 'p', arm: 'treat' as const, v })),
  ...control.map((v) => ({ agent: 'claude', project: 'p', arm: 'control' as const, v })),
];

interface Case {
  name: string;
  metric: IntervalMetric;
  kind: 'ratio' | 'diff';
  treat: number[];
  control: number[];
  alpha: number;
}

const CASES: Case[] = [
  {
    name: 'C1 90%',
    metric: 'c1',
    kind: 'ratio',
    treat: [0, 1, 0, 2, 1],
    control: [2, 1, 3, 2, 3],
    alpha: 0.1,
  },
  {
    name: 'C1 95%',
    metric: 'c1',
    kind: 'ratio',
    treat: [0, 1, 0, 2, 1],
    control: [2, 1, 3, 2, 3],
    alpha: 0.05,
  },
  {
    name: '主判据 90%(处理组事件更多)',
    metric: 'primary',
    kind: 'ratio',
    treat: [3, 1, 2, 2, 4],
    control: [1, 2, 1, 2, 1],
    alpha: 0.1,
  },
  {
    name: 'C2 90%',
    metric: 'c2',
    kind: 'diff',
    treat: [0, 0.69, 1.1, 0.69, 0],
    control: [1.1, 1.39, 0.69, 1.1, 1.61],
    alpha: 0.1,
  },
];

describe('R21-7.13 ① 区间端点与精确置换反演值之差不超过一个网格步长(半步长格子中点)', () => {
  for (const c of CASES) {
    it(c.name, () => {
      const r = constructInterval(mk(c.treat, c.control), c.metric, seededRandom('exact'), {
        alpha: c.alpha,
        permutations: PERMS,
      });
      expect(r.status === 'ok' || r.status === 'unbounded').toBe(true);
      if (r.status === 'undecidable') return;
      const step = 0.01; // 字面量:不引用被测常量
      const edge = 3;
      const fine = step / 20;
      const x = (v: number): number => Math.log(v);
      const sum = (a: readonly number[]): number => a.reduce((t, v) => t + v, 0);
      const mt = sum(c.treat) / c.treat.length;
      const mc = sum(c.control) / c.control.length;
      const x0 = c.kind === 'ratio' ? Math.log(mt / mc) : mt - mc;
      const [a, b] = exactInterval(c.kind, c.treat, c.control, c.alpha, x0, fine, edge);
      // 下端 unbounded ⇔ 精确区间抵边界:两个方向都断言
      if (a <= -edge + fine) expect(r.lower, '精确区间抵下边界 ⇒ 实现端为 null').toBeNull();
      if (r.lower === null)
        expect(a, '下端 unbounded ⇒ 精确区间到网格边界').toBeLessThanOrEqual(-edge + fine);
      else {
        const lo = x(r.lower);
        // 端点 = 落在精确区间内最靠外的网格点:lo ∈ [a, a + 步长)
        expect(lo).toBeGreaterThanOrEqual(a - fine);
        expect(lo - a).toBeLessThan(step + fine);
        expect(Math.abs(lo - step / 2 - a)).toBeLessThanOrEqual(step / 2 + fine);
      }
      if (b >= edge - fine) expect(r.upper, '精确区间抵上边界 ⇒ 实现端为 null').toBeNull();
      if (r.upper === null)
        expect(b, '上端 unbounded ⇒ 精确区间到网格边界').toBeGreaterThanOrEqual(edge - fine);
      else {
        const hi = x(r.upper);
        expect(hi).toBeLessThanOrEqual(b + fine);
        expect(b - hi).toBeLessThan(step + fine);
        expect(Math.abs(hi + step / 2 - b)).toBeLessThanOrEqual(step / 2 + fine);
      }
    });
  }
});

/** C6:分层 MN 得分检验。参考:对 |k| ≤ 199 逐点用独立实现算 p,从点估计最近点沿网格连续接受;k = ±200 是 ±100pp 边界,端点处理见 interval-mn.test.ts */
describe('R21-7.13 ① C6 区间 = 分层 MN 得分检验参考值的连续接受段(逐网格点,步长字面量 0.5pp)', () => {
  const bits = (n: number, ones: number): number[] =>
    Array.from({ length: n }, (_, i) => (i < ones ? 1 : 0));
  const CASES6: { name: string; strata: RefStratum[]; alpha: number }[] = [
    { name: '单层 4/10 对 8/10,90%', strata: [{ t: bits(10, 4), c: bits(10, 8) }], alpha: 0.1 },
    { name: '单层 4/10 对 8/10,95%', strata: [{ t: bits(10, 4), c: bits(10, 8) }], alpha: 0.05 },
    { name: '单层 2/6 对 5/6,90%', strata: [{ t: bits(6, 2), c: bits(6, 5) }], alpha: 0.1 },
    {
      name: '单层 0/6 对 6/6(F18 形态),90%',
      strata: [{ t: bits(6, 0), c: bits(6, 6) }],
      alpha: 0.1,
    },
    {
      name: '两层(层大小与基线率不同),90%',
      strata: [
        { t: bits(8, 5), c: bits(10, 9) },
        { t: bits(6, 2), c: bits(7, 5) },
      ],
      alpha: 0.1,
    },
    {
      name: '三层,95%',
      strata: [
        { t: bits(20, 6), c: bits(5, 4) },
        { t: bits(4, 1), c: bits(30, 27) },
        { t: bits(9, 7), c: bits(11, 8) },
      ],
      alpha: 0.05,
    },
  ];
  const units6 = (ss: readonly RefStratum[]): Unit[] =>
    ss.flatMap((s, i) => [
      ...s.t.map((v) => ({ agent: 'claude', project: `p${i}`, arm: 'treat' as const, v })),
      ...s.c.map((v) => ({ agent: 'claude', project: `p${i}`, arm: 'control' as const, v })),
    ]);
  for (const c of CASES6)
    it(c.name, () => {
      const r = constructInterval(units6(c.strata), 'c6', seededRandom('exact'), {
        alpha: c.alpha,
      });
      expect(r.status === 'ok' || r.status === 'unbounded').toBe(true);
      if (r.status === 'undecidable') return;
      const sum = (a: readonly number[]): number => a.reduce((t, v) => t + v, 0);
      let top = 0;
      let w = 0;
      for (const s of c.strata) {
        const n = s.t.length + s.c.length;
        const wi = (s.t.length * s.c.length) / n;
        top += wi * (sum(s.c) / s.c.length - sum(s.t) / s.t.length);
        w += wi;
      }
      const estPp = (top / w) * 100;
      const start = Math.max(
        -199,
        Math.min(199, Math.sign(estPp) * Math.round(Math.abs(estPp) / 0.5)),
      );
      const p = (k: number): number => refMnP(c.strata, (k * 0.5) / 100);
      const ok = (k: number): boolean => p(k) > c.alpha;
      expect(ok(start), '点估计处被接受').toBe(true);
      let a = start;
      while (a > -199 && ok(a - 1)) a -= 1;
      let b = start;
      while (b < 199 && ok(b + 1)) b += 1;
      // 紧邻端点的 p 离 alpha 足够远,参考值与实现的数值差(< 1e-9)不会翻转判定
      for (const k of [a, a - 1, b, b + 1].filter((v) => Math.abs(v) <= 199))
        expect(Math.abs(p(k) - c.alpha), `k=${k} 离 alpha 太近`).toBeGreaterThan(1e-8);
      // k = ±200(±100pp)只在「每层恰为一组全 1、另一组全 0」时与数据相容(H0 下概率为 1),否则 p = 0:用整数独立判
      const all = (v: readonly number[], x: number): boolean => v.every((e) => e === x);
      const compatUp = c.strata.every((s) => all(s.t, 0) && all(s.c, 1));
      const compatDown = c.strata.every((s) => all(s.t, 1) && all(s.c, 0));
      if (r.lower_k === null) {
        expect(a, '下端 unbounded ⇒ 参考接受段到 -199').toBe(-199);
        expect(compatDown, '下端 unbounded ⇒ -200 与数据相容').toBe(true);
      } else expect(r.lower_k).toBe(a);
      if (r.upper_k === null) {
        expect(b, '上端 unbounded ⇒ 参考接受段到 199').toBe(199);
        expect(compatUp, '上端 unbounded ⇒ 200 与数据相容').toBe(true);
      } else expect(r.upper_k).toBe(b);
      // 反向:参考接受段到 199 且 200 与数据相容 ⇒ 实现必须标 unbounded(不能把 199 当端点)
      if (b === 199 && compatUp) expect(r.upper_k).toBeNull();
      if (a === -199 && compatDown) expect(r.lower_k).toBeNull();
    });
});
