/**
 * V1.5 块 c:C6 分层 Miettinen–Nurminen 得分检验(src/rsi/calib/mn.ts)与独立参考实现(mn-reference.ts)的逐点核对、
 * 边界 / 退化 / 对称 / 不消耗随机流。变异锚点 → 应变红的用例见各 it 标题里的 [锚点名]。
 * 参考实现不 import 被测模块:受限 MLE 用对数似然导数二分,正态尾用 Simpson 积分。
 */
import { describe, expect, it } from 'vitest';
import { seededRandom, type AnalysisRandom } from '../../../src/rsi/analysis/rng.js';
import type { Cell } from '../../../src/rsi/analysis/stats.js';
import type { Unit } from '../../../src/rsi/analysis/types.js';
import { constructInterval, inversionP } from '../../../src/rsi/calib/interval.js';
import { erfcNonNeg, mnScoreP, restrictedMle, twoSidedNormalP } from '../../../src/rsi/calib/mn.js';
import {
  refMnP,
  refRestricted,
  refTwoSidedNormal,
  refTwoSidedNormalDirect,
  type RefStratum,
} from './mn-reference.js';

const sum = (a: readonly number[]): number => a.reduce((x, y) => x + y, 0);
const cellsOf = (ss: readonly RefStratum[]): Cell[] =>
  ss.map((s) => ({ n1: s.t.length, n0: s.c.length, s1: sum(s.t), s0: sum(s.c) }));
const bits = (n: number, ones: number): number[] =>
  Array.from({ length: n }, (_, i) => (i < ones ? 1 : 0));
const thetaOf = (k: number): number => (k * 0.5) / 100;

/** 层大小、基线率都不同的几组手写数据(层权重 w = n_t n_c / n 起作用) */
const MULTI: readonly (readonly RefStratum[])[] = [
  [
    { t: bits(8, 5), c: bits(10, 8) },
    { t: bits(6, 2), c: bits(7, 5) },
  ],
  [
    { t: bits(20, 6), c: bits(5, 4) },
    { t: bits(4, 1), c: bits(30, 27) },
    { t: bits(9, 9), c: bits(3, 1) },
  ],
  [
    { t: bits(12, 0), c: bits(12, 3) },
    { t: bits(5, 5), c: bits(5, 5) },
  ],
  [{ t: bits(10, 4), c: bits(10, 8) }],
];

describe('C6 分层 MN 得分检验 与独立参考实现逐点一致', () => {
  it('[interval_mn_weight][interval_mn_z_denominator][interval_mn_restricted_mle] 多层手写数据:每 7 个网格点,p 与参考值之差 < 1e-9', () => {
    let n = 0;
    for (const ss of MULTI)
      for (const k of [0, ...Array.from({ length: 57 }, (_, i) => -199 + 7 * i)]) {
        const got = mnScoreP(cellsOf(ss), thetaOf(k));
        const want = refMnP(ss, thetaOf(k));
        expect(Math.abs(got - want), `k=${k} 层数=${ss.length}`).toBeLessThan(1e-9);
        n += 1;
      }
    expect(n).toBeGreaterThanOrEqual(200);
  });

  it('单层小样本穷举(每组 2–4 个会话、全部取值个数组合、每 11 个网格点):p 与参考值之差 < 1e-9', () => {
    let n = 0;
    for (let nt = 2; nt <= 4; nt++)
      for (let nc = 2; nc <= 4; nc++)
        for (let xt = 0; xt <= nt; xt++)
          for (let xc = 0; xc <= nc; xc++) {
            const ss: RefStratum[] = [{ t: bits(nt, xt), c: bits(nc, xc) }];
            for (const k of [0, ...Array.from({ length: 37 }, (_, i) => -199 + 11 * i)]) {
              const got = mnScoreP(cellsOf(ss), thetaOf(k));
              const want = refMnP(ss, thetaOf(k));
              expect(Math.abs(got - want), `${nt}/${xt} ${nc}/${xc} k=${k}`).toBeLessThan(1e-9);
              n += 1;
            }
          }
    expect(n).toBeGreaterThan(3000);
  });

  it('[interval_mn_weight] 层权重确实在起作用:多层数据换成等权后 p 与参考值有可见差距(守住测试本身的分辨力)', () => {
    const ss = MULTI[1] as readonly RefStratum[];
    // 等权的 Z:Σ(d̂ − θ0) / sqrt(Σ Ṽ),用参考的受限 MLE 直接算
    const th = 0.3;
    let num = 0;
    let den = 0;
    for (const s of ss) {
      const nc = s.c.length;
      const nt = s.t.length;
      const n = nc + nt;
      const { pc, pt } = refRestricted(nc, sum(s.c), nt, sum(s.t), th);
      num += sum(s.c) / nc - sum(s.t) / nt - th;
      den += (n / (n - 1)) * ((pc * (1 - pc)) / nc + (pt * (1 - pt)) / nt);
    }
    const equalWeightP = refTwoSidedNormal(num / Math.sqrt(den));
    expect(Math.abs(equalWeightP - refMnP(ss, th))).toBeGreaterThan(1e-3);
  });
});

describe('受限 MLE(闭式三次方程解)', () => {
  it('[interval_mn_restricted_mle] 与对数似然导数二分的参考解一致(1e-7),并满足约束与可行域;含 v = 0、边界 MLE、δ = 0', () => {
    const cases: [number, number, number, number][] = [
      [10, 7, 10, 3], // v = 0:p̂1 = 0.7、p̂2 = 0.3、δ = 0.4
      [10, 5, 10, 0], // 第 2 组全 0:边界 MLE p̃2 = 0
      [4, 4, 3, 0], // 第 1 组全 1 且第 2 组全 0
      [4, 4, 4, 4],
      [7, 0, 9, 0],
      [6, 3, 11, 8],
      [25, 20, 25, 9],
    ];
    let n = 0;
    for (const [n1, x1, n2, x2] of cases)
      for (let k = 1; k <= 199; k += 3) {
        const d = thetaOf(k);
        const got = restrictedMle(n1, x1, n2, x2, d);
        const want = refRestricted(n1, x1, n2, x2, d); // pc − pt = d:第 1 组 = 对照
        expect(got.p1 - got.p2, `约束 ${n1}/${x1} ${n2}/${x2} k=${k}`).toBeCloseTo(d, 12);
        expect(got.p2).toBeGreaterThanOrEqual(0);
        expect(got.p1).toBeLessThanOrEqual(1);
        expect(Math.abs(got.p1 - want.pc), `p1 ${n1}/${x1} ${n2}/${x2} k=${k}`).toBeLessThan(1e-7);
        expect(Math.abs(got.p2 - want.pt), `p2 ${n1}/${x1} ${n2}/${x2} k=${k}`).toBeLessThan(1e-7);
        n += 1;
      }
    expect(n).toBeGreaterThan(400);
    const v0 = restrictedMle(10, 7, 10, 3, 0.4); // v = 0 的精确点:p̃1 = −b/(3a) = 0.7
    const v0ref = refRestricted(10, 7, 10, 3, 0.4);
    expect(Math.abs(v0.p1 - v0ref.pc)).toBeLessThan(1e-7);
    expect(Number.isFinite(v0.p1) && Number.isFinite(v0.p2)).toBe(true);
    const pooled = restrictedMle(10, 3, 6, 5, 0);
    expect(pooled.p1).toBe(8 / 16);
    expect(pooled.p2).toBe(8 / 16);
    expect(restrictedMle(5, 2, 5, 1, 1)).toEqual({ p1: 1, p2: 0 });
  });

  it('非法参数抛 RangeError:δ 越界 / NaN、组内没有会话', () => {
    expect(() => restrictedMle(5, 2, 5, 1, -0.1)).toThrow(RangeError);
    expect(() => restrictedMle(5, 2, 5, 1, 1.1)).toThrow(RangeError);
    expect(() => restrictedMle(5, 2, 5, 1, Number.NaN)).toThrow(RangeError);
    expect(() => restrictedMle(0, 0, 5, 1, 0.2)).toThrow(RangeError);
  });
});

describe('正态尾', () => {
  it('与 Simpson 积分参考一致(< 1e-12),两个求值分支的交界(x = 2.5,即 |z| = 2.5·√2)连续,|z| 很大时 p = 0 不是 NaN', () => {
    for (const z of [
      0, 0.05, 0.5, 1, 1.645, 1.96, 2.4, 2.49999, 2.5, 2.50001, 3, 3.5355, 3.5356, 4.5, 6, 8,
    ])
      expect(Math.abs(twoSidedNormalP(z) - refTwoSidedNormal(z)), `z=${z}`).toBeLessThan(1e-12);
    expect(twoSidedNormalP(-1.96)).toBe(twoSidedNormalP(1.96));
    expect(Math.abs(erfcNonNeg(2.5 - 1e-12) - erfcNonNeg(2.5))).toBeLessThan(1e-14);
    expect(twoSidedNormalP(1e9)).toBe(0);
    expect(twoSidedNormalP(0)).toBe(1);
  });
});

describe('参考实现自检', () => {
  it('累积表版正态尾与直接 Simpson(24000 段)逐点一致(< 1e-13),覆盖节点、节点两侧与表尾', () => {
    const zs = [0, 1e-9, 0.01, 0.0100001, 2.5, 13.99, 13.999999, 14, 14.5, -1.96];
    for (let i = 0; i < 150; i++) zs.push(i * 0.0537);
    for (const z of zs)
      expect(Math.abs(refTwoSidedNormal(z) - refTwoSidedNormalDirect(z)), `z=${z}`).toBeLessThan(
        1e-13,
      );
  });
});

describe('[interval_mn_boundary] 边界与退化(fail-closed,不得出 NaN 接受)', () => {
  const allOneVsZero: RefStratum[] = [
    { t: bits(6, 0), c: bits(6, 6) },
    { t: bits(4, 0), c: bits(5, 5) },
  ];
  it('θ0 = +1:每层恰为「对照全 1、处理全 0」→ p = 1;只要有一层不是 → p = 0', () => {
    expect(mnScoreP(cellsOf(allOneVsZero), 1)).toBe(1);
    const broken: RefStratum[] = [...allOneVsZero, { t: bits(4, 1), c: bits(4, 4) }];
    expect(mnScoreP(cellsOf(broken), 1)).toBe(0);
    expect(mnScoreP(cellsOf([{ t: bits(6, 0), c: bits(6, 5) }]), 1)).toBe(0);
  });
  it('θ0 = −1:每层恰为「处理全 1、对照全 0」→ p = 1;否则 p = 0(与 +1 对称)', () => {
    const swapped = allOneVsZero.map((s) => ({ t: s.c, c: s.t }));
    expect(mnScoreP(cellsOf(swapped), -1)).toBe(1);
    expect(mnScoreP(cellsOf(swapped), 1)).toBe(0);
    expect(mnScoreP(cellsOf(allOneVsZero), -1)).toBe(0);
  });
  it('θ0 = 0 且每层内两组取值相同(含全 0 层与全 1 层混排):Ṽ = 0、分子 = 0 → p = 1;不是 NaN', () => {
    const mixed: RefStratum[] = [
      { t: bits(5, 5), c: bits(5, 5) },
      { t: bits(4, 0), c: bits(6, 0) },
    ];
    expect(mnScoreP(cellsOf(mixed), 0)).toBe(1);
    expect(mnScoreP(cellsOf(mixed), -0)).toBe(1);
  });
  it('退化数据整条网格上 p 都是 [0, 1] 内的有限数(没有 NaN)', () => {
    const data: RefStratum[][] = [
      allOneVsZero,
      [{ t: bits(5, 5), c: bits(5, 5) }],
      [{ t: bits(5, 0), c: bits(5, 0) }],
      [
        { t: bits(5, 5), c: bits(5, 5) },
        { t: bits(4, 0), c: bits(6, 0) },
      ],
    ];
    for (const ss of data)
      for (let k = -200; k <= 200; k++) {
        const p = mnScoreP(cellsOf(ss), thetaOf(k));
        expect(Number.isFinite(p), `k=${k}`).toBe(true);
        expect(p).toBeGreaterThanOrEqual(0);
        expect(p).toBeLessThanOrEqual(1);
      }
  });
  it('非法输入抛 RangeError:|θ0| > 1、NaN、没有层、某层某组没有会话', () => {
    const c = cellsOf(allOneVsZero);
    expect(() => mnScoreP(c, 1.0001)).toThrow(RangeError);
    expect(() => mnScoreP(c, -1.0001)).toThrow(RangeError);
    expect(() => mnScoreP(c, Number.NaN)).toThrow(RangeError);
    expect(() => mnScoreP([], 0.1)).toThrow(RangeError);
    expect(() => mnScoreP([{ n1: 0, n0: 3, s1: 0, s0: 1 }], 0.1)).toThrow(RangeError);
  });
});

describe('对称与点估计', () => {
  it('两组互换且 θ0 取负后 p 逐位相同(Object.is),含 θ0 = 0', () => {
    for (const ss of MULTI) {
      const sw = ss.map((s) => ({ t: s.c, c: s.t }));
      for (let k = -200; k <= 200; k += 5)
        expect(
          Object.is(mnScoreP(cellsOf(ss), thetaOf(k)), mnScoreP(cellsOf(sw), -thetaOf(k))),
          `k=${k}`,
        ).toBe(true);
    }
  });
  it('点估计处 Z = 0:θ0 取各层加权平均差时 p = 1', () => {
    for (const ss of MULTI) {
      const cells = cellsOf(ss);
      let top = 0;
      let w = 0;
      for (const c of cells) {
        const n = c.n1 + c.n0;
        top += (c.n1 * c.n0 * (c.s0 / c.n0 - c.s1 / c.n1)) / n;
        w += (c.n1 * c.n0) / n;
      }
      const est = top / w;
      if (Math.abs(est) >= 1) continue;
      expect(mnScoreP(cells, est)).toBeCloseTo(1, 9);
    }
  });
});

describe('二值数据在零附近不再断崖(原置换平移在 θ = 0 与 −0.5pp 之间 p 从 0.17 跌到 0.02)', () => {
  it('F10 形态(4/10 对 8/10):k = 0 与 k = −1 的 p 相差 < 0.02', () => {
    const ss: RefStratum[] = [{ t: bits(10, 4), c: bits(10, 8) }];
    const p0 = mnScoreP(cellsOf(ss), 0);
    const pm = mnScoreP(cellsOf(ss), thetaOf(-1));
    expect(Math.abs(p0 - pm)).toBeLessThan(0.02);
    for (let k = -50; k < 50; k++)
      expect(
        Math.abs(mnScoreP(cellsOf(ss), thetaOf(k)) - mnScoreP(cellsOf(ss), thetaOf(k + 1))),
        `k=${k}`,
      ).toBeLessThan(0.02);
  });
});

describe('C6 不消耗随机流,审计记方法名', () => {
  const bomb: AnalysisRandom = {
    stream: () => {
      throw new Error('C6 不应消耗随机流');
    },
  } as unknown as AnalysisRandom;
  const units: Unit[] = [
    ...bits(10, 4).map((v) => ({ agent: 'claude', project: 'p', arm: 'treat' as const, v })),
    ...bits(10, 8).map((v) => ({ agent: 'claude', project: 'p', arm: 'control' as const, v })),
  ];
  it('constructInterval / inversionP 在 C6 上不碰 random.stream;method = mn_score', () => {
    const r = constructInterval(units, 'c6', bomb, { alpha: 0.1 });
    expect(r.method).toBe('mn_score');
    expect(r.status).toBe('ok');
    expect(inversionP(units, 'c6', 3, bomb)).toBeCloseTo(
      mnScoreP(cellsOf([{ t: bits(10, 4), c: bits(10, 8) }]), 0.015),
      12,
    );
  });
  it('率比类仍走置换,method = permutation(且需要随机流)', () => {
    const u: Unit[] = units.map((x) => ({ ...x, v: x.v + 1 }));
    expect(() => constructInterval(u, 'c1', bomb, { alpha: 0.1 })).toThrow('C6 不应消耗随机流');
    const r = constructInterval(u, 'c1', seededRandom('m'), { alpha: 0.1, permutations: 99 });
    expect(r.method).toBe('permutation');
    expect(
      constructInterval(u, 'c2', seededRandom('m'), { alpha: 0.1, permutations: 99 }).method,
    ).toBe('permutation');
  });
});
