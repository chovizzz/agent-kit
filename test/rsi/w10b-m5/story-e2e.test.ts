/**
 * W10b M5 端到端:生产装配、真 worker 轮、真 hint、真会话文件、真 L0,假时钟;相位由测试缝传 2(最后一例用生产默认值)。
 * 每轮记一行事实(故障、熔断、授予文件、两个候选的状态、状态视图、拒绝码、hint 给出了谁的正文),整条故事线一次比对。
 * 模块替身只记录,不改任何结论:增长步的拒绝码、shadow 计数、分析的请求与结论。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import { BUILT_PHASE } from '../../../src/contracts/rsi.js';
import type { CanaryDoc } from '../../../src/contracts/rsi-personal.js';
import type { AnalysisOutcome, AnalysisRequest } from '../../../src/rsi/analysis/run.js';
import { makeViewRefresher } from '../../../src/rsi/assemble-view.js';
import type { ShadowCounts } from '../../../src/rsi/personal/shadow-count.js';
import { RUN_ID, type Ed1World } from '../d3d/ed1-fixture.js';
import { PI_VERSION } from '../w10b-m3/fixture.js';
import { HOUR, hintText, markerIn, piSession, round } from '../w10b-m3/world.js';
import {
  SECOND_RUN,
  T3,
  T4,
  T5,
  T6,
  T7,
  autoStatus,
  breakerReason,
  canaryText,
  collectShadow,
  confirmPolicy,
  judgeSource,
  observe,
  pause,
  recordFrom,
  setPolicy,
  shadowWorld,
  stageSecond,
  unpause,
} from '../w10b-m4/world.js';

vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS, hookTimeout: SLOW_TEST_TIMEOUT_MS });

const seen = vi.hoisted(() => ({
  version: '',
  denied: [] as { op: string; code: string }[],
  counts: new Map<string, ShadowCounts | null>(),
  analyses: [] as { req: AnalysisRequest; out: AnalysisOutcome }[],
}));
vi.mock('../../../src/io/agent-probe.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  runAgentVersionCommand: () => ({
    status: 0,
    signal: null,
    stdout: seen.version,
    stderr: '',
    timedOut: false,
  }),
}));
vi.mock('../../../src/rsi/assemble-growth.js', async (orig) => {
  const real = await orig<typeof import('../../../src/rsi/assemble-growth.js')>();
  const makeGrowthStep: typeof real.makeGrowthStep = (d) => {
    const step = real.makeGrowthStep(d);
    return async (input) => {
      const rep = await step(input);
      seen.denied = [...rep.denied];
      return rep;
    };
  };
  return { ...real, makeGrowthStep };
});
vi.mock('../../../src/rsi/personal/shadow-facts.js', async (orig) => {
  const real = await orig<typeof import('../../../src/rsi/personal/shadow-facts.js')>();
  const makeShadowCountPort: typeof real.makeShadowCountPort = (o) => {
    const port = real.makeShadowCountPort(o);
    return {
      count: async (rec) => {
        const c = await port.count(rec);
        seen.counts.set(rec.id, c);
        return c;
      },
    };
  };
  return { ...real, makeShadowCountPort };
});
vi.mock('../../../src/rsi/analysis/run.js', async (orig) => {
  const real = await orig<typeof import('../../../src/rsi/analysis/run.js')>();
  const runAnalysis: typeof real.runAnalysis = async (source, req) => {
    const out = await real.runAnalysis(source, req);
    seen.analyses.push({ req, out });
    return out;
  };
  return { ...real, runAnalysis };
});

beforeEach(() => {
  seen.version = `${PI_VERSION}\n`;
  seen.denied = [];
  seen.counts.clear();
  seen.analyses.length = 0;
});
afterEach(() => vi.unstubAllEnvs());

const DAY = 24 * HOUR;
/** 一轮之后能观察到的事实 */
interface Row {
  /** 没有故障、没有熔断标记与停用码、视图是这一轮写的、没有推迟过闸;否则列出实际值 */
  health: 'ok' | object;
  /** `<谁>#<generation>`,静音的带 `muted`;没有文件 = `null` */
  canary: string | null;
  first: string;
  second: string | null;
  used: number | undefined;
  denied: string[];
  /** 这一轮之后开的会话里 hint 给出了谁的正文 */
  hint: 'first' | 'second' | null;
}

function story(e: Ed1World) {
  const view = makeViewRefresher();
  let n = 0;
  const who = (id: string): 'first' | 'second' =>
    id === recordFrom(e, RUN_ID)?.id ? 'first' : 'second';
  const stateIn = (run: string): string | null => {
    const r = recordFrom(e, run);
    return r === undefined ? null : `${r.lifecycle}/${r.deploy['pi']}`;
  };
  /** 跑一轮,再在一小时后开一个新会话:真 hint 的输出原样进会话文件,由之后的 L0 采集 */
  return async (at: number): Promise<Row> => {
    const r = await round(e.w, at, { view });
    const t = await canaryText(e);
    const doc = t === null ? null : (JSON.parse(t) as CanaryDoc);
    const s = (await autoStatus(e, at)).doc;
    const facts = {
      rounds: r.rounds.length,
      faults: r.rounds.flatMap((x) => x.faults),
      unsettled: r.rounds.flatMap((x) => x.unsettled),
      breaker: await breakerReason(e),
      reasons: s.auto.pause_reasons.filter((x) => x !== 'user_paused'),
      view: s.auto.view_state,
      as_of: s.auto.as_of,
      deferred: s.auto.gate_deferred?.rollback_pending,
    };
    const good = {
      rounds: 1,
      faults: [],
      unsettled: [],
      breaker: null,
      reasons: [],
      view: 'fresh',
      as_of: new Date(at).toISOString(),
      deferred: 0,
    };
    n += 1;
    const text = await hintText(e.w, at + HOUR, 20 + n);
    await piSession(e.w, 20 + n, at + HOUR + 60_000, text === '' ? null : text);
    return {
      health: JSON.stringify(facts) === JSON.stringify(good) ? 'ok' : facts,
      canary:
        doc === null
          ? null
          : `${who(doc.candidate_id)}#${doc.generation}${doc.agents_inject.length === 0 ? ' muted' : ''}`,
      first: stateIn(RUN_ID) as string,
      second: stateIn(SECOND_RUN),
      used: s.budget?.used_pct,
      denied: seen.denied.map((d) => `${d.op}:${d.code}`),
      hint:
        markerIn(text) !== null && doc !== null && text.includes(doc.body)
          ? who(doc.candidate_id)
          : null,
    };
  };
}
/** 一条候选已注入、第二条还没有时的健康轮 */
const INJECTING: Row = {
  health: 'ok',
  canary: 'first#1',
  first: 'canary/injected',
  second: null,
  used: 16,
  denied: [],
  hint: 'first',
};
async function readyWorld(prefix: string): Promise<Ed1World> {
  const e = await shadowWorld(prefix);
  await collectShadow(e, { sessions: 20, hits: { Bash: 2, Grep: 3 } });
  return e;
}
/** 某条记录的全部分析结论(按时间) */
const analysesOf = (e: Ed1World, run: string) => {
  const id = recordFrom(e, run)?.id;
  return seen.analyses.filter((a) => a.req.candidateId === id);
};

describe('一个候选', () => {
  it('e2e_story_interrupted:授予 → 多轮健康 → 暂停再恢复 → 改排除项并重新确认 → 健康;每轮注入与视图都和事实一致', async () => {
    const e = await readyWorld('m5-story-');
    const turn = story(e);
    const rows: Row[] = [];
    for (const at of [T3, T4, T5]) rows.push(await turn(at));
    await pause(e);
    rows.push(await turn(T6));
    await unpause(e);
    rows.push(await turn(T7));
    await setPolicy(e, { exclude: [] });
    rows.push(await turn(T7 + 7 * HOUR));
    expect(await confirmPolicy(e, T7 + 9 * HOUR)).toBe('confirm ok');
    rows.push(await turn(T7 + 14 * HOUR), await turn(T7 + 21 * HOUR));
    expect(rows).toEqual([
      INJECTING,
      INJECTING,
      INJECTING,
      {
        ...INJECTING,
        canary: 'first#2 muted',
        denied: ['admission:paused', 'grant:paused'],
        hint: null,
      },
      { ...INJECTING, canary: 'first#3' },
      {
        ...INJECTING,
        canary: 'first#3',
        denied: ['admission:config', 'grant:config'],
        hint: null,
      },
      { ...INJECTING, canary: 'first#4' },
      { ...INJECTING, canary: 'first#4' },
    ]);
    // 九个会话里只有拿到标记的那几个进分组账的实验组,每个恰好一次
    const last = analysesOf(e, RUN_ID).at(-1);
    expect(Date.parse(last?.req.windowStartIso as string)).toBe(T3);
    expect(last?.out).toMatchObject({
      audit: { excluded_by_reason: { paused: 1 }, foreign_marker_sessions: 0 },
    });
  });
});

describe('两个候选先后', () => {
  it('e2e_story_rollback_then_next:候选一被回滚 → 名额释放,候选二进 canary 并被授予;计数与分组账各算各的', async () => {
    const e = await readyWorld('m5-next-');
    const turn = story(e);
    const rows: Row[] = [await turn(T3)];
    await stageSecond(e);
    rows.push(await turn(T4));
    // 候选二进 shadow 之后:19 个普通会话 + 上一轮之后那一个 = 20;其中 2 个命中候选二的签名,3 个命中候选一的
    await observe(e, { first: 300, fromMs: T4 + HOUR, sessions: 19, hits: { Grep: 2, Bash: 3 } });
    rows.push(await turn(T5), await turn(T6));
    const second = recordFrom(e, SECOND_RUN)?.id as string;
    expect(seen.counts.get(second), '进 shadow 之前的会话与命中不算').toEqual({
      sessions: 20,
      hits: 2,
    });
    await judgeSource(e, 'reject');
    for (let i = 0; i < 5; i++) rows.push(await turn(T7 + i * 7 * HOUR));
    const waiting: Row = { ...INJECTING, second: 'shadow/none' };
    const next: Row = {
      ...INJECTING,
      canary: 'second#1',
      first: 'rolled_back/none',
      second: 'canary/injected',
      hint: 'second',
    };
    expect(rows).toEqual([INJECTING, waiting, waiting, waiting, next, next, next, next, next]);

    const mine = analysesOf(e, SECOND_RUN).at(-1);
    expect(mine?.out).toMatchObject({
      audit: { ledger_assign_lines: 4, foreign_marker_sessions: 4, multi_marker_sessions: 0 },
      analysis: { randomized: { treat: 4, control: 0 } },
    });
    const firsts = analysesOf(e, RUN_ID).at(-1);
    expect(firsts?.out).toMatchObject({
      audit: { foreign_marker_sessions: 0 },
      analysis: { randomized: { control: 0 } },
    });
  });

  it('e2e_story_expire_then_next:候选一满 90 日到期 → 排队的候选二接上', async () => {
    const e = await readyWorld('m5-expire-');
    const turn = story(e);
    const rows: Row[] = [];
    const STEP = 6 * DAY;
    // 每轮之前放几个会话:7 天没有新会话会触发 no_observation
    const at = async (k: number, sessions = 4, hits: Record<string, number> = { Grep: 1 }) => {
      const now = T3 + k * STEP;
      if (k > 0)
        await observe(e, { first: 1000 + k * 100, fromMs: now - 3 * HOUR, sessions, hits });
      rows.push(await turn(now));
    };
    for (let k = 0; k <= 11; k++) await at(k);
    await stageSecond(e);
    await at(12);
    await at(13, 30, { Grep: 3 });
    for (let k = 14; k <= 17; k++) await at(k);
    const waiting: Row = { ...INJECTING, second: 'shadow/none' };
    const next: Row = {
      ...INJECTING,
      canary: 'second#1',
      first: 'expired/none',
      second: 'canary/injected',
      hint: 'second',
    };
    expect(rows).toEqual([
      ...Array.from({ length: 12 }, () => INJECTING),
      waiting,
      waiting,
      waiting,
      next,
      next,
      next,
    ]);
  });
});

describe('生产默认相位', () => {
  it('e2e_story_production_default:同一世界不传相位与能力集合 → 候选停在 shadow,没有 canary.json、没有部署,hint 没有候选内容', async () => {
    expect(BUILT_PHASE, '前提:构建相位仍低于 V1b').toBe(1);
    const o = { production: true };
    const e = await shadowWorld('m5-prod-', o);
    await collectShadow(e, { sessions: 20, hits: { Bash: 2, Grep: 3 } }, o);
    for (const at of [T3, T4, T5]) {
      const r = await round(e.w, at, o);
      expect(r.rounds).toHaveLength(1);
      expect(r.rounds.flatMap((x) => x.faults)).toEqual([]);
      expect(await canaryText(e)).toBeNull();
      expect(recordFrom(e, RUN_ID)).toMatchObject({
        lifecycle: 'shadow',
        deploy: { claude: 'none', pi: 'none', codex: 'none' },
      });
      expect(markerIn(await hintText(e.w, at + HOUR, 5, o))).toBeNull();
    }
    expect(seen.denied).toEqual([{ op: 'admission', code: 'phase' }]);
    // 对照:同一世界给相位 2,下一轮就授予
    await round(e.w, T6);
    expect(await canaryText(e)).not.toBeNull();
  });
});
