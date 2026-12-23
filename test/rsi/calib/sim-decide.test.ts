/**
 * V1.5 块 d:`simDecide` 的判定规则(R21-7.3 / 7.4 / 7.6 / 7.13、§21.7a)。合成数据、固定种子;置换次数取小值(各规则对任意置换次数成立)。
 * 判据谓词(纯函数)与整套 `simDecide` 各测一遍:谓词测边界(夹具),整套测「恒不生效」「缺输入证据不足」「C5 被忽略」与可复现。
 * 变异锚点:sim_threshold_events_off、sim_better_bound_loosened、sim_noninferiority_skipped、sim_harm_sequential_skipped、sim_look_alpha_used_whole、
 * sim_c3_floor_ignored、sim_null_bound_satisfied、sim_toolcall_drop_ignored。
 */
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  RSI_MAX_RR_CI_WIDTH,
  RSI_MIN_CONTROL_EVENTS,
  RSI_MIN_CONTROL_EVENTS_C3,
  RSI_MIN_SESSIONS_PER_ARM,
  RSI_PROTECT_BOUNDS,
  RSI_RR_BETTER_UPPER,
  RSI_ALPHA_BETTER_LOOK,
  RSI_TOOLCALL_DROP_SUSPECT,
} from '../../../src/contracts/rsi.js';
import { seededRandom } from '../../../src/rsi/analysis/rng.js';
import {
  DEFAULT_SIM_CONFIG,
  gateCountFailures,
  gateWidthFailures,
  guardFailures,
  judgeEffect,
  primaryFailures,
  protectiveFailures,
  simDecide,
  type Bounds,
  type LookEvidence,
  type SimDecideInput,
  type SimDecision,
} from '../../../src/rsi/calib/sim-decide.js';
import type { SimSession } from '../../../src/rsi/calib/sim-types.js';
import { SIM_PERMS, effectiveSessions, mapSessions } from './sim-fixtures.js';

const FC = { seed: 20261222, numRuns: 100 } as const;
const cfg = { permutations: SIM_PERMS };

function decide(
  sessions: readonly SimSession[],
  over: Partial<SimDecideInput> = {},
  seed = 'sim-decide:t',
): SimDecision {
  return simDecide({
    sessions,
    random: seededRandom(seed),
    c4Bytes: 500,
    config: cfg,
    ...over,
  });
}

let memo: { sessions: SimSession[]; decision: SimDecision } | undefined;
/** 基线必须真的生效(否则下面的「变体不生效」可能只是因为数据本来就不行);同一文件内只算一次 */
function baseline(): { sessions: SimSession[]; decision: SimDecision } {
  if (memo === undefined) {
    const sessions = effectiveSessions();
    const decision = decide(sessions);
    expect(decision.outcome, JSON.stringify(decision.failed)).toBe('adopt');
    expect(decision.reason).toBe('effective');
    memo = { sessions, decision };
  }
  return memo;
}

// --- 纯谓词:一份「全部满足」的证据与逐项破坏 ---
const ci = (lower: number | null, upper: number | null): Bounds => ({ lower, upper });
const GOOD: LookEvidence = {
  treat_sessions: 120,
  control_sessions: 120,
  control_primary_events: 120,
  ci90: ci(0.3, 0.6),
  primary_p: 0.01,
  primary_ci95: ci(0.2, 0.6),
  c1: ci(0.4, 1.0),
  c2: ci(0.5, 1.0),
  c3: ci(0.3, 1.0),
  c6: ci(-10, 0),
  control_c3_events: 60,
  c4_bytes: 1000,
  tool_drop: 0.1,
};
const judge = (over: Partial<LookEvidence>) =>
  judgeEffect({ ...GOOD, ...over }, DEFAULT_SIM_CONFIG);

describe('判据谓词:绑定边界', () => {
  it('全部满足 → 生效(空失败集);基线证据本身是对的', () => {
    expect(judge({})).toEqual([]);
  });

  it('契约常量:缺省配置取自 R21-7.1 / 7.3 的常量(不是另写的数)', () => {
    expect(DEFAULT_SIM_CONFIG.minControlEvents).toBe(RSI_MIN_CONTROL_EVENTS);
    expect(DEFAULT_SIM_CONFIG.minControlEventsC3).toBe(RSI_MIN_CONTROL_EVENTS_C3);
    expect(DEFAULT_SIM_CONFIG.minSessionsPerArm).toBe(RSI_MIN_SESSIONS_PER_ARM.medium);
    expect(DEFAULT_SIM_CONFIG.maxWidth90).toBe(RSI_MAX_RR_CI_WIDTH);
    expect(DEFAULT_SIM_CONFIG.betterUpper).toBe(RSI_RR_BETTER_UPPER);
    expect(DEFAULT_SIM_CONFIG.alphaLook).toBe(RSI_ALPHA_BETTER_LOOK);
    expect(DEFAULT_SIM_CONFIG.alphaLook).toBe(0.025);
    expect(DEFAULT_SIM_CONFIG.toolcallDropMax).toBe(RSI_TOOLCALL_DROP_SUSPECT);
    expect(DEFAULT_SIM_CONFIG.bounds).toEqual({
      c1_rr: RSI_PROTECT_BOUNDS.c1_rr,
      c2_gmr: RSI_PROTECT_BOUNDS.c2_gmr,
      c3_rr: RSI_PROTECT_BOUNDS.c3_rr,
      c6_pp: RSI_PROTECT_BOUNDS.c6_pp,
    });
    expect(DEFAULT_SIM_CONFIG.c4LimitBytes).toBe(RSI_PROTECT_BOUNDS.c4_canary_bytes);
  });

  it('第一次正向查看单侧 p 落在 (0.025, 0.05] 时不生效;恰为 0.025 才算(单侧 α = 0.025,不是 0.05)', () => {
    expect(judge({ primary_p: 0.025 })).toEqual([]);
    for (const p of [0.0251, 0.03, 0.04, 0.05]) {
      expect(judge({ primary_p: p }), `p=${p}`).toEqual(['primary_not_significant']);
    }
    expect(judge({ primary_p: null })).toContain('primary_undecidable');
  });

  it('主判据上界 ≤ 0.7:0.7 满足,0.7 之上不满足,上界 null(unbounded)不满足', () => {
    expect(judge({ primary_ci95: ci(0.3, 0.7) })).toEqual([]);
    expect(judge({ primary_ci95: ci(0.3, 0.7001) })).toEqual(['primary_upper_too_high']);
    expect(judge({ primary_ci95: ci(0.3, 0.9) })).toEqual(['primary_upper_too_high']);
    expect(judge({ primary_ci95: ci(0.3, null) })).toEqual(['primary_upper_too_high']);
    expect(judge({ primary_ci95: null })).toEqual(['primary_undecidable']);
  });

  it('事件门槛:对照组主判据事件 14 不满足、15 满足;每组会话 19 不满足、20 满足', () => {
    expect(
      gateCountFailures({ treat_sessions: 20, control_sessions: 20, control_primary_events: 14 }),
    ).toEqual(['primary_events_below_min']);
    expect(
      gateCountFailures({ treat_sessions: 20, control_sessions: 20, control_primary_events: 15 }),
    ).toEqual([]);
    expect(
      gateCountFailures({ treat_sessions: 19, control_sessions: 20, control_primary_events: 15 }),
    ).toEqual(['sessions_below_min']);
    expect(
      gateCountFailures({ treat_sessions: 20, control_sessions: 19, control_primary_events: 15 }),
    ).toEqual(['sessions_below_min']);
  });

  it('区间宽度:≤ 0.6 满足;任一端 null 不满足;整体不可判不满足', () => {
    expect(gateWidthFailures(ci(0.25, 0.85))).toEqual([]);
    expect(gateWidthFailures(ci(0.25, 0.8501))).toEqual(['primary_ci_too_wide']);
    expect(gateWidthFailures(ci(null, 0.8))).toEqual(['primary_ci_too_wide']);
    expect(gateWidthFailures(ci(0.2, null))).toEqual(['primary_ci_too_wide']);
    expect(gateWidthFailures(null)).toEqual(['primary_ci_undecidable']);
  });

  it('非劣效:上界严格小于界限(C1 1.15 / C2 1.15 / C3 1.25 / C6 5pp);等于界限不满足', () => {
    expect(judge({ c1: ci(0.5, 1.1499) })).toEqual([]);
    expect(judge({ c1: ci(0.5, 1.15) })).toEqual(['c1_not_noninferior']);
    expect(judge({ c2: ci(0.5, 1.15) })).toEqual(['c2_not_noninferior']);
    expect(judge({ c3: ci(0.5, 1.2499) })).toEqual([]);
    expect(judge({ c3: ci(0.5, 1.25) })).toEqual(['c3_not_noninferior']);
    expect(judge({ c6: ci(-5, 4.9999) })).toEqual([]);
    expect(judge({ c6: ci(-5, 5) })).toEqual(['c6_not_noninferior']);
  });

  it('区间 null 端一律视为不满足:上界 null 不满足;整体不可判记「不可判」', () => {
    for (const m of ['c1', 'c2', 'c3', 'c6'] as const) {
      expect(judge({ [m]: ci(0.1, null) }), `${m} upper null`).toEqual([`${m}_not_noninferior`]);
      expect(judge({ [m]: null }), `${m} undecidable`).toEqual([`${m}_undecidable`]);
    }
  });

  it('C3 事件恰好低于门槛 → 不可判 → 不生效(29 不满足、30 满足);C3 的区间再好也不能代替门槛', () => {
    expect(judge({ control_c3_events: 29 })).toEqual(['c3_events_below_floor']);
    expect(judge({ control_c3_events: 30 })).toEqual([]);
    expect(judge({ control_c3_events: 0, c3: ci(0.1, 0.2) })).toEqual(['c3_events_below_floor']);
  });

  it('C4 与工具调用降幅:C4 1536 满足、1537 越限、null 取不到;降幅 0.4 满足、之上不满足、null 不满足', () => {
    expect(judge({ c4_bytes: 1536 })).toEqual([]);
    expect(judge({ c4_bytes: 1537 })).toEqual(['c4_exceeded']);
    expect(judge({ c4_bytes: null })).toEqual(['c4_unavailable']);
    expect(judge({ tool_drop: 0.4 })).toEqual([]);
    expect(judge({ tool_drop: 0.4001 })).toEqual(['toolcalls_drop_too_large']);
    expect(judge({ tool_drop: null })).toEqual(['toolcalls_unavailable']);
    expect(judge({ tool_drop: -0.5 })).toEqual([]);
  });

  it('谓词的返回值与 judgeEffect 的并集一致(simDecide 逐阶段短路用的是同一批谓词)', () => {
    const e = { ...GOOD, c1: ci(0.5, 2), c4_bytes: 9999, primary_p: 0.5 };
    const parts = [
      ...gateCountFailures(e),
      ...gateWidthFailures(e.ci90),
      ...guardFailures(e.c4_bytes, e.tool_drop),
      ...primaryFailures(e.primary_p, e.primary_ci95),
      ...protectiveFailures(e),
    ];
    expect(judgeEffect(e)).toEqual(parts);
    expect(parts.length).toBeGreaterThan(1);
  });
});

describe('判据谓词:NaN / Infinity 一律不满足', () => {
  const nan = Number.NaN;
  it.each([
    ['treat_sessions', { treat_sessions: nan }, 'sessions_below_min'],
    ['control_primary_events', { control_primary_events: nan }, 'primary_events_below_min'],
    ['ci90', { ci90: ci(nan, nan) }, 'primary_ci_too_wide'],
    ['ci90 Infinity', { ci90: ci(0.2, Infinity) }, 'primary_ci_too_wide'],
    ['primary_p', { primary_p: nan }, 'primary_not_significant'],
    ['primary_ci95', { primary_ci95: ci(0.2, nan) }, 'primary_upper_too_high'],
    ['c1', { c1: ci(0.5, nan) }, 'c1_not_noninferior'],
    ['c2', { c2: ci(0.5, Infinity) }, 'c2_not_noninferior'],
    ['c3', { c3: ci(0.5, nan) }, 'c3_not_noninferior'],
    ['c6', { c6: ci(0, nan) }, 'c6_not_noninferior'],
    ['control_c3_events', { control_c3_events: nan }, 'c3_events_below_floor'],
    ['c4_bytes', { c4_bytes: nan }, 'c4_unavailable'],
    ['c4_bytes Infinity', { c4_bytes: Infinity }, 'c4_exceeded'],
    ['tool_drop', { tool_drop: nan }, 'toolcalls_unavailable'],
    ['tool_drop Infinity', { tool_drop: Infinity }, 'toolcalls_drop_too_large'],
  ] as const)('%s', (_name, over, code) => {
    expect(judge(over)).toContain(code);
  });
});

describe('性质', () => {
  const boundsArb: fc.Arbitrary<Bounds | null> = fc.option(
    fc.record({
      // 下界含负值:C6 是百分点差,区间下界可以为负
      lower: fc.option(fc.double({ min: -20, max: 3, noNaN: true }), { nil: null }),
      upper: fc.option(fc.double({ min: -20, max: 30, noNaN: true }), { nil: null }),
    }),
    { nil: null },
  );
  const evArb: fc.Arbitrary<LookEvidence> = fc.record({
    treat_sessions: fc.integer({ min: 0, max: 200 }),
    control_sessions: fc.integer({ min: 0, max: 200 }),
    control_primary_events: fc.integer({ min: 0, max: 200 }),
    ci90: boundsArb,
    primary_p: fc.option(fc.double({ min: 0, max: 1, noNaN: true }), { nil: null }),
    primary_ci95: boundsArb,
    c1: boundsArb,
    c2: boundsArb,
    c3: boundsArb,
    c6: boundsArb,
    control_c3_events: fc.integer({ min: 0, max: 100 }),
    c4_bytes: fc.option(fc.integer({ min: 0, max: 4000 }), { nil: null }),
    tool_drop: fc.option(fc.double({ min: -1, max: 1, noNaN: true }), { nil: null }),
  });

  /** 用契约常量独立重述「任一条不满足」 */
  function violates(e: LookEvidence): boolean {
    const lt = (b: Bounds | null, bound: number): boolean =>
      b === null || b.upper === null || !(b.upper < bound);
    return (
      e.treat_sessions < RSI_MIN_SESSIONS_PER_ARM.medium ||
      e.control_sessions < RSI_MIN_SESSIONS_PER_ARM.medium ||
      e.control_primary_events < RSI_MIN_CONTROL_EVENTS ||
      e.ci90 === null ||
      e.ci90.lower === null ||
      e.ci90.upper === null ||
      e.ci90.upper - e.ci90.lower > RSI_MAX_RR_CI_WIDTH ||
      e.primary_p === null ||
      e.primary_p > RSI_ALPHA_BETTER_LOOK ||
      e.primary_ci95 === null ||
      e.primary_ci95.upper === null ||
      e.primary_ci95.upper > RSI_RR_BETTER_UPPER ||
      lt(e.c1, RSI_PROTECT_BOUNDS.c1_rr) ||
      lt(e.c2, RSI_PROTECT_BOUNDS.c2_gmr) ||
      lt(e.c3, RSI_PROTECT_BOUNDS.c3_rr) ||
      lt(e.c6, RSI_PROTECT_BOUNDS.c6_pp) ||
      e.control_c3_events < RSI_MIN_CONTROL_EVENTS_C3 ||
      e.c4_bytes === null ||
      e.c4_bytes > RSI_PROTECT_BOUNDS.c4_canary_bytes ||
      e.tool_drop === null ||
      e.tool_drop > RSI_TOOLCALL_DROP_SUSPECT
    );
  }

  it('④ 任意证据:谓词与独立重述(契约常量)逐例一致;C4 越限 / 降幅 > 40% / 任一保护指标不满足 ⇒ 恒不生效', () => {
    const out = fc.check(
      fc.property(evArb, (e) => judgeEffect(e, DEFAULT_SIM_CONFIG).length > 0 === violates(e)),
      { ...FC, numRuns: 4000 },
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
  });

  it('④ 在「全部满足」的证据上任选一处破坏 ⇒ 恒不生效(性质不空转:未破坏的证据生效)', () => {
    expect(judgeEffect(GOOD, DEFAULT_SIM_CONFIG)).toEqual([]);
    const breakers: Array<(e: LookEvidence, x: number) => LookEvidence> = [
      (e, x) => ({ ...e, c4_bytes: 1537 + Math.floor(x * 5000) }),
      (e, x) => ({ ...e, tool_drop: 0.4001 + x * 0.5 }),
      (e, x) => ({ ...e, c1: ci(0.5, 1.15 + x) }),
      (e, x) => ({ ...e, c2: ci(0.5, 1.15 + x) }),
      (e, x) => ({ ...e, c3: ci(0.5, 1.25 + x) }),
      (e, x) => ({ ...e, c6: ci(-5, 5 + x) }),
      (e, x) => ({ ...e, c1: null, c3: x > 0.5 ? null : e.c3 }),
      (e, x) => ({ ...e, control_c3_events: Math.floor(x * 29.99) }),
      (e, x) => ({ ...e, primary_p: 0.0251 + x * 0.9 }),
      (e, x) => ({ ...e, primary_ci95: ci(0.2, 0.7001 + x) }),
      (e, x) => ({ ...e, control_primary_events: Math.floor(x * 14.99) }),
    ];
    const out = fc.check(
      fc.property(
        fc.integer({ min: 0, max: breakers.length - 1 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (i, x) =>
          judgeEffect((breakers[i] as (typeof breakers)[number])(GOOD, x), DEFAULT_SIM_CONFIG)
            .length > 0,
      ),
      FC,
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
  });

  it('③ 事件门槛单调:其它不变,对照组事件数增加不会使「事件门槛 / C3 门槛」由满足变不满足', () => {
    const out = fc.check(
      fc.property(
        fc.integer({ min: 0, max: 300 }),
        fc.integer({ min: 0, max: 300 }),
        fc.integer({ min: 0, max: 200 }),
        fc.integer({ min: 0, max: 200 }),
        (a, b, ts, cs) => {
          const lo = Math.min(a, b);
          const hi = Math.max(a, b);
          const met = (events: number): boolean =>
            !gateCountFailures({
              treat_sessions: ts,
              control_sessions: cs,
              control_primary_events: events,
            }).includes('primary_events_below_min');
          const c3met = (events: number): boolean =>
            !protectiveFailures({ ...GOOD, control_c3_events: events }).includes(
              'c3_events_below_floor',
            );
          return (!met(lo) || met(hi)) && (!c3met(lo) || c3met(hi));
        },
      ),
      FC,
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
  });
});

// 每个用例至多做一两次整套判定(一次全程判定要跑网格反演,重):高负载的验证机上,一个用例里串多次会撞超时。
describe('simDecide(整套规则)', () => {
  it('基线:全面优于对照的合成数据在到上限前后至少一次正向查看生效,且生效时的主判据 p ≤ 0.025', () => {
    const { decision } = baseline();
    expect(decision.looks).toBeGreaterThanOrEqual(1);
    expect(decision.looks).toBeLessThanOrEqual(2);
    expect(decision.seed).toBe('sim-decide:t');
    const last = decision.look_trace[decision.look_trace.length - 1];
    expect(last).toBeDefined();
    expect(last?.failed).toEqual([]);
    expect(last?.evidence.primary_p).toBeLessThanOrEqual(0.025);
  });

  it('⑤ 同种子同输入同结论(含全部追踪);种子写进结果', () => {
    const s = effectiveSessions();
    const a = decide(s, {}, 'seed-A');
    const b = decide(s, {}, 'seed-A');
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(a.seed).toBe('seed-A');
  });

  it('负例:C4 越限 → 变差(harm_c4),任意越限字节数都不生效', () => {
    const { sessions } = baseline();
    const out = fc.check(
      fc.property(fc.integer({ min: 1537, max: 1_000_000 }), (bytes) => {
        const d = decide(sessions, { c4Bytes: bytes });
        return d.outcome === 'harm' && d.reason === 'harm_c4';
      }),
      { ...FC, numRuns: 60 },
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
  });

  it('C4 恰 1536 仍可生效', () => {
    const { sessions } = baseline();
    expect(decide(sessions, { c4Bytes: 1536 }).outcome).toBe('adopt');
  });

  it('负例:C4 取不到(null)→ 证据不足,不生效', () => {
    const { sessions } = baseline();
    const none = decide(sessions, { c4Bytes: null });
    expect(none.outcome).toBe('no_adopt');
    expect(none.failed).toContain('c4_unavailable');
    expect(none.reason).toBe('insufficient_evidence');
  });

  it.each([0, 1, 2])(
    '④ 工具调用降幅 > 40% 恒不生效(处理组每会话 %i 次、对照组每会话 5 次)',
    (a) => {
      const { sessions } = baseline();
      const d = decide(mapSessions(sessions, (s) => ({ tool_calls: s.arm === 'treat' ? a : 5 })));
      expect(d.outcome, `a=${a}`).toBe('no_adopt');
      expect(d.failed, `a=${a}`).toContain('toolcalls_drop_too_large');
    },
  );

  it('④ 工具调用降幅恰 40% 仍可生效', () => {
    const { sessions } = baseline();
    expect(1 - 3 / 5).toBe(0.4);
    const edge = decide(mapSessions(sessions, (s) => ({ tool_calls: s.arm === 'treat' ? 3 : 5 })));
    expect(edge.outcome, JSON.stringify(edge.failed)).toBe('adopt');
  });

  it.each(
    (['c1', 'c2', 'c3', 'complete'] as const).flatMap((metric) =>
      [3, 6].map((mult) => ({ metric, mult })),
    ),
  )('④ 保护指标不满足恒不生效:处理组恶化 $metric x$mult 不会生效', ({ metric, mult }) => {
    const { sessions } = baseline();
    const d = decide(
      mapSessions(sessions, (s) => {
        if (s.arm !== 'treat') return {};
        if (metric === 'c1') return { c1: (s.c1 as number) * mult + 1 };
        if (metric === 'c2') return { retry_chain_max: (s.retry_chain_max as number) * mult + 1 };
        if (metric === 'c3') return { c3: (s.c3 as number) * mult + 1 };
        return { complete: false };
      }),
    );
    expect(d.outcome, `${metric} x${mult}`).not.toBe('adopt');
  });

  it('变差序贯:处理组 C1 明显恶化 → harm_c1(不是静默不生效)', () => {
    const { sessions } = baseline();
    const d = decide(
      mapSessions(sessions, (s) => (s.arm === 'treat' ? { c1: (s.c1 as number) * 4 + 2 } : {})),
    );
    expect(d.outcome).toBe('harm');
    expect(d.reason).toBe('harm_c1');
    expect(d.harm?.metric).toBe('c1');
    expect(d.harm?.p).not.toBeNull();
  });

  it.each(['c2', 'c3', 'c6'] as const)(
    '变差序贯:处理组 %s 明显恶化 → 对应的 harm 失败码(归因不串位)',
    (metric) => {
      const { sessions } = baseline();
      const d = decide(
        mapSessions(sessions, (s) => {
          if (s.arm !== 'treat') return {};
          if (metric === 'c2') return { retry_chain_max: (s.retry_chain_max as number) * 4 + 4 };
          if (metric === 'c3') return { c3: (s.c3 as number) * 4 + 2 };
          return { complete: false };
        }),
      );
      expect(d.outcome).toBe('harm');
      expect(d.reason).toBe(`harm_${metric}`);
      expect(d.harm?.metric).toBe(metric);
      expect(d.harm?.p).not.toBeNull();
    },
  );

  it.each([
    ['primary', 'primary_events_below_min'],
    ['c1', 'c1_undecidable'],
    ['c3', 'c3_events_below_floor'],
    ['retry_chain_max', 'c2_undecidable'],
    ['tool_calls', 'toolcalls_unavailable'],
    ['complete', 'c6_undecidable'],
  ] as const)('负例:缺任一输入(指标缺失:%s)→ 证据不足,失败码 %s', (f, code) => {
    const { sessions } = baseline();
    const d = decide(mapSessions(sessions, () => ({ [f]: null })));
    expect(d.outcome, `缺 ${f}`).toBe('no_adopt');
    expect(d.reason, `缺 ${f}`).toBe('insufficient_evidence');
    expect(d.failed, `缺 ${f}`).toContain(code);
  });

  it('负例:两组零事件 → 不生效(证据不足)', () => {
    const { sessions } = baseline();
    const d = decide(mapSessions(sessions, () => ({ primary: 0 })));
    expect(d.outcome).toBe('no_adopt');
    expect(d.reason).toBe('insufficient_evidence');
    expect(d.failed).toContain('primary_events_below_min');
  });

  /** 对照组前 `control` 个会话各记 1 个 C3 事件,处理组固定前 10 个 */
  const withC3 = (sessions: readonly SimSession[], control: number): SimSession[] => {
    let tc = 0;
    let tt = 0;
    return mapSessions(sessions, (s) => {
      if (s.arm === 'control') return { c3: tc++ < control ? 1 : 0 };
      return { c3: tt++ < 10 ? 1 : 0 };
    });
  };

  it('绑定:对照组 C3 事件 29 → 不可判不生效(失败集含 c3_events_below_floor)', () => {
    const d29 = decide(withC3(baseline().sessions, 29));
    expect(d29.outcome).toBe('no_adopt');
    expect(d29.failed).toContain('c3_events_below_floor');
  });

  it('绑定:对照组 C3 事件 30 → 生效', () => {
    const d30 = decide(withC3(baseline().sessions, 30));
    expect(d30.outcome, JSON.stringify(d30.failed)).toBe('adopt');
  });

  it.each([
    { label: 'rr 99', c5: { rr: 99 } },
    { label: 'rr 0', c5: { rr: 0 } },
    { label: '字符串', c5: 'x' },
    { label: '数组', c5: [1, 2, 3] },
    { label: 'null', c5: null },
  ])('绑定:C5 输入存在也被忽略(有无 C5 结论逐位相同):$label', ({ c5 }) => {
    const { sessions, decision } = baseline();
    expect(JSON.stringify(decide(sessions, { c5 }))).toBe(JSON.stringify(decision));
  });

  it('负例:非法输入 fail-closed(未知组别、负数 / 非整数计数、非法配置)', () => {
    const { sessions } = baseline();
    const bad = (f: Partial<SimSession>): SimSession[] =>
      mapSessions(sessions, (_s, i) => (i === 0 ? f : {}));
    expect(() => decide(bad({ arm: 'x' as 'treat' }))).toThrow(RangeError);
    expect(() => decide(bad({ primary: -1 }))).toThrow(RangeError);
    expect(() => decide(bad({ c1: 1.5 }))).toThrow(RangeError);
    expect(() => decide(sessions, { config: { permutations: 0 } })).toThrow(RangeError);
    expect(() => decide(sessions, { config: { alphaLook: 0.5 } })).toThrow(RangeError);
    expect(() => decide(sessions, { c4Bytes: Number.NaN })).toThrow(RangeError);
    expect(() => decide(sessions, { c4Bytes: -1 })).toThrow(RangeError);
    expect(() =>
      decide(sessions, { config: { bounds: { ...DEFAULT_SIM_CONFIG.bounds, c1_rr: Infinity } } }),
    ).toThrow(RangeError);
    expect(() => decide(bad({ agent: 'codex' as 'claude' }))).toThrow(RangeError);
  });

  it.each(['c1', 'c3', 'retry_chain_max', 'tool_calls'] as const)(
    '负例:%s 为负数 / 非整数 / NaN / Infinity → 抛错',
    (f) => {
      const { sessions } = baseline();
      for (const v of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        const input = mapSessions(sessions, (_s, i) => (i === 0 ? { [f]: v } : {}));
        expect(() => decide(input), `${f}=${v}`).toThrow(RangeError);
      }
    },
  );

  it('负例:complete 非布尔、c4Bytes 为 Infinity → 抛错', () => {
    const { sessions } = baseline();
    const input = mapSessions(sessions, (_s, i) =>
      i === 0 ? { complete: 'yes' as unknown as boolean } : {},
    );
    expect(() => decide(input)).toThrow(RangeError);
    expect(() => decide(sessions, { c4Bytes: Number.POSITIVE_INFINITY })).toThrow(RangeError);
  });

  it('负例:对照组工具调用全为 0(降幅分母为 0)→ 取不到,不生效', () => {
    const { sessions } = baseline();
    const d = decide(mapSessions(sessions, (s) => (s.arm === 'control' ? { tool_calls: 0 } : {})));
    expect(d.outcome).toBe('no_adopt');
    expect(d.reason).toBe('insufficient_evidence');
    expect(d.failed).toContain('toolcalls_unavailable');
  });

  it('负例:没有任何会话 → 不生效、pending、不查看', () => {
    const d = decide([]);
    expect(d.outcome).toBe('no_adopt');
    expect(d.reason).toBe('pending');
    expect(d.failed).toEqual(['sessions_below_min']);
    expect(d.looks).toBe(0);
  });

  it('C4 越限的早退也如实报告是否到上限', () => {
    const d = decide(baseline().sessions, { c4Bytes: 1537 });
    expect(d.reason).toBe('harm_c4');
    expect(d.cap_reached).toBe(true);
  });

  it('区间随机流按检查点派生:不同检查点标签互异、首个随机数互异', () => {
    const labels = new Set<string>();
    const base = seededRandom('sim-decide:streams');
    // 宽度门槛设为 0:恒不查看,但每个过了计数门槛的检查点都要构造 90% 区间
    simDecide({
      sessions: baseline().sessions.slice(0, 80),
      random: {
        seed: base.seed,
        stream: (label) => {
          labels.add(label);
          return base.stream(label);
        },
      },
      c4Bytes: 500,
      config: { ...cfg, maxWidth90: 0 },
    });
    const intervals = [...labels].filter((l) => l.includes('calib-interval:'));
    const ks = new Set<string>();
    for (const l of intervals) {
      const m = /^sim-ci:(\d+):calib-interval:/.exec(l);
      expect(m, l).not.toBeNull();
      ks.add(m?.[1] ?? '');
    }
    expect(ks.size).toBeGreaterThanOrEqual(2);
    const firstDraws = intervals.map((l) => base.stream(l).unit());
    expect(new Set(firstDraws).size).toBe(intervals.length);
  });

  it('不到上限、门槛都未满足时:不生效且原因为 pending(不是证据不足的终局)', () => {
    const { sessions } = baseline();
    const d = decide(sessions.slice(0, 30));
    expect(d.outcome).toBe('no_adopt');
    expect(d.cap_reached).toBe(false);
    expect(d.reason).toBe('pending');
    expect(d.looks).toBe(0);
  });
});
