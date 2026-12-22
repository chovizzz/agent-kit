/**
 * V1.5 块 e:全链模拟(canary → adopted 20% 留出 → stable → 静态监视回滚;R21-7.5、R21-7.12、R21-8.4)。合成数据、固定种子。
 * 规模写死(单文件 < 60s):置换 99 次;全链场景每组 6 个候选。为让链条走到静态阶段,场景里用接缝放宽非劣效界限与 C3 事件门槛(机制测试,不是判据结论)。
 * 变异锚点:chain_sim_monitor_disabled、chain_sim_rollback_denominator_wrong。
 */
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { seededRandom } from '../../../src/rsi/analysis/rng.js';
import {
  SIM_HOLDOUT_SHARE,
  evaluateHoldout,
  holdoutSessions,
  protectiveEvidence,
  runChain,
  stageStrata,
  staticOutcome,
  staticStrata,
  summarizeChain,
  type ChainOutcome,
} from '../../../src/rsi/calib/chain-sim.js';
import { generateSessions, type GenSpec } from '../../../src/rsi/calib/generate.js';
import { clopperPearsonUpper, nullSpec } from '../../../src/rsi/calib/null-sim.js';
import { DEFAULT_SIM_CONFIG, simDecide } from '../../../src/rsi/calib/sim-decide.js';
import type { MonitorCause, MonitorDecision } from '../../../src/rsi/calib/sim-monitor.js';
import { EFFECTIVE_SPEC, SIM_PERMS, effectiveSessions } from './sim-fixtures.js';

const LOOSE = {
  permutations: SIM_PERMS,
  lookEvery: 20,
  minControlEventsC3: 0,
  bounds: { c1_rr: 100, c2_gmr: 100, c3_rr: 100, c6_pp: 100 },
};

/** 只有主判据有效应(让注入阶段能生效),其余无效果 */
const PRIMARY_ONLY: GenSpec = {
  ...nullSpec(EFFECTIVE_SPEC),
  primary: { ...EFFECTIVE_SPEC.primary },
};

/** 留出阶段的数据:注入组 120、留出组 30 */
function holdoutData(spec: GenSpec, seed: string) {
  return generateSessions(
    { ...spec, strata: [{ agent: 'claude', project: 'p1', n_treat: 120, n_control: 30 }] },
    seededRandom(seed),
    'gen',
  );
}

describe('汇总口径', () => {
  it('回滚比例的分母是全部生效候选(含留出阶段回滚与到期),不只是进了 stable 的', () => {
    const s = summarizeChain([
      'adopted_expired',
      'adopted_rolled_back',
      'adopted_pending',
      'stable_rolled_back',
      'stable_chart_rolled_back',
      'stable_survived',
      'canary_no_adopt',
      'canary_harm',
    ]);
    expect([s.reps, s.adopted, s.stable, s.rolled_back, s.canary_harm]).toEqual([8, 6, 3, 1, 1]);
    expect(s.chart_rolled_back).toBe(1);
    expect(s.rollback_share).toBeCloseTo(1 / 6, 12);
    expect(s.cp_upper).toBe(clopperPearsonUpper(6, 8));
  });

  it('没有生效候选时回滚比例为 null', () => {
    expect(summarizeChain(['canary_no_adopt', 'canary_harm']).rollback_share).toBeNull();
  });

  it('性质:rolled_back ≤ stable ≤ adopted ≤ reps,比例在 [0, 1]', () => {
    const outcome = fc.constantFrom<ChainOutcome>(
      'canary_no_adopt',
      'canary_harm',
      'adopted_rolled_back',
      'adopted_expired',
      'adopted_pending',
      'stable_rolled_back',
      'stable_chart_rolled_back',
      'stable_survived',
    );
    const out = fc.check(
      fc.property(fc.array(outcome, { minLength: 1, maxLength: 40 }), (xs) => {
        const s = summarizeChain(xs);
        const adopted = xs.filter((x) => !x.startsWith('canary_')).length;
        const rolled = xs.filter((x) => x === 'stable_rolled_back').length;
        expect([s.adopted, s.rolled_back]).toEqual([adopted, rolled]);
        expect(s.rollback_share).toBe(adopted === 0 ? null : rolled / adopted);
        expect(s.rolled_back).toBeLessThanOrEqual(s.stable);
        expect(s.stable).toBeLessThanOrEqual(s.adopted);
        expect(s.adopted).toBeLessThanOrEqual(s.reps);
      }),
      { seed: 20261222, numRuns: 100 },
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
  });
});

describe('静态监视结果归类(R21-7.12:只有监视期内的回滚进分子)', () => {
  const decision = (...causes: Array<MonitorCause | null>): MonitorDecision => ({
    seed: 's',
    agents: causes.map((cause, i) => ({
      agent: i === 0 ? ('claude' as const) : ('pi' as const),
      rolled_back: cause !== null,
      cause,
      harm_looks: 1,
      chart_armed: true,
    })),
    rolled_back: causes.some((c) => c !== null),
  });
  const harm: MonitorCause = {
    kind: 'harm',
    metric: 'c1',
    look_k: 1,
    post_sessions: 100,
    lower: 1.2,
    boundary: 0.01,
  };
  const chart: MonitorCause = {
    kind: 'chart',
    metric: 'c1',
    post_index: 150,
    window_sum: 60,
    threshold: 50,
  };

  it('监视期内检出伤害 → 进分子;监视期正常、之后控制图越限 → 单列;都没有 → 存活', () => {
    expect(staticOutcome(decision(harm, null))).toBe('stable_rolled_back');
    expect(staticOutcome(decision(chart, harm))).toBe('stable_rolled_back');
    expect(staticOutcome(decision(null, chart))).toBe('stable_chart_rolled_back');
    expect(staticOutcome(decision(null, null))).toBe('stable_survived');
  });
});

describe('阶段层规格', () => {
  it('性质:两组合计恰为目标,每层与精确份额差 < 1(稀疏层下不膨胀)', () => {
    const out = fc.check(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 50 }), { minLength: 1, maxLength: 150 }),
        fc.integer({ min: 0, max: 300 }),
        fc.integer({ min: 0, max: 80 }),
        (weights, treat, control) => {
          const spec: GenSpec = {
            ...EFFECTIVE_SPEC,
            strata: weights.map((w, i) => ({
              agent: 'claude' as const,
              project: `q${i}`,
              n_treat: w,
              n_control: 0,
            })),
          };
          const total = weights.reduce((a, w) => a + w, 0);
          const got = stageStrata(spec, treat, control);
          expect(got.reduce((a, s) => a + s.n_treat, 0)).toBe(treat);
          expect(got.reduce((a, s) => a + s.n_control, 0)).toBe(control);
          got.forEach((s, i) => {
            const w = weights[i] as number;
            expect(Math.abs(s.n_treat - (treat * w) / total)).toBeLessThan(1);
            expect(Math.abs(s.n_control - (control * w) / total)).toBeLessThan(1);
          });
        },
      ),
      { seed: 20261222, numRuns: 60 },
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
  });

  it('静态阶段:每个 agent 各拿足额转后会话,全部是注入组', () => {
    const got = staticStrata(EFFECTIVE_SPEC, 240);
    for (const agent of ['claude', 'pi'])
      expect(
        got.filter((s) => s.agent === agent).reduce((a, s) => a + s.n_treat, 0),
        agent,
      ).toBe(240);
    expect(got.every((s) => s.n_control === 0)).toBe(true);
  });
});

describe('留出阶段(R21-7.5)', () => {
  it('留出比例 0.2', () => {
    expect(SIM_HOLDOUT_SHARE).toBe(0.2);
    expect([120, 40, 25].map(holdoutSessions)).toEqual([30, 10, 6]);
  });

  it('保护指标证据与 simDecide 的查看证据逐位相等(同一随机源、同一前缀)', () => {
    const sessions = effectiveSessions();
    const config = { permutations: SIM_PERMS };
    const d = simDecide({ sessions, random: seededRandom('chain:eq'), c4Bytes: 500, config });
    const look = d.look_trace.at(-1);
    expect(look?.evidence.c1).toBeDefined();
    const mine = protectiveEvidence(sessions.slice(0, look?.n), seededRandom('chain:eq'), {
      ...DEFAULT_SIM_CONFIG,
      ...config,
    });
    for (const k of ['c1', 'c2', 'c3', 'c6', 'control_c3_events'] as const)
      expect(mine[k], k).toEqual(look?.evidence[k]);
  });

  it('真实界限下无效果数据凑不齐非劣效 → 到上限作废', () => {
    const r = evaluateHoldout({
      sessions: holdoutData(nullSpec(EFFECTIVE_SPEC), 'chain:null'),
      random: seededRandom('chain:null'),
      c4Bytes: 500,
      config: { permutations: SIM_PERMS },
    });
    expect(r.outcome).toBe('expired');
    expect(r.failed.length).toBeGreaterThan(0);
  });

  it('到期时的会话数停在上限处,不把之后的会话算进去', () => {
    const sessions = holdoutData(nullSpec(EFFECTIVE_SPEC), 'chain:cap');
    const r = evaluateHoldout({
      sessions,
      random: seededRandom('chain:cap'),
      c4Bytes: 500,
      config: { permutations: SIM_PERMS, maxPerArm: 40, minSessionsPerArm: 121 },
    });
    expect(r.outcome).toBe('expired');
    const prefix = sessions.slice(0, r.sessions_used);
    expect(prefix.filter((s) => s.arm === 'treat').length).toBe(40);
    expect(r.sessions_used).toBeLessThan(sessions.length);
  });

  it('非法样本门槛在覆盖前就被拒绝', () => {
    for (const minSessionsPerArm of [Number.NaN, -1, 0, 1.5])
      expect(() =>
        evaluateHoldout({
          sessions: holdoutData(nullSpec(EFFECTIVE_SPEC), 'chain:cfg'),
          random: seededRandom('chain:cfg'),
          c4Bytes: 500,
          config: { permutations: SIM_PERMS, minSessionsPerArm },
        }),
      ).toThrow(RangeError);
  });

  it('放宽界限 → stable,且只在留出组达到门槛之后', () => {
    const sessions = holdoutData(nullSpec(EFFECTIVE_SPEC), 'chain:loose');
    const r = evaluateHoldout({
      sessions,
      random: seededRandom('chain:loose'),
      c4Bytes: 500,
      config: LOOSE,
    });
    expect(r.outcome).toBe('stable');
    const holdout = sessions.slice(0, r.sessions_used).filter((s) => s.arm === 'control').length;
    expect(holdout).toBeGreaterThanOrEqual(DEFAULT_SIM_CONFIG.minSessionsPerArm);
  });

  it('注入组 C1 是留出组 5 倍 → 回滚(变差序贯;两组各 120,信息时间走满,不做非劣效查看)', () => {
    const data = generateSessions(
      {
        ...nullSpec(EFFECTIVE_SPEC, 5),
        strata: [{ agent: 'claude', project: 'p1', n_treat: 120, n_control: 120 }],
      },
      seededRandom('chain:harm'),
      'gen',
    );
    const r = evaluateHoldout({
      sessions: data,
      random: seededRandom('chain:harm'),
      c4Bytes: 500,
      config: { ...LOOSE, minSessionsPerArm: 121 },
    });
    expect(r.outcome).toBe('rolled_back');
    expect(r.sessions_used).toBeGreaterThan(0);
  });
});

describe('全链:隐性损害越大,stable 监视期回滚比例不降', () => {
  const run = (delta: number) =>
    runChain({
      spec: PRIMARY_ONLY,
      staticSpec: nullSpec(EFFECTIVE_SPEC, delta),
      seed: 'chain:monotone',
      reps: 6,
      c4Bytes: 500,
      config: LOOSE,
      monitorConfig: { permutations: SIM_PERMS },
    });

  it('δ = 1 / 2 / 5:注入与留出阶段逐位相同,回滚比例单调不减,大损害几乎全部回滚', () => {
    const [a, b, c] = [run(1), run(2), run(5)];
    expect(a.stable).toBeGreaterThan(0);
    for (const s of [b, c]) expect([s.adopted, s.stable]).toEqual([a.adopted, a.stable]);
    expect(b.rolled_back).toBeGreaterThanOrEqual(a.rolled_back);
    expect(c.rolled_back).toBeGreaterThanOrEqual(b.rolled_back);
    expect(c.rolled_back, `stable=${c.stable}`).toBe(c.stable);
    // 反向约束:无损害时须有存活者(监视器不是恒回滚)
    expect(a.rolled_back, `stable=${a.stable}`).toBeLessThan(c.rolled_back);
    expect(c.rollback_share).toBeGreaterThanOrEqual(0.5);
  });

  it('真实判据下严格无效果:没有生效候选,回滚比例为 null;同种子两次相同', () => {
    const input = {
      spec: nullSpec(EFFECTIVE_SPEC),
      seed: 'chain:strict',
      reps: 4,
      c4Bytes: 500,
      config: { permutations: SIM_PERMS, lookEvery: 40 },
    };
    const r = runChain(input);
    expect([r.adopted, r.rollback_share]).toEqual([0, null]);
    expect(runChain(input)).toEqual(r);
  });

  it('非法 reps / firstRep(含两者之和越安全整数)抛 RangeError', () => {
    const base = { spec: PRIMARY_ONLY, seed: 's', c4Bytes: 500 };
    expect(() => runChain({ ...base, reps: 0 })).toThrow(RangeError);
    expect(() => runChain({ ...base, reps: 1, firstRep: -1 })).toThrow(RangeError);
    expect(() => runChain({ ...base, reps: 3, firstRep: Number.MAX_SAFE_INTEGER })).toThrow(
      RangeError,
    );
  });
});
