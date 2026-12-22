/**
 * V1.5 块 g:标签有效性。手算夹具 + 属性(分半稳定性、A/A 阴性对照显著比例受控)+ 负例与边界。
 * 容差依据:A/A 且阴性聚类彼此独立时,每个阴性聚类的双侧置换检验显著概率 ≤ α = RSI_CALIB_NEG_CONTROL_MAX_SIG / 2,
 * 显著总数 ≤ Bin(T, α) 的 1 − 1e-6 上分位。置换次数在属性里取 99(速度)。
 * 变异锚点(表由主代理出):label_split_reuses_same_half、negative_control_uses_target_signature、label_threshold_inverted、negative_control_constant_tested。
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  RSI_CALIB_MIN_OBSERVED_SESSIONS,
  RSI_CALIB_SPLIT_SPEARMAN_MIN,
  RSI_CALIB_NEG_CONTROL_MAX_SIG,
  RSI_LESSON_JACCARD,
} from '../../../src/contracts/rsi.js';
import { seededRandom } from '../../../src/rsi/analysis/rng.js';
import { buildStrata } from '../../../src/rsi/analysis/strata.js';
import { AnalysisInputError } from '../../../src/rsi/analysis/types.js';
import {
  assessLabelValidity,
  averageRanks,
  jaccardSensitivity,
  retryPairConsistency,
  spearman,
} from '../../../src/rsi/calib/label-validity.js';
import { binomUpper, genLabelSessions, negIds, targetIds } from './g-fixture.js';

const PERMS = 99;
const rnd = (s: string) => seededRandom(`g-test:${s}`);
const RATES = [0.02, 0.05, 0.1, 0.2, 0.4, 0.8];

describe('spearman / averageRanks(手算)', () => {
  it('平均秩', () => {
    expect(averageRanks([10, 20, 20, 30])).toEqual([1, 2.5, 2.5, 4]);
  });
  it('单调一致 = 1,反序 = −1,带并列 = 0.8660254', () => {
    expect(spearman([1, 2, 3], [5, 6, 9])).toBeCloseTo(1, 12);
    expect(spearman([1, 2, 3], [3, 2, 1])).toBeCloseTo(-1, 12);
    expect(spearman([1, 1, 2], [1, 2, 3])).toBeCloseTo(1.5 / Math.sqrt(3), 12);
  });
  it('无定义:长度 < 3 或一侧全相同 → null;长度不等抛错', () => {
    expect(spearman([1, 2], [1, 2])).toBeNull();
    expect(spearman([1, 1, 1], [1, 2, 3])).toBeNull();
    expect(() => spearman([1, 2, 3], [1, 2])).toThrow(AnalysisInputError);
  });
  it('属性:两半完全相同 ⇒ 1(非常数时);恒在 [−1, 1];对称', () => {
    const out = fc.check(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 20 }), { minLength: 3, maxLength: 12 }),
        fc.array(fc.integer({ min: 0, max: 20 }), { minLength: 12, maxLength: 12 }),
        (a, b0) => {
          const b = b0.slice(0, a.length);
          if (new Set(a).size > 1) {
            expect(spearman(a, a)).not.toBeNull();
            expect(spearman(a, a) as number).toBeCloseTo(1, 9);
          } else expect(spearman(a, a)).toBeNull();
          const s = spearman(a, b);
          if (s !== null) {
            expect(s).toBeGreaterThanOrEqual(-1 - 1e-9);
            expect(s).toBeLessThanOrEqual(1 + 1e-9);
            expect(spearman(b, a)).not.toBeNull();
            expect(spearman(b, a) as number).toBeCloseTo(s, 9);
          }
        },
      ),
      { numRuns: 200, seed: 11 },
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
  });
});

describe('描述性输出(手算,不进结论)', () => {
  it('重试对一致性:只数两端类都已知的对', () => {
    expect(
      retryPairConsistency([
        { first: 'e1', second: 'e1' },
        { first: 'e1', second: 'e2' },
        { first: null, second: 'e1' },
      ]),
    ).toEqual({ both_known: 2, consistent: 1, share: 0.5 });
    expect(retryPairConsistency([]).share).toBeNull();
  });
  it('Jaccard 敏感性:阈值围绕契约常量,命中数随阈值单调不增', () => {
    const s = jaccardSensitivity(
      [['a', 'b'], ['a', 'b', 'c'], ['a', 'x', 'y', 'z'], ['q']],
      ['a', 'b'],
    );
    // 相似度:1、2/3、1/5、0
    expect(s.thresholds[2]).toBe(RSI_LESSON_JACCARD);
    expect(s.hits).toEqual([2, 2, 2, 2, 1]);
  });
});

describe('assessLabelValidity', () => {
  const tg = targetIds(RATES.length);
  it('隔离数据:目标聚类有强真效应、阴性聚类无效应 → usable(阴性不吃目标效应)', () => {
    const sessions = genLabelSessions(101, {
      n: 400,
      targetRates: RATES,
      targetTreatMult: 0.3,
      negatives: 20,
      negRate: 0.3,
      negTreatMult: 1,
    });
    const r = assessLabelValidity(
      { sessions, targetClusters: tg, negativeClusters: negIds(20) },
      { random: rnd('usable'), permutations: PERMS },
    );
    expect(r.negative_control.tested).toBeGreaterThanOrEqual(10);
    expect(r.negative_control.sig_share).not.toBeNull();
    expect(r.negative_control.sig_share as number).toBeLessThanOrEqual(
      RSI_CALIB_NEG_CONTROL_MAX_SIG,
    );
    expect(r.split.spearman).not.toBeNull();
    expect(r.split.spearman as number).toBeGreaterThanOrEqual(RSI_CALIB_SPLIT_SPEARMAN_MIN);
    expect(r.conclusion).toBe('usable');
    expect(r.seed).toBe('g-test:usable');
  });
  it('恒定命中的阴性聚类记 skipped,不能凑够可检验数而得出 usable', () => {
    // 与上一条「隔离数据」同一批会话、同一随机源(分半达标),只把阴性对照换成每个会话恰好命中一次的聚类
    const constant = Array.from({ length: 10 }, (_, k) => `C${k}`);
    const sessions = genLabelSessions(101, {
      n: 400,
      targetRates: RATES,
      targetTreatMult: 0.3,
      negatives: 20,
      negRate: 0.3,
      negTreatMult: 1,
    }).map((s) => ({
      ...s,
      counts: { ...s.counts, ...Object.fromEntries(constant.map((c) => [c, 1])) },
    }));
    const r = assessLabelValidity(
      { sessions, targetClusters: tg, negativeClusters: constant },
      { random: rnd('usable'), permutations: PERMS },
    );
    expect(r.negative_control.tested).toBe(0);
    expect(r.negative_control.skipped).toBe(constant.length);
    expect(r.negative_control.sig_share).toBeNull();
    expect(r.conclusion).toBe('inconclusive');
  });
  it('阴性聚类被污染(处理组率 ×0.2)→ 显著比例超限 → unusable', () => {
    const sessions = genLabelSessions(102, {
      n: 400,
      targetRates: RATES,
      targetTreatMult: 1,
      negatives: 20,
      negRate: 0.5,
      negTreatMult: 0.2,
    });
    const r = assessLabelValidity(
      { sessions, targetClusters: tg, negativeClusters: negIds(20) },
      { random: rnd('dirty'), permutations: PERMS },
    );
    expect(r.negative_control.sig_share).not.toBeNull();
    expect(r.negative_control.sig_share as number).toBeGreaterThan(RSI_CALIB_NEG_CONTROL_MAX_SIG);
    expect(r.conclusion).toBe('unusable');
  });
  it('目标聚类在两半间不稳定(各聚类同一事件率,秩只是噪声)→ unusable', () => {
    const sessions = genLabelSessions(103, {
      n: 400,
      targetRates: RATES.map(() => 0.3),
      targetTreatMult: 1,
      negatives: 20,
      negRate: 0.3,
      negTreatMult: 1,
    });
    const r = assessLabelValidity(
      { sessions, targetClusters: tg, negativeClusters: negIds(20) },
      { random: rnd('unstable'), permutations: PERMS },
    );
    expect(r.split.spearman).not.toBeNull();
    expect(r.split.spearman as number).toBeLessThan(RSI_CALIB_SPLIT_SPEARMAN_MIN);
    expect(r.conclusion).toBe('unusable');
  });
  it('样本不足 → inconclusive,不记 usable', () => {
    const sessions = genLabelSessions(104, {
      n: RSI_CALIB_MIN_OBSERVED_SESSIONS - 2,
      targetRates: RATES,
      targetTreatMult: 1,
      negatives: 20,
      negRate: 0.3,
      negTreatMult: 1,
    });
    const r = assessLabelValidity(
      { sessions, targetClusters: tg, negativeClusters: negIds(20) },
      { random: rnd('few'), permutations: PERMS },
    );
    expect(r.conclusion).toBe('inconclusive');
  });
  it('阴性聚类太少(分辨率粗于判据)→ inconclusive', () => {
    const sessions = genLabelSessions(105, {
      n: 400,
      targetRates: RATES,
      targetTreatMult: 1,
      negatives: 5,
      negRate: 0.3,
      negTreatMult: 1,
    });
    const r = assessLabelValidity(
      { sessions, targetClusters: tg, negativeClusters: negIds(5) },
      { random: rnd('fewneg'), permutations: PERMS },
    );
    expect(r.negative_control.tested).toBe(5);
    expect(r.conclusion).toBe('inconclusive');
  });
  it('目标聚类 < 3 → 分半无定义 → 结论只能是 inconclusive 或 unusable,绝不 usable', () => {
    const sessions = genLabelSessions(106, {
      n: 400,
      targetRates: [0.1, 0.4],
      targetTreatMult: 1,
      negatives: 20,
      negRate: 0.3,
      negTreatMult: 1,
    });
    const r = assessLabelValidity(
      { sessions, targetClusters: targetIds(2), negativeClusters: negIds(20) },
      { random: rnd('two'), permutations: PERMS },
    );
    expect(r.split.spearman).toBeNull();
    expect(r.conclusion).toBe('inconclusive');
  });
  it('置换次数使双侧 p 下限超过 α → 抛错,不静默得 0 显著', () => {
    const sessions = genLabelSessions(110, {
      n: 200,
      targetRates: RATES,
      targetTreatMult: 1,
      negatives: 12,
      negRate: 0.3,
      negTreatMult: 1,
    });
    expect(() =>
      assessLabelValidity(
        { sessions, targetClusters: tg, negativeClusters: negIds(12) },
        { random: rnd('lowperm'), permutations: 30 },
      ),
    ).toThrow(AnalysisInputError);
  });
  it('重复聚类 id → 抛错(不得靠重复抬高可检验数)', () => {
    expect(() =>
      assessLabelValidity({
        sessions: [],
        targetClusters: ['T0', 'T0', 'T1'],
        negativeClusters: [],
      }),
    ).toThrow(AnalysisInputError);
    expect(() =>
      assessLabelValidity({ sessions: [], targetClusters: ['T0'], negativeClusters: ['N0', 'N0'] }),
    ).toThrow(AnalysisInputError);
  });
  it('分层后没有任何可用层(只有一个臂)→ 阴性对照全部 skipped → inconclusive', () => {
    const sessions = genLabelSessions(108, {
      n: 400,
      targetRates: RATES,
      targetTreatMult: 1,
      negatives: 12,
      negRate: 0.3,
      negTreatMult: 1,
    }).map((s) => ({ ...s, arm: 'control' as const }));
    const r = assessLabelValidity(
      { sessions, targetClusters: tg, negativeClusters: negIds(12) },
      { random: rnd('sparse'), permutations: PERMS },
    );
    expect(r.negative_control.tested).toBe(0);
    expect(r.negative_control.skipped).toBe(12);
    expect(r.conclusion).toBe('inconclusive');
  });
  it('dropped_sessions 是一次分层丢掉的会话数,不随阴性聚类个数累加', () => {
    const base = genLabelSessions(111, {
      n: 400,
      targetRates: RATES,
      targetTreatMult: 1,
      negatives: 12,
      negRate: 0.3,
      negTreatMult: 1,
    });
    // 3 个只有处理组的会话自成一个 agent:它的层与「其它」层都不可用
    const lone = base.slice(0, 3).map((s) => ({ ...s, agent: 'lone', arm: 'treat' as const }));
    const sessions = [...base, ...lone];
    const r = assessLabelValidity(
      { sessions, targetClusters: tg, negativeClusters: negIds(12) },
      { random: rnd('drop'), permutations: PERMS },
    );
    const once = buildStrata(
      sessions.map((s) => ({ agent: s.agent, project: s.project, arm: s.arm, v: 0 })),
    ).dropped_sessions;
    expect(once).toBe(3);
    expect(r.negative_control.dropped_sessions).toBe(once);
    expect(r.negative_control.dropped_sessions).toBeLessThanOrEqual(r.sessions);
  });
  it('counts:缺键记 0;显式 null / undefined / 字符串 / 数组型 counts → 抛错', () => {
    const one = (counts: unknown) => ({
      sessions: [{ agent: 'claude', project: 'p', arm: 'treat' as const, counts: counts as never }],
      targetClusters: ['T0'],
      negativeClusters: ['N0'],
    });
    expect(() => assessLabelValidity(one({}))).not.toThrow();
    for (const bad of [{ T0: null }, { N0: undefined }, { T0: '1' }, [], null])
      expect(() => assessLabelValidity(one(bad))).toThrow(AnalysisInputError);
  });
  it('permutations 非正整数 → 抛错(没有任何阴性聚类、不跑置换时也一样)', () => {
    for (const permutations of [Number.NaN, -2, 0, 1.5])
      expect(() =>
        assessLabelValidity(
          { sessions: [], targetClusters: [], negativeClusters: [] },
          { permutations },
        ),
      ).toThrow(AnalysisInputError);
  });
  it('描述性输入透传、不影响结论', () => {
    const sessions = genLabelSessions(109, {
      n: 400,
      targetRates: RATES,
      targetTreatMult: 0.3,
      negatives: 20,
      negRate: 0.3,
      negTreatMult: 1,
    });
    const inp = { sessions, targetClusters: tg, negativeClusters: negIds(20) };
    const a = assessLabelValidity(inp, { random: rnd('d'), permutations: PERMS });
    const b = assessLabelValidity(inp, {
      random: rnd('d'),
      permutations: PERMS,
      retryPairs: [{ first: 'x', second: 'x' }],
      jaccard: { candidates: [['a']], signature: ['a'] },
    });
    expect(b.conclusion).toBe(a.conclusion);
    expect(b.retry_consistency?.share).toBe(1);
    expect(b.jaccard_sensitivity?.hits[0]).toBe(1);
  });
  it('阴性对照与目标签名重叠 → 抛错(fail-closed)', () => {
    expect(() =>
      assessLabelValidity({
        sessions: [],
        targetClusters: ['T0', 'T1', 'T2'],
        negativeClusters: ['T1'],
      }),
    ).toThrow(AnalysisInputError);
  });
  it('同种子同输入逐比特同结果', () => {
    const sessions = genLabelSessions(107, {
      n: 200,
      targetRates: RATES,
      targetTreatMult: 1,
      negatives: 12,
      negRate: 0.3,
      negTreatMult: 1,
    });
    const run = () =>
      JSON.stringify(
        assessLabelValidity(
          { sessions, targetClusters: tg, negativeClusters: negIds(12) },
          { random: rnd('rep'), permutations: PERMS },
        ),
      );
    expect(run()).toBe(run());
  });
});

// 按数据集切成小用例(单用例超时余量),累计后在最后一条里断言;数据集由 fc.sample 按固定种子抽取;随机流标签规则与总重复数不变
describe('属性:A/A 阴性对照', () => {
  const NEG = 20;
  const REPS = 8;
  const CHUNK = 2;
  const seeds = fc.sample(fc.integer({ min: 1, max: 1_000_000 }), { numRuns: 6, seed: 20261222 });
  const cases = seeds.flatMap((seed, n) =>
    Array.from({ length: REPS / CHUNK }, (_, c) => ({ seed, n, c })),
  );
  const tally = { chunks: 0, sig: 0, tested: 0 };

  it.each(cases)('数据集组 $n 切片 $c', ({ seed, c }) => {
    for (let k = c * CHUNK; k < (c + 1) * CHUNK; k++) {
      const sessions = genLabelSessions(seed * 100 + k, {
        n: 160,
        targetRates: RATES,
        targetTreatMult: 1,
        negatives: NEG,
        negRate: 0.3,
        negTreatMult: 1,
      });
      const r = assessLabelValidity(
        { sessions, targetClusters: targetIds(RATES.length), negativeClusters: negIds(NEG) },
        { random: rnd(`aa${seed}:${k}`), permutations: PERMS, splits: 1 },
      );
      tally.sig += r.negative_control.significant;
      tally.tested += r.negative_control.tested;
    }
    tally.chunks += 1;
  });

  it('显著总数不超过 Bin(T, α) 的 1−1e-6 上分位(显著比例 ≈ α)', () => {
    expect(tally.chunks).toBe(cases.length);
    expect(tally.tested).toBeGreaterThan(0.9 * NEG * REPS * seeds.length);
    expect(tally.sig).toBeLessThanOrEqual(
      binomUpper(tally.tested, RSI_CALIB_NEG_CONTROL_MAX_SIG / 2, 1e-6),
    );
  });
});
