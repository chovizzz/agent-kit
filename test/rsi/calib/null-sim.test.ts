/**
 * V1.5 块 e:无效果模拟的构造与口径(R21-7.12、R21-25.6 / 25.7)。合成数据、固定种子。
 * 置换 99 次(接缝,只为省时;判据常量全取契约值)。误生效率在 null-sim-rate.test.ts,检出率在 null-sim-power.test.ts,否决路径在 null-sim-veto.test.ts。
 * 变异锚点:null_sim_always_reject、null_sim_labels_effect_as_null。
 */
import * as fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import { RSI_CALIB_HIDDEN_HARM_GRID } from '../../../src/contracts/rsi.js';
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
} from '../../../src/rsi/calib/null-sim.js';
import { simDecide } from '../../../src/rsi/calib/sim-decide.js';
import { EFFECTIVE_SPEC, SIM_PERMS, effectiveSessions } from './sim-fixtures.js';
import { indices, memo } from './sim-shards.js';

const CFG80 = { permutations: SIM_PERMS, lookEvery: 80 };
/** 人数减半的强效应规格:用于「两条调用路径相等」类断言(与样本量无关),省时 */
const HALF_SPEC: GenSpec = {
  ...EFFECTIVE_SPEC,
  strata: EFFECTIVE_SPEC.strata.map((s) => ({
    ...s,
    n_treat: s.n_treat / 2,
    n_control: s.n_control / 2,
  })),
};
const FC = { seed: 20261222, numRuns: 50 } as const;
/**
 * 固定种子:按 `null-sim:detect:N`(N = 0, 1, 2, …)顺序取第一个在 HALF_SPEC、CFG80、4 个候选内至少一次生效的
 * (N = 0..2 无生效者,N = 3 的第 1 个候选生效)。区间随机流的派生方式一变就要按同一挑法重挑。
 */
const DETECT_SEED = 'null-sim:detect:3';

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

describe('分片与整跑', () => {
  const run = (reps: number, firstRep: number) =>
    estimateAdoptRate({
      source: generatedSource(HALF_SPEC),
      // 与下面 detectionRate 同一组种子与规格(那里断言有生效者,所以这里比的不是两个空列表)
      seed: DETECT_SEED,
      reps,
      firstRep,
      c4Bytes: 500,
      config: CFG80,
    });
  let whole: ReturnType<typeof run>;
  beforeAll(() => {
    whole = run(4, 0);
  });

  it('分片拼起来与一次跑完逐位一致', () => {
    expect(whole.adopted).toBeGreaterThan(0);
    expect([...run(2, 0).adopted_reps, ...run(2, 2).adopted_reps]).toEqual(whole.adopted_reps);
  });

  it('同种子两次结果相同', () => {
    expect(run(4, 0)).toEqual(whole);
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
  const input = { spec: HALF_SPEC, seed: DETECT_SEED, reps: 4, c4Bytes: 500 };
  const direct = memo((i) => {
    const random = seededRandom(`${input.seed}:rep:${i}`);
    return simDecide({
      sessions: generateSessions(input.spec, random),
      random,
      c4Bytes: input.c4Bytes,
      config: CFG80,
    }).outcome;
  });

  it.each(indices(4))('直接调 simDecide:种子 <seed>:rep:%i', (i) => {
    expect(direct(i)).toBeDefined();
  });

  it('第 i 次 = 种子 <seed>:rep:<i> 下生成后直接调 simDecide', () => {
    const outcomes = indices(4).map(direct);
    const adopted = outcomes.filter((o) => o === 'adopt').length;
    const harmed = outcomes.filter((o) => o === 'harm').length;
    expect(adopted).toBeGreaterThan(0);
    expect(detectionRate({ ...input, config: CFG80 })).toEqual({
      reps: 4,
      adopted,
      harmed,
      rate: adopted / 4,
    });
  });

  it.each(indices(4))('retryMeasured = 0:C2 全部未测 → 不生效(第 %i 组)', (i) => {
    const r = detectionRate({
      spec: EFFECTIVE_SPEC,
      seed: `null-sim:detect-unmeasured:${i}`,
      reps: 1,
      c4Bytes: 500,
      config: CFG80,
      retryMeasured: 0,
    });
    expect(r.adopted).toBe(0);
  });

  it('retryMeasured 域外值抛 RangeError', () => {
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

  /**
   * 主判据效应很强,让第二段的查看通过。不能强到区间下界掉出网格(下限 e^-3 ≈ 0.05):那一端记 `null`,宽度门槛按不满足处理。
   */
  const STRONG: GenSpec = {
    ...EFFECTIVE_SPEC,
    primary: { ...EFFECTIVE_SPEC.primary, rate_ratio: 0.2 },
  };

  describe('不分段', () => {
    const sessions = effectiveSessions();
    const input = () => ({
      sessions,
      random: seededRandom('seg:t'),
      c4Bytes: 500,
      config: loose,
    });
    let whole: ReturnType<typeof evaluateCandidate>;
    beforeAll(() => {
      whole = evaluateCandidate(input());
    });

    it('与直接调 simDecide 逐位相同', () => {
      expect(whole.decision).toEqual(simDecide(input()));
      expect(whole.segment).toBe(0);
    });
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
