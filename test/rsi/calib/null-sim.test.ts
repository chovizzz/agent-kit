/**
 * V1.5 块 e:无效果模拟(R21-7.12、R21-25.6 / 25.7)。合成数据、固定种子。
 * 规模写死(单文件 < 60s):置换 99 次、查看节奏每 40 个会话(接缝,只为省时;判据常量全取契约值)。
 * 二项上界口径:单侧 95% Clopper–Pearson。100 个候选里误生效 k ≤ 1 时上界 ≤ 0.047,k = 2 时 0.062,所以「上界 ≤ 5%」等价于 k ≤ 1;
 * 检出率下界 = 1 − upper(reps − adopted, reps),20 个候选里 ≥ 15 个生效时下界 ≥ 0.54。
 * 变异锚点:null_sim_always_reject、null_sim_labels_effect_as_null。
 */
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  RSI_CALIB_FALSE_ADOPT_MAX,
  RSI_CALIB_HIDDEN_HARM_GRID,
} from '../../../src/contracts/rsi.js';
import { seededRandom } from '../../../src/rsi/analysis/rng.js';
import { generateSessions, type GenSpec } from '../../../src/rsi/calib/generate.js';
import {
  NULL_SCENARIOS,
  batchCounts,
  calibSeed,
  clopperPearsonUpper,
  detectionRate,
  estimateAdoptRate,
  evaluateCandidate,
  generatedSource,
  nullSpec,
  resampledSource,
  type SimSessionSource,
} from '../../../src/rsi/calib/null-sim.js';
import { simDecide } from '../../../src/rsi/calib/sim-decide.js';
import { EFFECTIVE_SPEC, SIM_PERMS, effectiveSessions } from './sim-fixtures.js';

const CFG = { permutations: SIM_PERMS, lookEvery: 40 };
const FC = { seed: 20261222, numRuns: 50 } as const;

function check<T>(prop: fc.IProperty<T>, params: fc.Parameters<T> = FC as fc.Parameters<T>): void {
  const out = fc.check(prop, params);
  expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
}

/** P(X ≤ k),独立于实现:项在对数域逐项递推(避免 (1−p)^n 下溢) */
function binomCdf(n: number, k: number, p: number): number {
  let logTerm = n * Math.log1p(-p);
  let sum = Math.exp(logTerm);
  for (let i = 1; i <= k; i++) {
    logTerm += Math.log((n - i + 1) / i) + Math.log(p) - Math.log1p(-p);
    sum += Math.exp(logTerm);
  }
  return sum;
}

describe('Clopper–Pearson 单侧上界', () => {
  it('k = 0 有闭式 1 − α^(1/n);k = n 为 1', () => {
    for (const n of [1, 20, 59, 100, 4000])
      expect(clopperPearsonUpper(0, n, 0.95)).toBeCloseTo(1 - Math.pow(0.05, 1 / n), 10);
    expect(clopperPearsonUpper(7, 7)).toBe(1);
    for (const n of [2, 20, 300])
      expect(clopperPearsonUpper(n - 1, n, 0.95)).toBeCloseTo(Math.pow(0.95, 1 / n), 10);
  });

  it('性质:上界处 P(X ≤ k) = 1 − 置信度;上界 > k/n;随 k 单调增', () => {
    check(
      fc.property(fc.integer({ min: 2, max: 300 }), fc.nat(), (n, raw) => {
        const k = raw % n;
        const u = clopperPearsonUpper(k, n, 0.95);
        expect(binomCdf(n, k, u)).toBeCloseTo(0.05, 8);
        expect(u).toBeGreaterThan(k / n);
        expect(clopperPearsonUpper(k + 1, n, 0.95)).toBeGreaterThan(u);
      }),
    );
  });

  it('缺省置信度是 0.95', () => {
    expect(clopperPearsonUpper(0, 100)).toBeCloseTo(1 - Math.pow(0.05, 1 / 100), 10);
  });

  it('非法输入抛 RangeError', () => {
    for (const [k, n, c] of [
      [-1, 10, 0.95],
      [11, 10, 0.95],
      [0, 0, 0.95],
      [0, 10, 1],
    ] as const)
      expect(() => clopperPearsonUpper(k, n, c)).toThrow(RangeError);
  });
});

describe('场景构造', () => {
  it('场景 = 严格无效果 + 隐性损害网格逐格', () => {
    expect(NULL_SCENARIOS.map((s) => s.rr)).toEqual([1, ...RSI_CALIB_HIDDEN_HARM_GRID]);
    expect(NULL_SCENARIOS[0]?.name).toBe('strict_null');
  });

  it('性质:任意带效应的规格经 nullSpec 后只剩 C1 / C3 的隐性损害,其余效应清零,发生率与层不动', () => {
    const rr = fc.double({ min: 0, max: 3, noNaN: true });
    check(
      fc.property(rr, rr, rr, (effect, other, harm) => {
        const rate = (n: number, rate_ratio: number) => ({
          control_rate: n,
          rate_ratio,
          dispersion: n / 10,
        });
        const base: GenSpec = {
          strata: EFFECTIVE_SPEC.strata,
          primary: rate(1, effect),
          c1: rate(2, other),
          c3: rate(3, effect),
          retry_chain: rate(4, other),
          tool_calls: rate(5, effect),
          c6: { control_complete: 0.9, treat_complete: 0.5 },
        };
        const s = nullSpec(base, harm);
        expect(s.strata).toEqual(base.strata);
        for (const key of ['primary', 'c1', 'c3', 'retry_chain', 'tool_calls'] as const)
          expect(s[key], key).toEqual({
            ...base[key],
            rate_ratio: key === 'c1' || key === 'c3' ? harm : 1,
          });
        expect(s.c6).toEqual({ control_complete: 0.9, treat_complete: 0.9 });
      }),
    );
  });

  it('种子:随场景名与分片变化,可复现', () => {
    expect(calibSeed('strict_null:1', 0)).toBe(calibSeed('strict_null:1', 0));
    const all = new Set([
      calibSeed('strict_null:1', 0),
      calibSeed('strict_null:1', 1),
      calibSeed('hidden_harm:1.1', 0),
    ]);
    expect(all.size).toBe(3);
    expect(() => calibSeed('x', -1)).toThrow(RangeError);
  });
});

describe('误生效率与检出率(同一函数)', () => {
  it('严格无效果(基底带强效应,经 nullSpec 抹掉):100 个候选的单侧 95% 上界 ≤ 5%', () => {
    const r = estimateAdoptRate({
      source: generatedSource(nullSpec(EFFECTIVE_SPEC)),
      seed: calibSeed('strict_null:1', 0),
      reps: 100,
      c4Bytes: 500,
      config: CFG,
    });
    expect(r.reps).toBe(100);
    expect([r.rate, r.cp_upper]).toEqual([r.adopted / 100, clopperPearsonUpper(r.adopted, 100)]);
    expect(r.cp_upper, `adopted=${r.adopted}`).toBeLessThanOrEqual(RSI_CALIB_FALSE_ADOPT_MAX);
  });

  it('真效应有功效:20 个候选的检出率单侧下界 ≥ 50%(模拟器不是恒不生效)', () => {
    const r = estimateAdoptRate({
      source: generatedSource(EFFECTIVE_SPEC),
      seed: 'null-sim:power',
      reps: 20,
      c4Bytes: 500,
      config: CFG,
    });
    const lower = 1 - clopperPearsonUpper(r.reps - r.adopted, r.reps);
    expect(lower, `adopted=${r.adopted}`).toBeGreaterThanOrEqual(0.5);
    expect(r.adopted_reps.length).toBe(r.adopted);
    expect([r.rate, r.cp_upper]).toEqual([r.adopted / 20, clopperPearsonUpper(r.adopted, 20)]);
  });

  it('对照组与处理组是同一份数据 → 不生效', () => {
    const mirrored: SimSessionSource = (random) =>
      generateSessions(nullSpec(EFFECTIVE_SPEC), random, 'gen')
        .filter((s) => s.arm === 'control')
        .flatMap((s) => [s, { ...s, arm: 'treat' as const }]);
    const r = estimateAdoptRate({
      source: mirrored,
      seed: 'null-sim:mirrored',
      reps: 10,
      c4Bytes: 500,
      config: CFG,
    });
    expect(r.adopted).toBe(0);
  });

  it('变差检验确实在否决:C1 / C3 隐性损害 3 倍时多数候选按 harm 结束', () => {
    const r = estimateAdoptRate({
      source: generatedSource(nullSpec(EFFECTIVE_SPEC, 3)),
      seed: 'null-sim:harm',
      reps: 10,
      c4Bytes: 500,
      config: CFG,
    });
    expect(r.harmed).toBeGreaterThanOrEqual(8);
    expect(r.adopted).toBe(0);
  });

  it('C4 越限:全部 harm,不生效', () => {
    const r = estimateAdoptRate({
      source: generatedSource(EFFECTIVE_SPEC),
      seed: 'null-sim:c4',
      reps: 3,
      c4Bytes: 1_000_000,
      config: CFG,
    });
    expect([r.adopted, r.harmed]).toEqual([0, 3]);
  });

  it('分片拼起来与一次跑完逐位一致;同种子两次结果相同', () => {
    const run = (reps: number, firstRep: number) =>
      estimateAdoptRate({
        source: generatedSource(EFFECTIVE_SPEC),
        seed: 'null-sim:shard',
        reps,
        firstRep,
        c4Bytes: 500,
        config: CFG,
      });
    const whole = run(4, 0);
    const a = run(2, 0);
    const b = run(2, 2);
    expect([...a.adopted_reps, ...b.adopted_reps]).toEqual(whole.adopted_reps);
    expect(run(4, 0)).toEqual(whole);
  });

  it('缺失模型接口:主判据全缺 → 不生效', () => {
    const r = estimateAdoptRate({
      source: generatedSource(EFFECTIVE_SPEC),
      seed: 'null-sim:missing',
      reps: 3,
      c4Bytes: 500,
      config: CFG,
      missingness: (sessions) => sessions.map((s) => ({ ...s, primary: null })),
    });
    expect(r.adopted).toBe(0);
  });

  it('稀疏层(每个项目每组 1 个会话,并入「其它」层)无效果时不生效;重抽样来源可用', () => {
    const sparse: GenSpec = {
      ...nullSpec(EFFECTIVE_SPEC),
      strata: Array.from({ length: 120 }, (_, i) => ({
        agent: 'claude' as const,
        project: `q${i}`,
        n_treat: 1,
        n_control: 1,
      })),
    };
    const base = generateSessions(sparse, seededRandom('null-sim:sparse-base'), 'gen');
    for (const source of [generatedSource(sparse), resampledSource(base)]) {
      const r = estimateAdoptRate({
        source,
        seed: 'null-sim:sparse',
        reps: 4,
        c4Bytes: 500,
        config: CFG,
      });
      expect(r.adopted).toBe(0);
    }
  });

  it('非法 reps / firstRep(含两者之和越安全整数)抛 RangeError', () => {
    const base = { source: generatedSource(EFFECTIVE_SPEC), seed: 's', c4Bytes: 500 };
    expect(() => estimateAdoptRate({ ...base, reps: 0 })).toThrow(RangeError);
    expect(() => estimateAdoptRate({ ...base, reps: 1, firstRep: -1 })).toThrow(RangeError);
    expect(() =>
      estimateAdoptRate({ ...base, reps: 3, firstRep: Number.MAX_SAFE_INTEGER }),
    ).toThrow(RangeError);
  });
});

describe('detectionRate(与功效模拟同签名同语义)', () => {
  const input = { spec: EFFECTIVE_SPEC, seed: 'null-sim:detect', reps: 4, c4Bytes: 500 };

  it('第 i 次 = 种子 <seed>:rep:<i> 下生成后直接调 simDecide', () => {
    const outcomes = [0, 1, 2, 3].map((i) => {
      const random = seededRandom(`${input.seed}:rep:${i}`);
      return simDecide({
        sessions: generateSessions(input.spec, random),
        random,
        c4Bytes: input.c4Bytes,
        config: CFG,
      }).outcome;
    });
    const adopted = outcomes.filter((o) => o === 'adopt').length;
    const harmed = outcomes.filter((o) => o === 'harm').length;
    expect(adopted).toBeGreaterThan(0);
    expect(detectionRate({ ...input, config: CFG })).toEqual({
      reps: 4,
      adopted,
      harmed,
      rate: adopted / 4,
    });
  });

  it('retryMeasured = 0:C2 全部未测 → 不生效;域外值抛 RangeError', () => {
    expect(detectionRate({ ...input, config: CFG, retryMeasured: 0 }).adopted).toBe(0);
    for (const retryMeasured of [-0.1, 1.1, Number.NaN])
      expect(() => detectionRate({ ...input, retryMeasured })).toThrow(RangeError);
  });
});

describe('每批至多 N 个误生效', () => {
  const result = { reps: 25, first_rep: 100, adopted_reps: [100, 101, 102, 113, 124] };

  it('按候选序号分组,不足一批的尾部不计', () => {
    expect(batchCounts(result, { size: 10, max: 2 })).toEqual({
      batches: 2,
      over: 1,
      max_in_batch: 3,
    });
    expect(batchCounts(result, { size: 10, max: 3 })?.over).toBe(0);
  });

  it('非法批次参数抛 RangeError(不能静默报「没有超限批次」)', () => {
    for (const batch of [
      { size: 0, max: 2 },
      { size: 10, max: Number.NaN },
      { size: 10, max: -1 },
    ])
      expect(() => batchCounts(result, batch)).toThrow(RangeError);
  });

  it('局部序号 / 越界 / 重复 / 非整数的序号抛 RangeError(不静默漏计)', () => {
    for (const adopted_reps of [[0, 1], [125], [101, 101], [100.5]])
      expect(() => batchCounts({ reps: 25, first_rep: 100, adopted_reps })).toThrow(RangeError);
  });

  it('批次数很多时也能求最大值', () => {
    expect(
      batchCounts({ reps: 500_000, first_rep: 0, adopted_reps: [7] }, { size: 1, max: 0 }),
    ).toEqual({ batches: 500_000, over: 1, max_in_batch: 1 });
  });

  it('没有完整批次 → null(不是通过)', () => {
    expect(batchCounts(result)).toBeNull();
  });
});

describe('background_fp 换段(R21-7.7)', () => {
  const loose = {
    permutations: SIM_PERMS,
    minSessionsPerArm: 40,
    minControlEventsC3: 0,
    bounds: { c1_rr: 100, c2_gmr: 100, c3_rr: 100, c6_pp: 100 },
  };

  /** 主判据效应极强:第二段里唯一的首次查看必过 */
  const STRONG: GenSpec = {
    ...EFFECTIVE_SPEC,
    primary: { ...EFFECTIVE_SPEC.primary, rate_ratio: 0.1 },
  };

  it('不分段时与直接调 simDecide 逐位相同', () => {
    const sessions = effectiveSessions();
    const a = evaluateCandidate({
      sessions,
      random: seededRandom('seg:t'),
      c4Bytes: 500,
      config: loose,
    });
    const b = simDecide({
      sessions,
      random: seededRandom('seg:t'),
      c4Bytes: 500,
      config: loose,
    });
    expect(a.decision).toEqual(b);
    expect(a.segment).toBe(0);
  });

  it('首段太短未定 → 新段从 t = 0 重新计,生效发生在第二段,会话数按全程累计', () => {
    const r = evaluateCandidate({
      sessions: generateSessions(STRONG, seededRandom('seg:strong'), 'gen'),
      random: seededRandom('seg:t'),
      c4Bytes: 500,
      config: loose,
      segmentLengths: [30],
    });
    expect([r.outcome, r.segment]).toEqual(['adopt', 1]);
    const n = r.decision.look_trace.at(-1)?.n;
    expect(n).toBeDefined();
    expect(r.sessions_used).toBe(30 + (n as number));
    expect(r.decision.harm_trace[0]?.n).toBe(10);
  });

  it('首段的判定不受后面有没有别的段影响(逐位相同)', () => {
    const sessions = generateSessions(nullSpec(EFFECTIVE_SPEC), seededRandom('seg:pre'), 'gen');
    const run = (part: typeof sessions, segmentLengths?: number[]) =>
      evaluateCandidate({
        sessions: part,
        random: seededRandom('seg:pre'),
        c4Bytes: 500,
        config: { permutations: SIM_PERMS, maxPerArm: 25 },
        ...(segmentLengths === undefined ? {} : { segmentLengths }),
      }).decision;
    expect(run(sessions, [80])).toEqual(run(sessions.slice(0, 80)));
  });

  it('某段到上限仍未生效 → 候选结束,不进下一段', () => {
    const sessions = generateSessions(nullSpec(EFFECTIVE_SPEC), seededRandom('seg:cap'), 'gen');
    const r = evaluateCandidate({
      sessions,
      random: seededRandom('seg:cap'),
      c4Bytes: 500,
      config: { permutations: SIM_PERMS, maxPerArm: 25 },
      segmentLengths: [80, 80],
    });
    expect(r.decision.cap_reached).toBe(true);
    expect([r.outcome, r.segment]).toEqual(['no_adopt', 0]);
  });

  it('段长非法抛 RangeError', () => {
    expect(() =>
      evaluateCandidate({
        sessions: effectiveSessions(),
        random: seededRandom('seg:bad'),
        c4Bytes: 500,
        segmentLengths: [0],
      }),
    ).toThrow(RangeError);
  });
});
