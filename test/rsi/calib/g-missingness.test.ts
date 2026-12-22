/**
 * V1.5 块 g:C6 缺失机制。手算夹具 + 属性(MCAR 拒绝率受控、MNAR 检出)+ 负例(全关联 / 样本不足 / 全缺失)。
 * 容差依据:MCAR 下每次检验的拒绝概率 ≤ 名义 α(置换检验精确有效,Bonferroni 只会更保守),
 * 所以 N 次独立数据集里的拒绝数 ≤ Bin(N, α) 的 1 − 1e-6 上分位;MNAR 用远大于噪声的差(0.15 对 0.45,每臂 100),真功效接近 1,要求检出率 > 0.8。
 * Bonferroni 有单独的端到端夹具(见下)。
 * 置换次数在属性里取 399(99 次时 3 个维度的最小可达合并 p 是 0.06,检验没有功效);判据本身只用契约常量。
 * 变异锚点(表由主代理出):missingness_ignores_arm、missingness_p_one_sided_wrong_direction、missingness_threshold_inverted、
 * missingness_underpowered_permutations_negligible、missingness_retained_unchecked、
 * missingness_bonferroni_dropped、missingness_constant_strata_tested。
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  RSI_CALIB_MCAR_P_MIN,
  RSI_CALIB_MIN_OBSERVED_SESSIONS,
} from '../../../src/contracts/rsi.js';
import { permutationP } from '../../../src/rsi/analysis/permute.js';
import { seededRandom } from '../../../src/rsi/analysis/rng.js';
import { buildStrata } from '../../../src/rsi/analysis/strata.js';
import { AnalysisInputError } from '../../../src/rsi/analysis/types.js';
import {
  assessMissingness,
  exactFloorReachable,
  worstCaseRateRatio,
  type C6Line,
} from '../../../src/rsi/calib/missingness.js';
import { twoSidedPermutationP } from '../../../src/rsi/calib/two-sided.js';
import { binomUpper, genLines } from './g-fixture.js';

const PERMS = 399; // 最小可达合并 p = 2·3/400 = 0.015 < 0.05(99 次时是 0.06,永远拒绝不了)
const rnd = (s: string) => seededRandom(`g-test:${s}`);

describe('twoSidedPermutationP', () => {
  it('= min(1, 2·min(原方向, 互换方向)),两次用 :hi / :lo 标签的流(独立重算)', () => {
    const units = [
      ...[1, 1, 0, 1, 1].map((v) => ({ agent: 'a', project: '-', arm: 'treat' as const, v })),
      ...[0, 1, 0, 0, 1].map((v) => ({ agent: 'a', project: '-', arm: 'control' as const, v })),
    ];
    const { strata } = buildStrata(units);
    const random = rnd('two');
    const got = twoSidedPermutationP(strata, 'completeness_diff', 499, random, 'x');
    const hi = permutationP(strata, 'completeness_diff', 499, random.stream('x:hi'));
    const sw = strata.map((s) => ({ ...s, treat: s.control, control: s.treat }));
    const lo = permutationP(sw, 'completeness_diff', 499, random.stream('x:lo'));
    expect(got.p).toBe(Math.min(1, 2 * Math.min(hi.p, lo.p)));
    expect(hi.observed).toBeCloseTo(-0.4, 12); // control 完整率 0.4 − treat 0.8
  });

  it('极端夹具(处理组全 1、控制组全 0,每组 4):真 p = 2 / 70 ≈ 0.0286', () => {
    const units = [
      ...[1, 1, 1, 1].map((v) => ({ agent: 'a', project: '-', arm: 'treat' as const, v })),
      ...[0, 0, 0, 0].map((v) => ({ agent: 'a', project: '-', arm: 'control' as const, v })),
    ];
    const { strata } = buildStrata(units);
    const t = twoSidedPermutationP(strata, 'completeness_diff', 4000, rnd('ext'), 'e');
    expect(t.p).toBeGreaterThan(0.015);
    expect(t.p).toBeLessThan(0.045);
  });
});

describe('worstCaseRateRatio(手算)', () => {
  it('处理组缺 2 个会话、单会话上界 3', () => {
    const w = worstCaseRateRatio({
      treat: { observed_sessions: 10, events: 5, missing_sessions: 2, max_events_per_session: 3 },
      control: {
        observed_sessions: 10,
        events: 10,
        missing_sessions: 0,
        max_events_per_session: 3,
      },
    });
    expect(w.observed_only).toBeCloseTo(0.5, 12);
    expect(w.upper).toBeCloseTo(11 / 12, 12);
    expect(w.lower).toBeCloseTo(5 / 12 / 1, 12);
  });
  it('控制组零事件、处理组有事件 → 上界 Infinity;负数输入抛错', () => {
    const w = worstCaseRateRatio({
      treat: { observed_sessions: 5, events: 2, missing_sessions: 0, max_events_per_session: 1 },
      control: { observed_sessions: 5, events: 0, missing_sessions: 0, max_events_per_session: 1 },
    });
    expect(w.upper).toBe(Infinity);
    expect(() =>
      worstCaseRateRatio({
        treat: { observed_sessions: -1, events: 0, missing_sessions: 0, max_events_per_session: 0 },
        control: {
          observed_sessions: 1,
          events: 0,
          missing_sessions: 0,
          max_events_per_session: 0,
        },
      }),
    ).toThrow(AnalysisInputError);
  });
});

describe('assessMissingness 负例与边界', () => {
  it('C6 全部关联成功 → not_applicable,不输出 p,不跑检验', () => {
    const lines = genLines(1, 100, { treat: 0, control: 0 });
    const r = assessMissingness(lines, { random: rnd('na'), permutations: PERMS });
    expect(r.conclusion).toBe('not_applicable');
    expect(r.p).toBeNull();
    expect(r.dimensions).toEqual([]);
    expect(r.seed).toBe('g-test:na');
  });
  it('样本不足(< 契约下限)→ inconclusive,不记 negligible', () => {
    const lines = genLines(2, RSI_CALIB_MIN_OBSERVED_SESSIONS / 2 - 1, {
      treat: 0.3,
      control: 0.3,
    });
    expect(lines.length).toBeLessThan(RSI_CALIB_MIN_OBSERVED_SESSIONS);
    const r = assessMissingness(lines, { random: rnd('few'), permutations: PERMS });
    expect(r.conclusion).toBe('inconclusive');
    expect(r.p).toBeNull();
  });
  it('全部缺失 → inconclusive', () => {
    const lines = genLines(3, 100, { treat: 1, control: 1 });
    expect(assessMissingness(lines, { random: rnd('all'), permutations: PERMS }).conclusion).toBe(
      'inconclusive',
    );
  });
  it('缺失会话无项目:项目维度记 insufficient,其余维度照常检验', () => {
    const lines = genLines(4, 100, { treat: 0.3, control: 0.3 });
    const r = assessMissingness(lines, { random: rnd('proj'), permutations: PERMS });
    const byDim = Object.fromEntries(r.dimensions.map((d) => [d.dimension, d.status]));
    expect(byDim).toEqual({
      arm: 'tested',
      agent: 'tested',
      time: 'tested',
      project: 'insufficient',
    });
  });
  it('同种子同输入逐比特同结果;种子写进结果', () => {
    const lines = genLines(5, 100, { treat: 0.2, control: 0.3 });
    const a = assessMissingness(lines, { random: rnd('rep'), permutations: PERMS });
    const b = assessMissingness(lines, { random: rnd('rep'), permutations: PERMS });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(a.seed).toBe('g-test:rep');
  });
  it('截断占比 = 不可判行 /(行 + 不可判行);非法输入抛错', () => {
    const lines = genLines(6, 100, { treat: 0, control: 0 });
    const r = assessMissingness(lines, { random: rnd('t'), unjudgeableLines: 50 });
    expect(r.truncation.share).toBeCloseTo(50 / 250, 12);
    expect(() => assessMissingness(lines, { unjudgeableLines: -1 })).toThrow(AnalysisInputError);
    const bad = [{ ...(lines[0] as C6Line), day: 1.5 }];
    expect(() => assessMissingness(bad)).toThrow(AnalysisInputError);
  });
  it('缺失行全在被丢弃的层、保留层内全部完整 → 没有可检验维度,不得记 negligible', () => {
    const lines: C6Line[] = [];
    const push = (agent: string, arm: 'treat' | 'control', n: number, complete: boolean): void => {
      for (let i = 0; i < n; i++) lines.push({ agent, arm, project: null, day: 1, complete });
    };
    push('claude', 'treat', 75, true);
    push('claude', 'control', 75, true);
    push('pi', 'treat', 50, false);
    const r = assessMissingness(lines, { random: rnd('const'), permutations: PERMS });
    expect(r.dimensions.map((d) => d.status)).toEqual([
      'insufficient',
      'insufficient',
      'insufficient',
      'insufficient',
    ]);
    expect(r.dimensions[0]?.dropped_sessions).toBe(50);
    expect(r.conclusion).toBe('inconclusive');
    expect(r.p).toBeNull();
  });
  it('空输入 → inconclusive(不是 not_applicable)', () => {
    expect(assessMissingness([]).conclusion).toBe('inconclusive');
  });
  it('时间维度:中位日并列到最大日时仍被检验(早日全缺失 / 晚日全完整)能检出', () => {
    const lines: C6Line[] = [];
    for (let i = 0; i < 200; i++) {
      // 早日 80 行、晚日 120 行:下中位数落在最大日上,走并列分支
      const early = i % 5 < 2;
      lines.push({
        agent: i % 4 < 2 ? 'claude' : 'pi',
        project: null,
        arm: i % 8 < 4 ? 'treat' : 'control',
        day: early ? 1 : 2,
        complete: !early || i % 10 === 0,
      });
    }
    const r = assessMissingness(lines, { random: rnd('tie'), permutations: PERMS });
    expect(r.dimensions.find((d) => d.dimension === 'time')?.status).toBe('tested');
    expect(r.dimensions.find((d) => d.dimension === 'time')?.p).toBeLessThan(RSI_CALIB_MCAR_P_MIN);
    expect(r.conclusion).toBe('non_negligible');
  });
  it('arm 维度无法检验(只有一个臂)且其余无证据 → inconclusive,不记 negligible', () => {
    const lines = genLines(8, 100, { treat: 0.3, control: 0.3 }).map((l) => ({
      ...l,
      arm: 'treat' as const,
    }));
    const r = assessMissingness(lines, { random: rnd('onearm'), permutations: PERMS });
    expect(r.dimensions.find((d) => d.dimension === 'arm')?.status).toBe('insufficient');
    expect(r.conclusion).not.toBe('negligible');
  });
  it('可忽略一侧:MCAR 夹具总 p ≥ 常量 → negligible;arms 选项透传最坏情形', () => {
    const arms = {
      treat: { observed_sessions: 10, events: 5, missing_sessions: 2, max_events_per_session: 3 },
      control: {
        observed_sessions: 10,
        events: 10,
        missing_sessions: 0,
        max_events_per_session: 3,
      },
    };
    const r = assessMissingness(genLines(9, 100, { treat: 0.3, control: 0.3 }), {
      random: rnd('ok'),
      permutations: PERMS,
      arms,
    });
    expect(r.p).not.toBeNull();
    expect(r.p as number).toBeGreaterThanOrEqual(RSI_CALIB_MCAR_P_MIN);
    expect(r.conclusion).toBe('negligible');
    expect(r.worst_case?.upper).toBeCloseTo(11 / 12, 12);
  });
  it('阈值取自契约:p 恰在常量两侧时结论相反(夹具:arm 缺失差极大 → non_negligible)', () => {
    const r = assessMissingness(genLines(7, 100, { treat: 0.1, control: 0.6 }), {
      random: rnd('thr'),
      permutations: PERMS,
    });
    expect(r.p).not.toBeNull();
    expect(r.p as number).toBeLessThan(RSI_CALIB_MCAR_P_MIN);
    expect(r.conclusion).toBe('non_negligible');
  });
});

describe('分层后的有效样本', () => {
  /** claude 195 / 1:control 不足 2,整层丢弃;pi 每组 `pi` 行。缺失与 arm 无关的固定花样 */
  const skewed = (pi: number): C6Line[] => {
    const lines: C6Line[] = [];
    const push = (agent: string, arm: 'treat' | 'control', n: number): void => {
      for (let i = 0; i < n; i++)
        lines.push({ agent, arm, project: null, day: lines.length % 14, complete: i % 3 !== 0 });
    };
    push('claude', 'treat', 199 - 2 * pi);
    push('claude', 'control', 1);
    push('pi', 'treat', pi);
    push('pi', 'control', pi);
    return lines;
  };
  it.each([2, 10])('pi 每组 %i:arm 维度只剩几行 → insufficient,结论不得是 negligible', (pi) => {
    const lines = skewed(pi);
    expect(lines).toHaveLength(200);
    const r = assessMissingness(lines, { random: rnd(`skew${pi}`), permutations: PERMS });
    const arm = r.dimensions.find((d) => d.dimension === 'arm');
    expect(arm?.status).toBe('insufficient');
    expect(arm?.p).toBeNull();
    expect(arm?.dropped_sessions).toBe(200 - 2 * pi);
    expect(r.conclusion).not.toBe('negligible');
  });
  it('精确置换空间:2 对 2 单层达不到(1/6),三层(1/216)与 10 对 10 达得到', () => {
    const layer = (n: number) => ({
      agent: 'a',
      project: null,
      treat: Array<number>(n).fill(0),
      control: Array<number>(n).fill(1),
    });
    expect(exactFloorReachable([layer(2)], 4, RSI_CALIB_MCAR_P_MIN)).toBe(false);
    expect(exactFloorReachable([layer(2), layer(2), layer(2)], 4, RSI_CALIB_MCAR_P_MIN)).toBe(true);
    expect(exactFloorReachable([layer(10)], 4, RSI_CALIB_MCAR_P_MIN)).toBe(true);
  });
  it('permutations 非正整数 → 抛错(零缺失、不跑置换的路径也一样)', () => {
    const lines = genLines(10, 100, { treat: 0, control: 0 });
    for (const permutations of [Number.NaN, -2, 0, 1.5])
      expect(() => assessMissingness(lines, { permutations })).toThrow(AnalysisInputError);
  });
});

describe('置换次数不足', () => {
  it('最小可达合并 p ≥ 阈值时,即便缺失与 arm 强相关也不得静默返回 negligible', () => {
    const lines = genLines(7, 100, { treat: 0.1, control: 0.6 });
    const few = assessMissingness(lines, { random: rnd('thr'), permutations: 99 });
    const tested = few.dimensions.filter((d) => d.status === 'tested').length;
    expect((2 * tested) / (1 + 99)).toBeGreaterThanOrEqual(RSI_CALIB_MCAR_P_MIN);
    expect(few.conclusion).toBe('inconclusive');
    const enough = assessMissingness(lines, { random: rnd('thr'), permutations: PERMS });
    expect(enough.conclusion).toBe('non_negligible');
  });
});

/**
 * Bonferroni 端到端:arm 维度的 p 落在 [α/k, α)(k = 4 个已检验维度),合并后应 ≥ α。
 * 构造:agent × arm 四个格子各 52 行,格内按 日(1/2)× 项目(p0/p1)均分 4 组;处理组每组缺 3、控制组每组缺 5。
 * agent / 时间 / 项目三个维度两侧缺失数完全相同(观测差恰为 0,双侧 p 封顶 1);arm 维度的精确双侧 p(超几何卷积)= 0.0242。
 */
describe('Bonferroni 合并', () => {
  const lines: C6Line[] = [];
  for (const agent of ['claude', 'pi'])
    for (const arm of ['treat', 'control'] as const)
      for (const day of [1, 2])
        for (const project of ['p0', 'p1'])
          for (let i = 0; i < 13; i++)
            lines.push({ agent, arm, day, project, complete: i >= (arm === 'treat' ? 3 : 5) });

  it('单维 p < α 但 × 维度数后 ≥ α → negligible', () => {
    const r = assessMissingness(lines, { random: rnd('bonf'), permutations: 3999 });
    expect(r.dimensions.map((d) => d.status)).toEqual(['tested', 'tested', 'tested', 'tested']);
    const byDim = new Map(r.dimensions.map((d) => [d.dimension, d.p as number]));
    const armP = byDim.get('arm') as number;
    // 前提:夹具确实落在合并会改变结论的窗口里
    expect(armP).toBeGreaterThanOrEqual(RSI_CALIB_MCAR_P_MIN / r.dimensions.length);
    expect(armP).toBeLessThan(RSI_CALIB_MCAR_P_MIN);
    expect([byDim.get('agent'), byDim.get('time'), byDim.get('project')]).toEqual([1, 1, 1]);
    expect(r.conclusion).toBe('negligible');
    expect(r.p).toBeCloseTo(armP * r.dimensions.length, 12);
  });
});

/*
 * 两条统计属性按数据集切成小用例(单用例超时余量),累计后在最后一条里做与整体相同的断言;
 * 数据集由 fc.sample 按固定种子抽取;随机流标签规则、置换次数与总重复数不变。最后一条同时要求每个切片都跑完。
 */
const REPS = 30;
const CHUNK = 5;
const CHUNKS = Array.from({ length: REPS / CHUNK }, (_, c) => c);

describe('属性:MCAR 生成器', () => {
  const samples = fc.sample(
    fc.record({
      seed: fc.integer({ min: 1, max: 1_000_000 }),
      pm: fc.double({ min: 0.1, max: 0.6, noNaN: true }),
    }),
    { numRuns: 10, seed: 20261221 },
  );
  const cases = samples.flatMap((s, n) => CHUNKS.map((c) => ({ ...s, n, c })));
  const tally = { chunks: 0, total: 0, decided: 0, rejects: 0 };

  it.each(cases)('数据集组 $n 切片 $c', ({ seed, pm, c }) => {
    for (let k = c * CHUNK; k < (c + 1) * CHUNK; k++) {
      const lines = genLines(seed * 100 + k, 100, { treat: pm, control: pm });
      const r = assessMissingness(lines, {
        random: rnd(`mcar${seed}:${k}`),
        permutations: PERMS,
      });
      tally.total += 1;
      if (r.conclusion === 'non_negligible' || r.conclusion === 'negligible') tally.decided += 1;
      if (r.conclusion === 'non_negligible') tally.rejects += 1;
    }
    tally.chunks += 1;
  });

  it('拒绝数不超过 Bin(N, α) 的 1−1e-6 上分位', () => {
    expect(tally.chunks).toBe(cases.length);
    expect(tally.total).toBe(REPS * samples.length);
    // 守卫:检验须真的下了结论(大量 inconclusive 会让「拒绝数少」恒真)
    expect(tally.decided).toBeGreaterThan(0.9 * tally.total);
    expect(tally.rejects).toBeLessThanOrEqual(binomUpper(tally.total, RSI_CALIB_MCAR_P_MIN, 1e-6));
  });
});

describe.each([
  [0.15, 0.45],
  [0.45, 0.15],
] as const)('属性:MNAR(处理组缺失率 %f,控制组 %f)', (pt, pc) => {
  const seeds = fc.sample(fc.integer({ min: 1, max: 1_000_000 }), { numRuns: 2, seed: 7 });
  const cases = seeds.flatMap((seed, n) => CHUNKS.map((c) => ({ seed, n, c })));
  const tally = { chunks: 0, total: 0, hit: 0 };

  it.each(cases)('数据集组 $n 切片 $c', ({ seed, c }) => {
    for (let k = c * CHUNK; k < (c + 1) * CHUNK; k++) {
      const lines = genLines(seed * 100 + k, 100, { treat: pt, control: pc });
      const r = assessMissingness(lines, {
        random: rnd(`mnar${seed}:${k}`),
        permutations: PERMS,
      });
      tally.total += 1;
      if (r.conclusion === 'non_negligible') tally.hit += 1;
    }
    tally.chunks += 1;
  });

  it('检出率 > 0.8', () => {
    expect(tally.chunks).toBe(cases.length);
    expect(tally.total).toBe(REPS * seeds.length);
    expect(tally.hit / tally.total).toBeGreaterThan(0.8);
  });
});
