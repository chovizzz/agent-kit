/**
 * V1.5 块 d:模拟版静态监视(R21-8.4① 伤害检出 + R21-8.7 的 28 会话滚动控制图;claude 与 pi 各自独立,codex 不模拟)。
 * 数据是确定性的构造序列(没有随机抽样噪声,结论只取决于算法),置换次数 199;区间一律来自块 c 的 `constructInterval`。
 * 变异锚点:sim_monitor_harm_lower_inverted(下界判成上界)、sim_monitor_chart_window_wrong(窗口 28)。
 */
import { describe, expect, it } from 'vitest';
import { RSI_CALIB_MODEL_BOUNDARIES } from '../../../src/contracts/rsi.js';
import { informationTime, obfCumulativeAlpha } from '../../../src/rsi/analysis/math.js';
import { seededRandom } from '../../../src/rsi/analysis/rng.js';
import { ALPHA_PER_METRIC, type Unit } from '../../../src/rsi/analysis/types.js';
import { constructInterval } from '../../../src/rsi/calib/interval.js';
import type { AnalysisAgent } from '../../../src/rsi/analysis/types.js';
import {
  SIM_CHART_WINDOW,
  simMonitor,
  type MonitorDecision,
  type MonitorSession,
} from '../../../src/rsi/calib/sim-monitor.js';
import { SIM_AGENTS, SIM_MODEL_BOUNDARIES } from '../../../src/rsi/calib/sim-types.js';

const CFG = { permutations: 199 };
const PAT = [0, 1, 2, 1] as const;
const pat = (i: number): number => PAT[i % 4] as number;

interface Shape {
  pre: number;
  post: number;
  c1Pre?: (i: number) => number;
  c1Post?: (i: number) => number;
  completePre?: (i: number) => boolean;
  completePost?: (i: number) => boolean;
}

function sessionsOf(agent: AnalysisAgent, s: Shape): MonitorSession[] {
  const mk = (phase: 'pre' | 'post', i: number, c1: number, complete: boolean): MonitorSession => ({
    agent,
    project: 'p',
    phase,
    c1,
    c3: pat(i),
    retry_chain_max: pat(i),
    complete,
  });
  const out: MonitorSession[] = [];
  for (let i = 0; i < s.pre; i++)
    out.push(mk('pre', i, (s.c1Pre ?? pat)(i), (s.completePre ?? (() => true))(i)));
  for (let i = 0; i < s.post; i++)
    out.push(mk('post', i, (s.c1Post ?? pat)(i), (s.completePost ?? (() => true))(i)));
  return out;
}

const run = (sessions: readonly MonitorSession[], seed = 'sim-monitor:t'): MonitorDecision =>
  simMonitor({ sessions, random: seededRandom(seed), config: CFG });
const of = (d: MonitorDecision, agent: AnalysisAgent) => {
  const a = d.agents.find((x) => x.agent === agent);
  expect(a).toBeDefined();
  return a as NonNullable<typeof a>;
};

describe('R21-8.4① 伤害检出(转后 / 转前率比下界 > 1,块 c 的区间)', () => {
  const unchanged = sessionsOf('pi', { pre: 60, post: 60 });

  it('claude 转后 C1 是转前的 3 倍 → 回滚(harm / c1,下界 > 1);同时 pi 数据不变 → 不回滚(两个 agent 独立)', () => {
    const claude = sessionsOf('claude', { pre: 120, post: 120, c1Post: (i) => 3 * pat(i) });
    const d = run([...claude, ...unchanged]);
    const c = of(d, 'claude');
    expect(c.rolled_back).toBe(true);
    expect(c.cause?.kind).toBe('harm');
    if (c.cause?.kind === 'harm') {
      expect(c.cause.metric).toBe('c1');
      expect(c.cause.lower).toBeGreaterThan(1);
      expect(c.cause.post_sessions).toBeLessThanOrEqual(120);
      expect(c.cause.post_sessions % 10).toBe(0);
      expect(c.cause.post_sessions).toBeGreaterThanOrEqual(20);
    }
    const p = of(d, 'pi');
    expect(p.rolled_back).toBe(false);
    expect(p.cause).toBeNull();
    expect(p.harm_looks).toBe(5);
    expect(d.rolled_back).toBe(true);
  });

  it('同输入同统计量:回滚时的下界逐位等于 constructInterval(转后 = 处理侧)在同一前缀、同一水平上的下界', () => {
    const claude = sessionsOf('claude', { pre: 120, post: 120, c1Post: (i) => 3 * pat(i) });
    const c = of(run(claude), 'claude');
    expect(c.cause?.kind).toBe('harm');
    if (c.cause?.kind !== 'harm') return;
    const n = c.cause.post_sessions;
    const units: Unit[] = [
      ...claude
        .filter((s) => s.phase === 'pre')
        .map((s) => ({
          agent: s.agent,
          project: s.project,
          arm: 'control' as const,
          v: s.c1 as number,
        })),
      ...claude
        .filter((s) => s.phase === 'post')
        .slice(0, n)
        .map((s) => ({
          agent: s.agent,
          project: s.project,
          arm: 'treat' as const,
          v: s.c1 as number,
        })),
    ];
    const lookK = c.cause.look_k;
    const base = seededRandom('sim-monitor:t');
    const boundary = obfCumulativeAlpha(ALPHA_PER_METRIC, informationTime(n, 120));
    expect(c.cause.boundary).toBe(boundary);
    const r = constructInterval(
      units,
      'c1',
      {
        seed: 'x',
        stream: (label: string) => base.stream(`sim-monitor:claude:look-${lookK}:${label}`),
      },
      { alpha: 2 * boundary, permutations: CFG.permutations },
    );
    expect(r.status === 'undecidable' ? null : r.lower).toBe(c.cause.lower);
  });

  it('对称:只有 pi 恶化 → 只回滚 pi', () => {
    const pi = sessionsOf('pi', { pre: 120, post: 120, c1Post: (i) => 3 * pat(i) });
    const d = run([...sessionsOf('claude', { pre: 60, post: 60 }), ...pi]);
    expect(of(d, 'pi').rolled_back).toBe(true);
    expect(of(d, 'claude').rolled_back).toBe(false);
  });

  it('负例:温和的恶化(转后 C1 约为转前的 1.1 倍,区间下界 < 1)不回滚(下界判据,不是点估计、不是上界)', () => {
    const d = run(
      sessionsOf('claude', { pre: 120, post: 120, c1Post: (i) => pat(i) + (i % 10 === 0 ? 1 : 0) }),
    );
    expect(of(d, 'claude').rolled_back).toBe(false);
    expect(of(d, 'claude').harm_looks).toBe(11);
  });

  it('负例:转后与转前完全相同(率比恰为 1,下界必 ≤ 1)→ 不回滚', () => {
    const d = run(sessionsOf('claude', { pre: 120, post: 120 }));
    expect(of(d, 'claude').rolled_back).toBe(false);
  });

  it('C6:转后完整率 70% / 转前 95%(转前 − 转后 = 25pp,下界 > 5pp)→ 回滚(c6)', () => {
    const d = run(
      sessionsOf('claude', {
        pre: 120,
        post: 120,
        completePre: (i) => i % 20 !== 19,
        completePost: (i) => i % 10 < 7,
      }),
    );
    const c = of(d, 'claude');
    expect(c.rolled_back).toBe(true);
    expect(c.cause?.kind).toBe('harm');
    if (c.cause?.kind === 'harm') {
      expect(c.cause.metric).toBe('c6');
      expect(c.cause.lower).toBeGreaterThan(5);
    }
  });

  it('负例:C6 完整率只掉 2.5pp(低于 5pp 界限)→ 不回滚', () => {
    const d = run(
      sessionsOf('claude', {
        pre: 120,
        post: 120,
        completePre: (i) => i % 20 !== 19,
        completePost: (i) => i % 20 !== 19 && i % 40 !== 0,
      }),
    );
    expect(of(d, 'claude').rolled_back).toBe(false);
  });

  it('转后不足 20 个会话:不查伤害(R21-8.5)', () => {
    const d = run(sessionsOf('claude', { pre: 120, post: 19, c1Post: (i) => 9 * pat(i) }));
    expect(of(d, 'claude').harm_looks).toBe(0);
    expect(of(d, 'claude').rolled_back).toBe(false);
  });
});

describe('R21-8.7 控制图(28 会话滚动)', () => {
  const alt = (i: number): number => (i % 2 === 0 ? 0 : 2);
  const baseShape = (after: (i: number) => number, post: number): Shape => ({
    pre: 120,
    post,
    c1Pre: alt,
    c1Post: (i) => (i < 120 ? alt(i) : after(i - 120)),
  });

  it('监视期(前 120 个转后会话)之后 C1 抬高到 3:第一个满 28 的窗口即越界,位置恰为 120 + 27', () => {
    expect(SIM_CHART_WINDOW).toBe(28);
    const d = run(
      sessionsOf(
        'claude',
        baseShape(() => 3, 180),
      ),
    );
    const c = of(d, 'claude');
    expect(c.rolled_back).toBe(true);
    expect(c.cause?.kind).toBe('chart');
    if (c.cause?.kind === 'chart') {
      expect(c.cause.metric).toBe('c1');
      expect(c.cause.post_index).toBe(147);
      expect(c.cause.window_sum).toBe(84);
      // 阈值 = 28·均值 + z·√28·标准差(均值 1,标准差 √(120/119)),z = 99% 分位 ≈ 2.326
      expect(c.cause.threshold).toBeGreaterThan(40.2);
      expect(c.cause.threshold).toBeLessThan(40.5);
    }
  });

  it('负例:监视期之后 C1 回到监视期水平(每会话 1)→ 不越界(窗口和 28 ≤ 阈值),控制图已启用', () => {
    const d = run(
      sessionsOf(
        'claude',
        baseShape(() => 1, 180),
      ),
    );
    expect(of(d, 'claude').rolled_back).toBe(false);
    expect(of(d, 'claude').chart_armed).toBe(true);
  });

  it('负例:监视期之后不足 28 个会话 → 控制图未启用(不回滚)', () => {
    const d = run(
      sessionsOf(
        'claude',
        baseShape(() => 9, 147),
      ),
    );
    expect(of(d, 'claude').rolled_back).toBe(false);
    expect(of(d, 'claude').chart_armed).toBe(false);
  });

  it('claude 与 pi 各自独立:pi 越界不牵连 claude', () => {
    const d = run([
      ...sessionsOf(
        'claude',
        baseShape(() => 1, 180),
      ),
      ...sessionsOf(
        'pi',
        baseShape(() => 3, 180),
      ),
    ]);
    expect(of(d, 'pi').cause?.kind).toBe('chart');
    expect(of(d, 'claude').rolled_back).toBe(false);
  });
});

describe('范围与可复现', () => {
  it('各次伤害查看用互不相同的随机流(区间构造的标签带查看序号)', () => {
    const labels = new Set<string>();
    const base = seededRandom('sim-monitor:streams');
    simMonitor({
      sessions: sessionsOf('claude', {
        pre: 120,
        post: 120,
        c1Post: (i) => pat(i) + (i % 10 === 0 ? 1 : 0),
      }),
      random: {
        seed: base.seed,
        stream: (label) => {
          labels.add(label);
          return base.stream(label);
        },
      },
      config: CFG,
    });
    const intervals = [...labels].filter((l) => l.includes('calib-interval:'));
    const looks = new Set<string>();
    for (const l of intervals) {
      const m = /^sim-monitor:claude:look-(\d+):calib-interval:/.exec(l);
      expect(m, l).not.toBeNull();
      looks.add(m?.[1] ?? '');
    }
    expect(looks.size).toBeGreaterThanOrEqual(2);
    const firstDraws = intervals.map((l) => base.stream(l).unit());
    expect(new Set(firstDraws).size).toBe(intervals.length);
  });

  it('控制图报告最早越界的指标:C3 在 147 越界、C1 更晚 → 归因 C3', () => {
    const sessions = sessionsOf('claude', {
      pre: 120,
      post: 200,
      c1Post: (i) => (i < 160 ? pat(i) : 9),
    }).map((s, i) => (i >= 240 ? { ...s, c3: 9 } : s));
    const c = of(run(sessions), 'claude');
    expect(c.cause?.kind).toBe('chart');
    if (c.cause?.kind !== 'chart') return;
    expect(c.cause.metric).toBe('c3');
    expect(c.cause.post_index).toBe(147);
  });

  it('complete 不是布尔或 null → 抛错', () => {
    const s = sessionsOf('claude', { pre: 30, post: 30 });
    expect(() =>
      run([{ ...(s[0] as MonitorSession), complete: 'yes' as unknown as true }]),
    ).toThrow(RangeError);
  });

  it('codex 不模拟:传入 codex 会话直接抛错;未知阶段抛错', () => {
    const s = sessionsOf('claude', { pre: 30, post: 30 });
    expect(() => run([...s, { ...(s[0] as MonitorSession), agent: 'codex' as 'claude' }])).toThrow(
      RangeError,
    );
    expect(() => run([{ ...(s[0] as MonitorSession), phase: 'x' as 'pre' }])).toThrow(RangeError);
  });

  it('只覆盖 claude 与 pi', () => {
    expect([...SIM_AGENTS]).toEqual(['claude', 'pi']);
    const d = run([]);
    expect(d.agents.map((a) => a.agent)).toEqual(['claude', 'pi']);
    expect(d.rolled_back).toBe(false);
  });

  it('同种子同输入同结论;种子写进结果', () => {
    const s = sessionsOf('claude', { pre: 120, post: 120, c1Post: (i) => 3 * pat(i) });
    const a = run(s, 'seed-M');
    expect(JSON.stringify(run(s, 'seed-M'))).toBe(JSON.stringify(a));
    expect(a.seed).toBe('seed-M');
  });

  it('非法配置 fail-closed', () => {
    expect(() =>
      simMonitor({ sessions: [], random: seededRandom('x'), config: { permutations: 0 } }),
    ).toThrow(RangeError);
  });

  it('模型边界:导出的常量恰好覆盖契约枚举(报告「模型边界」栏)', () => {
    expect([...SIM_MODEL_BOUNDARIES].sort()).toEqual([...RSI_CALIB_MODEL_BOUNDARIES].sort());
    expect(new Set(SIM_MODEL_BOUNDARIES).size).toBe(SIM_MODEL_BOUNDARIES.length);
    expect(SIM_MODEL_BOUNDARIES).toContain('codex_not_simulated');
    expect(SIM_MODEL_BOUNDARIES).toContain('c5_unavailable');
    expect(SIM_MODEL_BOUNDARIES).toContain('no_background_fp_ex_pairing');
  });
});
