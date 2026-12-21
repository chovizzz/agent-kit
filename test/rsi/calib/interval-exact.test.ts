/**
 * V1.5 块 c:区间端点与精确置换反演值的对照(R21-7.13 ①,绑定网格步长)。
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
  kind: 'ratio' | 'diff' | 'c6',
  treat: readonly number[],
  control: readonly number[],
  x: number,
): number {
  const shift = (v: number): number =>
    kind === 'ratio' ? v * Math.exp(-x) : kind === 'diff' ? v - x : v + x / 100;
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
  kind: 'ratio' | 'diff' | 'c6',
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
  kind: 'ratio' | 'diff' | 'c6';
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
  {
    name: 'C6 90%',
    metric: 'c6',
    kind: 'c6',
    treat: [1, 0, 0, 1, 0, 0],
    control: [1, 1, 0, 1, 1, 1],
    alpha: 0.1,
  },
  {
    name: 'C6 95%',
    metric: 'c6',
    kind: 'c6',
    treat: [1, 0, 0, 1, 0, 0],
    control: [1, 1, 0, 1, 1, 1],
    alpha: 0.05,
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
      const c6 = c.metric === 'c6';
      const step = c6 ? 0.5 : 0.01; // 字面量:不引用被测常量
      const edge = c6 ? 100 : 3;
      const fine = step / 20;
      const x = (v: number): number => (c6 ? v : Math.log(v));
      const sum = (a: readonly number[]): number => a.reduce((t, v) => t + v, 0);
      const mt = sum(c.treat) / c.treat.length;
      const mc = sum(c.control) / c.control.length;
      const x0 =
        c.kind === 'ratio' ? Math.log(mt / mc) : c.kind === 'diff' ? mt - mc : (mc - mt) * 100;
      const [a, b] = exactInterval(c.kind, c.treat, c.control, c.alpha, x0, fine, edge);
      if (r.lower === null)
        expect(a, '下端 unbounded ⇔ 精确区间到网格边界').toBeLessThanOrEqual(-edge + fine);
      else {
        const lo = x(r.lower);
        // 端点 = 落在精确区间内最靠外的网格点:lo ∈ [a, a + 步长)
        expect(lo).toBeGreaterThanOrEqual(a - fine);
        expect(lo - a).toBeLessThan(step + fine);
        expect(Math.abs(lo - step / 2 - a)).toBeLessThanOrEqual(step / 2 + fine);
      }
      if (r.upper === null)
        expect(b, '上端 unbounded ⇔ 精确区间到网格边界').toBeGreaterThanOrEqual(edge - fine);
      else {
        const hi = x(r.upper);
        expect(hi).toBeLessThanOrEqual(b + fine);
        expect(b - hi).toBeLessThan(step + fine);
        expect(Math.abs(hi + step / 2 - b)).toBeLessThanOrEqual(step / 2 + fine);
      }
    });
  }
});
