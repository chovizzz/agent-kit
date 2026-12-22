/**
 * V1.5 块 c:区间构造的统计性质(fast-check,固定种子)。
 * ①对偶性 ②包含点估计 ③水平升高区间单调变宽 ④两组互换后率比区间取倒数 ⑤固定种子可复现 ⑥真率比 = 1 时区间不含 1 的比例 ≈ 0.10(精确二项上界)。
 * 一律 fc.check + expect(out.failed):反例以断言失败呈现。数据全部合成;置换次数取小值以便快速,不影响各性质(对偶性等对任意置换次数精确成立)。
 */
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { mulberry32, seededRandom } from '../../../src/rsi/analysis/rng.js';
import type { Unit } from '../../../src/rsi/analysis/types.js';
import { gridOf, type IntervalMetric } from '../../../src/rsi/calib/grid.js';
import {
  constructInterval,
  inversionP,
  type IntervalFound,
  type IntervalResult,
} from '../../../src/rsi/calib/interval.js';

const B = 99;
const FC = { seed: 20261221, numRuns: 40 } as const;

interface Raw {
  treat: number[];
  control: number[];
}
const rawArb: fc.Arbitrary<Raw[]> = fc.array(
  fc.record({
    treat: fc.array(fc.integer({ min: 0, max: 4 }), { minLength: 4, maxLength: 9 }),
    control: fc.array(fc.integer({ min: 0, max: 4 }), { minLength: 4, maxLength: 9 }),
  }),
  { minLength: 1, maxLength: 2 },
);
const AGENTS = ['claude', 'pi'] as const;

function unitsOf(raw: readonly Raw[], metric: IntervalMetric): Unit[] {
  const conv = (x: number): number =>
    metric === 'c6' ? (x >= 2 ? 1 : 0) : metric === 'c2' ? Math.log1p(x) : x;
  return raw.flatMap((s, i) => [
    ...s.treat.map((v) => ({
      agent: AGENTS[i] as string,
      project: 'p',
      arm: 'treat' as const,
      v: conv(v),
    })),
    ...s.control.map((v) => ({
      agent: AGENTS[i] as string,
      project: 'p',
      arm: 'control' as const,
      v: conv(v),
    })),
  ]);
}
const swapArms = (units: readonly Unit[]): Unit[] =>
  units.map((u) => ({ ...u, arm: u.arm === 'treat' ? 'control' : 'treat' }));
const make = (
  units: readonly Unit[],
  metric: IntervalMetric,
  alpha: number,
  seed = 's',
): IntervalResult =>
  constructInterval(units, metric, seededRandom(seed), { alpha, permutations: B });
const usable = (r: IntervalResult): r is IntervalFound =>
  r.status !== 'undecidable' && r.out_of_grid === null;

const metricArb = fc.constantFrom<IntervalMetric>('c1', 'c2', 'c3', 'primary', 'c6');
const alphaArb = fc.constantFrom(0.1, 0.05);

/** 性质体里被真正检查过的次数(防止生成器退化成全部不可判而性质空转) */
function counter(): { n: number; hit: () => true } {
  const c = { n: 0, hit: (): true => ((c.n += 1), true) };
  return c;
}

describe('R21-7.13 区间构造的统计性质', () => {
  it('① 对偶性:网格点在区间内 ⇔ 该点的双侧置换检验 p > alpha(区间内逐点接受,区间外紧邻点被拒绝)', () => {
    const seen = counter();
    const out = fc.check(
      fc.property(rawArb, metricArb, alphaArb, (raw, metric, alpha) => {
        const units = unitsOf(raw, metric);
        const r = make(units, metric, alpha);
        if (!usable(r)) return true;
        seen.hit();
        const half = gridOf(metric).halfSteps;
        const lo = r.lower_k ?? -half;
        const hi = r.upper_k ?? half;
        const p = (k: number): number => inversionP(units, metric, k, seededRandom('s'), B);
        const probe = new Set<number>([lo, hi, Math.round((lo + hi) / 2)]);
        for (let k = lo; k <= hi; k += Math.max(1, Math.floor((hi - lo) / 6))) probe.add(k);
        if (r.lower_k !== null) probe.add(lo - 1);
        if (r.upper_k !== null) probe.add(hi + 1);
        for (const k of probe) {
          const inside = k >= lo && k <= hi;
          if (inside !== p(k) > alpha) return false;
        }
        return true;
      }),
      FC,
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
    expect(seen.n).toBeGreaterThanOrEqual(15);
  });

  it('② 区间包含点估计(容许最近网格点的半个步长)', () => {
    const seen = counter();
    const out = fc.check(
      fc.property(rawArb, metricArb, alphaArb, (raw, metric, alpha) => {
        const r = make(unitsOf(raw, metric), metric, alpha);
        if (!usable(r) || r.estimate === 0 || r.estimate === Infinity) return true;
        seen.hit();
        const h = gridOf(metric).step;
        const c6 = metric === 'c6';
        const below =
          r.lower === null ||
          (c6 ? r.lower - h / 2 <= r.estimate : r.lower * Math.exp(-h / 2) <= r.estimate);
        const above =
          r.upper === null ||
          (c6 ? r.estimate <= r.upper + h / 2 : r.estimate <= r.upper * Math.exp(h / 2));
        return below && above;
      }),
      FC,
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
    expect(seen.n).toBeGreaterThanOrEqual(15);
  });

  it('③ 水平升高区间单调变宽:95% 区间包含 90% 区间(公共随机数下接受集严格嵌套)', () => {
    const seen = counter();
    const out = fc.check(
      fc.property(rawArb, metricArb, (raw, metric) => {
        const units = unitsOf(raw, metric);
        const r90 = make(units, metric, 0.1);
        if (r90.status === 'undecidable') return true;
        const r95 = make(units, metric, 0.05);
        if (r95.status === 'undecidable') return false; // 90% 能判则 95% 必能判
        seen.hit();
        const half = gridOf(metric).halfSteps;
        if (r90.out_of_grid !== null) return true;
        if (r95.out_of_grid !== null) return false;
        return (
          (r95.lower_k ?? -half) <= (r90.lower_k ?? -half) &&
          (r95.upper_k ?? half) >= (r90.upper_k ?? half)
        );
      }),
      FC,
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
    expect(seen.n).toBeGreaterThanOrEqual(25);
  });

  it('④ 两组互换后率比 / 几何均值比区间取倒数(下端 ↔ 1 / 上端,unbounded 标志对调);C6 互换后区间取负', () => {
    const seen = counter();
    const out = fc.check(
      fc.property(rawArb, metricArb, alphaArb, (raw, metric, alpha) => {
        const units = unitsOf(raw, metric);
        const a = make(units, metric, alpha);
        const b = make(swapArms(units), metric, alpha);
        if (!usable(a)) return true;
        if (!usable(b)) return false;
        seen.hit();
        const neg = (k: number | null): number | null => (k === null ? null : -k);
        return (
          b.lower_k === neg(a.upper_k) &&
          b.upper_k === neg(a.lower_k) &&
          b.lower_unbounded === a.upper_unbounded &&
          b.upper_unbounded === a.lower_unbounded
        );
      }),
      FC,
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
    expect(seen.n).toBeGreaterThanOrEqual(15);
  });

  it('⑤ 固定种子可复现:同种子两次逐字段相同;种子字符串进入随机流(改种子不改接口形状)', () => {
    const out = fc.check(
      fc.property(
        rawArb,
        metricArb,
        alphaArb,
        fc.string({ minLength: 1, maxLength: 8 }),
        (raw, metric, alpha, seed) => {
          const units = unitsOf(raw, metric);
          const a = make(units, metric, alpha, seed);
          const b = make(units, metric, alpha, seed);
          return JSON.stringify(a) === JSON.stringify(b);
        },
      ),
      FC,
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
  });
});

/** Bin(n, p) 的尾概率 P(X ≥ x) 与 P(X ≤ x)(迭代 pmf,n 小) */
function binomTails(
  n: number,
  p: number,
): { upper: (x: number) => number; lower: (x: number) => number } {
  const pmf: number[] = [(1 - p) ** n];
  for (let k = 0; k < n; k++) pmf.push(((pmf[k] as number) * (n - k) * p) / ((k + 1) * (1 - p)));
  const sum = (from: number, to: number): number => {
    let s = 0;
    for (let k = from; k <= to; k++) s += pmf[k] as number;
    return s;
  };
  return { upper: (x) => sum(x, n), lower: (x) => sum(0, x) };
}

describe('R21-7.13 ⑥ 真率比 = 1 时区间不含 1 的比例 ≈ 名义水平(固定种子,重复次数写死,精确二项上界)', () => {
  const REPS = 400;
  const poisson = (u: () => number, mean: number): number => {
    const limit = Math.exp(-mean);
    let k = 0;
    let prod = u();
    while (prod > limit) {
      k += 1;
      prod *= u();
    }
    return k;
  };

  // 400 次重复分 4 片(每片一个用例),总次数、数据流与判定不变;单个用例的墙钟降到约 1/4。末尾用例对合计值断言。
  const SHARDS = 4;
  const PER = REPS / SHARDS;

  for (const [alpha, label] of [
    [0.1, '双侧 90%'],
    [0.05, '双侧 95%'],
  ] as const) {
    describe(label, () => {
      // 全部数据按原顺序从同一条流一次生成,分片只分计算
      const stream = mulberry32(0x5eed + Math.round(alpha * 100));
      const data: Unit[][] = [];
      for (let rep = 0; rep < REPS; rep++) {
        const units: Unit[] = [];
        for (const arm of ['treat', 'control'] as const)
          for (let i = 0; i < 25; i++)
            units.push({
              agent: 'claude',
              project: 'p',
              arm,
              v: poisson(() => stream.unit(), 1.2),
            });
        data.push(units);
      }
      // 分片结果按需计算并缓存:分片用例各算一片;合计用例缺哪片补算哪片,所以它不依赖执行顺序,单独跑(-t)也算满 400 次
      type Acc = { reps: number; excl: number; undecidable: number };
      const done: (Acc | undefined)[] = [];
      const shardOf = (shard: number): Acc => {
        const hit = done[shard];
        if (hit !== undefined) return hit;
        const acc: Acc = { reps: 0, excl: 0, undecidable: 0 };
        for (let rep = shard * PER; rep < (shard + 1) * PER; rep++) {
          const r = constructInterval(data[rep] as Unit[], 'c1', seededRandom(`cov-${rep}`), {
            alpha,
            permutations: B,
          });
          acc.reps += 1;
          if (r.status === 'undecidable') {
            acc.undecidable += 1;
            continue;
          }
          const inside =
            r.out_of_grid === null &&
            (r.lower_k === null || r.lower_k <= 0) &&
            (r.upper_k === null || r.upper_k >= 0);
          if (!inside) acc.excl += 1;
        }
        done[shard] = acc;
        return acc;
      };

      for (let shard = 0; shard < SHARDS; shard++)
        it(`分片 ${shard + 1}/${SHARDS}:第 ${shard * PER}–${(shard + 1) * PER - 1} 次重复`, () => {
          expect(shardOf(shard).reps).toBe(PER);
        }, 120_000);

      it(`${REPS} 次重复的「不含 1」次数落在 Bin(${REPS}, ${alpha}) 的 99.9% 上界之内,且不低于 Bin(${REPS}, ${alpha / 2}) 的 0.1% 下界`, () => {
        let reps = 0;
        let excl = 0;
        let undecidable = 0;
        for (let shard = 0; shard < SHARDS; shard++) {
          const acc = shardOf(shard);
          reps += acc.reps;
          excl += acc.excl;
          undecidable += acc.undecidable;
        }
        expect(reps).toBe(REPS);
        const up = binomTails(REPS, alpha);
        let maxOk = 0;
        while (up.upper(maxOk + 1) > 1e-3) maxOk += 1;
        maxOk += 1; // 第一个 P(X ≥ x) ≤ 1e-3 的 x 视为越界
        expect(undecidable).toBeLessThanOrEqual(REPS * 0.01);
        expect(excl).toBeLessThan(maxOk);
        const lowRate = binomTails(REPS, alpha / 2);
        let minOk = 0;
        while (lowRate.lower(minOk) < 1e-3) minOk += 1; // 第一个 P(X ≤ x) ≥ 1e-3 的 x
        expect(excl).toBeGreaterThanOrEqual(minOk);
      }, 120_000);
    });
  }
});

describe('R21-7.13 ⑦ C6(二值,分层 MN 得分检验)在真差值 ≠ 0 时的名义覆盖率', () => {
  /**
   * 每个场景:各层 (处理组会话数, 对照组会话数, 处理组完整率, 对照组完整率);各层真差值(对照 − 处理)都等于 trueK 个 0.5pp,
   * 落在网格点上,所以「区间含真值」就是 lower_k ≤ trueK ≤ upper_k。
   * 容差 = 方法偏差预算 + 蒙特卡洛 SE 预算,只设单侧上界(不覆盖的比例 ≤ α + 0.03),因为要防的是欠覆盖;过保守(覆盖率偏高)不违反名义水平,不在此判:
   *  - 方法偏差预算:MN 得分区间在这些样本量下的实际覆盖率与名义值相差通常在 1–2 个百分点内(Miettinen–Nurminen 1985;Newcombe 1998 的比较),另加网格取整(0.5pp)与「不可判算未覆盖」的口径,合计留 2 个百分点。
   *  - 蒙特卡洛 SE 预算:REPS = 2000 次重复下标准误 √(0.1 × 0.9 / 2000) ≈ 0.0067,留 1 个百分点(约 1.5 倍 SE,单侧)。
   * 固定种子,所以结果确定;两部分预算合计 3 个百分点,是经验余量,不是严格置信界。
   * 对照:原来的「平移后置换」在这类二值数据上会系统性欠覆盖(例如 6 对 6、真差 +85pp 时,0/6 对 6/6 的概率就有约 39%,区间退化为 [+100pp, ∞))。
   */
  const REPS = 2000;
  const SCENARIOS: { name: string; trueK: number; strata: [number, number, number, number][] }[] = [
    {
      name: '真差 +30pp,两层',
      trueK: 60,
      strata: [
        [22, 28, 0.55, 0.85],
        [15, 15, 0.4, 0.7],
      ],
    },
    {
      name: '真差 −30pp,两层(处理组更好)',
      trueK: -60,
      strata: [
        [22, 28, 0.8, 0.5],
        [15, 15, 0.65, 0.35],
      ],
    },
    {
      name: '真差 +85pp,6 对 6(置换平移欠覆盖的动机场景)',
      trueK: 170,
      strata: [[6, 6, 0.1, 0.95]],
    },
    { name: '真差 +20pp,40 对 40', trueK: 40, strata: [[40, 40, 0.6, 0.8]] },
  ];
  for (const sc of SCENARIOS)
    for (const alpha of [0.1, 0.05] as const)
      it(`${sc.name},α = ${alpha}:区间不含真值的比例 ≤ α + 0.03,不可判的比例 ≤ 1%`, () => {
        const stream = mulberry32(0x6c6 + sc.trueK + Math.round(alpha * 100));
        let uncovered = 0;
        let undecidable = 0;
        for (let rep = 0; rep < REPS; rep++) {
          const units: Unit[] = [];
          sc.strata.forEach(([nt, nc, pt, pc], i) => {
            for (let j = 0; j < nt; j++)
              units.push({
                agent: AGENTS[i] as string,
                project: 'p',
                arm: 'treat',
                v: stream.unit() < pt ? 1 : 0,
              });
            for (let j = 0; j < nc; j++)
              units.push({
                agent: AGENTS[i] as string,
                project: 'p',
                arm: 'control',
                v: stream.unit() < pc ? 1 : 0,
              });
          });
          const r = constructInterval(units, 'c6', seededRandom(`c6cov-${rep}`), { alpha });
          if (r.status === 'undecidable') {
            undecidable += 1;
            uncovered += 1; // 严格口径:不可判也算没覆盖
            continue;
          }
          const covered =
            r.out_of_grid === null &&
            (r.lower_k === null || r.lower_k <= sc.trueK) &&
            (r.upper_k === null || r.upper_k >= sc.trueK);
          if (!covered) uncovered += 1;
        }
        expect(undecidable).toBeLessThanOrEqual(REPS * 0.01);
        expect(uncovered).toBeLessThanOrEqual(Math.floor(REPS * (alpha + 0.03)));
      });
});
