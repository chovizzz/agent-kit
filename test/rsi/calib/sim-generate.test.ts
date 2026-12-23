/**
 * V1.5 块 d:生成器与重抽样器的性质(固定种子;样本量写在测试里)。
 * ① 重抽样保持每层两组人数(与位置);② 生成器的样本均值 / 离散度在容差内等于输入参数(容差按标准误取 ≥ 7σ);同种子逐比特一致。
 * 二项比例用精确二项双侧尾判据(尾概率 < 1e-6 才算偏离)。变异锚点:sim_generate_dispersion_ignored、sim_resample_arm_ignored。
 */
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { AnalysisRngError, seededRandom } from '../../../src/rsi/analysis/rng.js';
import {
  generateSessions,
  sampleCount,
  type GenSpec,
  type RateSpec,
} from '../../../src/rsi/calib/generate.js';
import { resampleSessions } from '../../../src/rsi/calib/resample.js';
import type { SimSession } from '../../../src/rsi/calib/sim-types.js';
import { binomTwoSided } from './sim-fixtures.js';

const FC = { seed: 20261222, numRuns: 60 } as const;

const rate = (control_rate: number, rate_ratio: number, dispersion: number): RateSpec => ({
  control_rate,
  rate_ratio,
  dispersion,
});
const spec = (over: Partial<GenSpec> & Pick<GenSpec, 'strata'>): GenSpec => ({
  primary: rate(1, 1, 0),
  c1: rate(1, 1, 0),
  c3: rate(1, 1, 0),
  retry_chain: rate(1, 1, 0),
  tool_calls: rate(1, 1, 0),
  c6: { control_complete: 0.5, treat_complete: 0.5 },
  ...over,
});

const mean = (xs: readonly number[]): number => xs.reduce((a, x) => a + x, 0) / xs.length;
const variance = (xs: readonly number[]): number => {
  const m = mean(xs);
  return xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1);
};
const armOf = (ss: readonly SimSession[], arm: 'treat' | 'control'): SimSession[] =>
  ss.filter((s) => s.arm === arm);
const valuesOf = (ss: readonly SimSession[], f: (s: SimSession) => number | null): number[] =>
  ss.map((s) => {
    const v = f(s);
    expect(v).not.toBeNull();
    return v as number;
  });

describe('生成器:负二项(伽马–泊松)', () => {
  const N = 50_000;
  const sessions = generateSessions(
    spec({
      strata: [{ agent: 'claude', project: 'p', n_treat: N, n_control: N }],
      primary: rate(2, 0.5, 0.5),
      c1: rate(0.8, 1, 0),
    }),
    seededRandom('sim-generate:moments'),
  );

  it('样本量:每组恰 50000 个会话', () => {
    expect(armOf(sessions, 'control').length).toBe(N);
    expect(armOf(sessions, 'treat').length).toBe(N);
  });

  it('对照组:均值 2、方差 μ + φμ² = 4(φ = 0.5),容差 5% / 15%(≥ 9σ)', () => {
    const xs = valuesOf(armOf(sessions, 'control'), (s) => s.primary);
    expect(Math.abs(mean(xs) / 2 - 1)).toBeLessThan(0.05);
    expect(Math.abs(variance(xs) / 4 - 1)).toBeLessThan(0.15);
  });

  it('处理组:率比 0.5 → 均值 1、方差 1 + 0.5 = 1.5', () => {
    const xs = valuesOf(armOf(sessions, 'treat'), (s) => s.primary);
    expect(Math.abs(mean(xs) / 1 - 1)).toBeLessThan(0.05);
    expect(Math.abs(variance(xs) / 1.5 - 1)).toBeLessThan(0.15);
  });

  it('离散度 0 退化为泊松:方差 ≈ 均值(0.8)', () => {
    const xs = valuesOf(armOf(sessions, 'control'), (s) => s.c1);
    expect(Math.abs(mean(xs) / 0.8 - 1)).toBeLessThan(0.05);
    expect(Math.abs(variance(xs) / 0.8 - 1)).toBeLessThan(0.1);
  });

  it('大均值走「泊松之和」分支:均值 80、φ = 0.1 → 均值 ±3%、方差 80 + 640 = 720 ±15%', () => {
    const stream = seededRandom('sim-generate:big').stream('x');
    const xs = Array.from({ length: 20_000 }, () => sampleCount(80, 0.1, stream));
    expect(Math.abs(mean(xs) / 80 - 1)).toBeLessThan(0.03);
    expect(Math.abs(variance(xs) / 720 - 1)).toBeLessThan(0.15);
  });

  it('C6 的完整率:精确二项双侧尾 ≥ 1e-6(N = 20000,p = 0.9)', () => {
    const g = generateSessions(
      spec({
        strata: [{ agent: 'pi', project: 'q', n_treat: 0, n_control: 20_000 }],
        c6: { control_complete: 0.9, treat_complete: 0.9 },
      }),
      seededRandom('sim-generate:c6'),
    );
    const k = g.filter((s) => s.complete === true).length;
    expect(binomTwoSided(20_000, k, 0.9)).toBeGreaterThan(1e-6);
  });

  it('判据本身在 p = 0 / 1 的退化分布上:只有唯一可能值不算偏离,其余尾概率为 0', () => {
    expect([binomTwoSided(10, 0, 0), binomTwoSided(10, 1, 0), binomTwoSided(10, 10, 0)]).toEqual([
      1, 0, 0,
    ]);
    expect([binomTwoSided(10, 10, 1), binomTwoSided(10, 9, 1), binomTwoSided(10, 0, 1)]).toEqual([
      1, 0, 0,
    ]);
  });
});

describe('生成器:层人数、可复现、校验', () => {
  it('性质:任意规格下每层两组人数恰为规格值;同种子逐比特一致;所有计数是非负整数', () => {
    const out = fc.check(
      fc.property(
        fc.array(
          fc.record({
            agent: fc.constantFrom('claude', 'pi'),
            project: fc.constantFrom('a', 'b', 'c'),
            n_treat: fc.integer({ min: 0, max: 12 }),
            n_control: fc.integer({ min: 0, max: 12 }),
          }),
          { minLength: 1, maxLength: 4 },
        ),
        fc.string({ minLength: 1, maxLength: 8 }),
        (rows, seed) => {
          // 同 (agent, project) 重复出现时合并人数
          const merged = new Map<string, (typeof rows)[number]>();
          for (const r of rows) {
            const key = `${r.agent}/${r.project}`;
            const m = merged.get(key);
            merged.set(
              key,
              m === undefined
                ? { ...r }
                : { ...m, n_treat: m.n_treat + r.n_treat, n_control: m.n_control + r.n_control },
            );
          }
          const strata = [...merged.values()];
          const sp = spec({ strata, primary: rate(1.5, 0.7, 0.4) });
          const a = generateSessions(sp, seededRandom(seed));
          const b = generateSessions(sp, seededRandom(seed));
          if (JSON.stringify(a) !== JSON.stringify(b)) return false;
          for (const st of strata) {
            const mine = a.filter((s) => s.agent === st.agent && s.project === st.project);
            if (mine.filter((s) => s.arm === 'treat').length !== st.n_treat) return false;
            if (mine.filter((s) => s.arm === 'control').length !== st.n_control) return false;
          }
          return a.every((s) =>
            [s.primary, s.c1, s.c3, s.retry_chain_max, s.tool_calls].every(
              (v) => v !== null && Number.isSafeInteger(v) && v >= 0,
            ),
          );
        },
      ),
      FC,
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
  });

  it('不同种子给出不同序列', () => {
    const sp = spec({ strata: [{ agent: 'claude', project: 'p', n_treat: 30, n_control: 30 }] });
    const a = generateSessions(sp, seededRandom('s1'));
    const b = generateSessions(sp, seededRandom('s2'));
    expect(JSON.stringify(a)).not.toBe(JSON.stringify(b));
  });

  it('负例:非法参数抛 RangeError(负率、NaN、负离散度、非整数人数、越界概率)', () => {
    const ok = spec({ strata: [{ agent: 'claude', project: 'p', n_treat: 2, n_control: 2 }] });
    const r = seededRandom('x');
    expect(() => generateSessions({ ...ok, primary: rate(-1, 1, 0) }, r)).toThrow(RangeError);
    expect(() => generateSessions({ ...ok, c1: rate(1, Number.NaN, 0) }, r)).toThrow(RangeError);
    expect(() => generateSessions({ ...ok, c3: rate(1, 1, -0.1) }, r)).toThrow(RangeError);
    expect(() =>
      generateSessions(
        { ...ok, strata: [{ agent: 'pi', project: 'p', n_treat: 1.5, n_control: 2 }] },
        r,
      ),
    ).toThrow(RangeError);
    expect(() => generateSessions({ ...ok, primary: rate(1e7, 1, 0) }, r)).toThrow(RangeError);
    expect(() => generateSessions({ ...ok, primary: rate(1, 1, 1e-12) }, r)).toThrow(RangeError);
    expect(() =>
      generateSessions({ ...ok, c6: { control_complete: 1.1, treat_complete: 0 } }, r),
    ).toThrow(RangeError);
  });
});

describe('生成器:伽马混合后的泊松均值有上界', () => {
  it('μ = 1e6、离散度 1:混合均值超过 1e6 时抛错(不做超长抽样、不截断)', () => {
    const stream = seededRandom('sim-generate:lambda').stream('x');
    expect(() => {
      for (let i = 0; i < 20; i++) sampleCount(1e6, 1, stream);
    }).toThrow(/泊松均值超出/);
  });
});

describe('重抽样器:保持每层两组人数', () => {
  const sessionArb: fc.Arbitrary<SimSession> = fc.record({
    agent: fc.constantFrom('claude' as const, 'pi' as const),
    project: fc.constantFrom('a', 'b'),
    arm: fc.constantFrom('treat' as const, 'control' as const),
    primary: fc.integer({ min: 0, max: 9 }),
    c1: fc.integer({ min: 0, max: 9 }),
    c3: fc.integer({ min: 0, max: 9 }),
    retry_chain_max: fc.option(fc.integer({ min: 0, max: 9 }), { nil: null }),
    tool_calls: fc.integer({ min: 0, max: 9 }),
    complete: fc.option(fc.boolean(), { nil: null }),
  });
  const keyOf = (s: SimSession): string => `${s.agent}/${s.project}/${s.arm}`;

  it('性质:每个位置的层与组不变(人数、顺序同);每个会话整条抽自原样本同层同组的池;同种子一致', () => {
    const out = fc.check(
      fc.property(
        fc.array(sessionArb, { minLength: 1, maxLength: 40 }),
        fc.string({ minLength: 1, maxLength: 6 }),
        (input, seed) => {
          const a = resampleSessions(input, seededRandom(seed));
          const b = resampleSessions(input, seededRandom(seed));
          if (JSON.stringify(a) !== JSON.stringify(b)) return false;
          if (a.length !== input.length) return false;
          const pool = new Map<string, Set<string>>();
          for (const s of input) {
            const k = keyOf(s);
            const set = pool.get(k) ?? new Set<string>();
            set.add(JSON.stringify(s));
            pool.set(k, set);
          }
          return a.every(
            (s, i) =>
              keyOf(s) === keyOf(input[i] as SimSession) &&
              (pool.get(keyOf(s)) as Set<string>).has(JSON.stringify(s)),
          );
        },
      ),
      FC,
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
  });

  it('绑定:两个组取值互不相交时,重抽样后处理组仍只含处理组的取值(组别没有被混用)', () => {
    const input: SimSession[] = [];
    for (let i = 0; i < 30; i++)
      input.push({
        agent: 'claude',
        project: 'p',
        arm: i % 2 === 0 ? 'treat' : 'control',
        primary: i % 2 === 0 ? 100 + i : i,
        c1: 0,
        c3: 0,
        retry_chain_max: 0,
        tool_calls: 0,
        complete: true,
      });
    const out = resampleSessions(input, seededRandom('r'));
    expect(out.filter((s) => s.arm === 'treat').length).toBe(15);
    for (const s of out) expect((s.primary as number) >= 100).toBe(s.arm === 'treat');
  });

  it('不同种子给出不同的重抽样结果,且确有放回(取值互异的 30 个会话里出现重复)', () => {
    const input: SimSession[] = Array.from({ length: 30 }, (_x, i) => ({
      agent: 'claude' as const,
      project: 'p',
      arm: i % 2 === 0 ? ('treat' as const) : ('control' as const),
      primary: i,
      c1: 0,
      c3: 0,
      retry_chain_max: 0,
      tool_calls: 0,
      complete: true,
    }));
    const a = resampleSessions(input, seededRandom('s1'));
    const b = resampleSessions(input, seededRandom('s2'));
    expect(JSON.stringify(a)).not.toBe(JSON.stringify(b));
    expect(new Set(a.map((s) => s.primary)).size).toBeLessThan(30);
  });

  it('空输入得空输出', () => {
    expect(resampleSessions([], seededRandom('r'))).toEqual([]);
  });

  it.each([1, -0.1, Number.NaN, Infinity])(
    '非法随机数 %s:抛 AnalysisRngError,不静默取样',
    (bad) => {
      const one: SimSession = {
        agent: 'claude',
        project: 'p',
        arm: 'treat',
        primary: 1,
        c1: 0,
        c3: 0,
        retry_chain_max: 0,
        tool_calls: 0,
        complete: true,
      };
      const random = { seed: 'bad', stream: () => ({ unit: () => bad }) };
      expect(() => resampleSessions([one], random)).toThrow(AnalysisRngError);
    },
  );
});
