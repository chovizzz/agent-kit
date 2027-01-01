/**
 * W10b M4b P1 端到端:回滚停在「原子文件已从私有仓库删掉、deploy 仍是 removal_pending」时,往轮留下的 proposed 候选推迟过闸,不熔断;回滚做完的那一轮照常过闸。
 * 世界同 `grant-e2e.test.ts`(`assembleWorkerStage` 相位 2 + 真 `runWorker`、真私有仓库)。回滚由判官拒绝第一条的来源触发,走真执行器;
 * 替身只用执行器已有的崩溃注入点 `onStep`,在第四段入口抛错(= 进程在那里停下),不改执行器的结论。
 * 第二条候选必须先于回滚存在:journal 在场时 G5 屏障不许新建候选。它的判官来源先读不出,所以过闸全绿也留在 proposed。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import { RUN_ID, type Ed1World } from '../d3d/ed1-fixture.js';
import { makeViewRefresher } from '../../../src/rsi/assemble-view.js';
import { PI_VERSION } from '../w10b-m3/fixture.js';
import { round } from '../w10b-m3/world.js';
import {
  T3,
  T4,
  T5,
  T6,
  T7,
  SECOND_RUN,
  atomInHead,
  autoStatus,
  breakerReason,
  collectShadow,
  judgeSource,
  recordFrom,
  shadowWorld,
  stageSecond,
  type CandidateRow,
} from './world.js';

vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS, hookTimeout: SLOW_TEST_TIMEOUT_MS });

const seen = vi.hoisted(() => ({
  version: '',
  /** 执行器走到这个命名点就抛;`null` = 不注入 */
  crashAt: null as string | null,
  crashes: 0,
  gated: [] as { id: string; outcome: string }[][],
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
vi.mock('../../../src/rsi/personal/rollback.js', async (orig) => {
  const real = await orig<typeof import('../../../src/rsi/personal/rollback.js')>();
  const crashing = (d: Parameters<typeof real.resumeAll>[0]): typeof d => ({
    ...d,
    onStep: (step) => {
      if (step !== seen.crashAt) return;
      seen.crashes += 1;
      throw new Error('injected crash');
    },
  });
  const startRollback: typeof real.startRollback = (d, req) => real.startRollback(crashing(d), req);
  const resumeAll: typeof real.resumeAll = (d) => real.resumeAll(crashing(d));
  return { ...real, startRollback, resumeAll };
});
vi.mock('../../../src/rsi/personal/candidate-step.js', async (orig) => {
  const real = await orig<typeof import('../../../src/rsi/personal/candidate-step.js')>();
  const runPersonalStep: typeof real.runPersonalStep = async (d) => {
    const out = await real.runPersonalStep(d);
    seen.gated.push([...out.gated]);
    return out;
  };
  return { ...real, runPersonalStep };
});

beforeEach(() => {
  seen.version = `${PI_VERSION}\n`;
  seen.crashAt = null;
  seen.crashes = 0;
  seen.gated.length = 0;
});
afterEach(() => vi.unstubAllEnvs());

const first = (e: Ed1World): CandidateRow => recordFrom(e, RUN_ID) as CandidateRow;
const second = (e: Ed1World): CandidateRow => recordFrom(e, SECOND_RUN) as CandidateRow;

describe('回滚未完成时的新候选', () => {
  it('e2e_rollback_pending:原子已删、deploy 仍 removal_pending → 第二条留在 proposed、不熔断;回滚做完的那一轮过闸进 shadow', async () => {
    const e = await shadowWorld('m4b-rbpend-');
    await collectShadow(e, { sessions: 20, hits: { Bash: 2, Grep: 3 } });
    await round(e.w, T3);
    expect(first(e), '前提:第一条已注入').toMatchObject({
      lifecycle: 'canary',
      deploy: { pi: 'injected' },
    });
    await stageSecond(e);
    await judgeSource(e, 'oversized', 'second');
    await round(e.w, T4);
    const waiting = second(e);
    expect(waiting, '前提:第二条已建、停在 proposed').toMatchObject({ lifecycle: 'proposed' });
    expect(seen.gated.at(-1), '前提:此时闸是全绿的').toEqual([
      { id: waiting.id, outcome: 'green' },
    ]);
    expect(atomInHead(e, first(e)), '前提:第一条的原子文件还在').toBe(true);

    await judgeSource(e, 'reject');
    await judgeSource(e, 'accept', 'second');
    seen.crashAt = 'enter:rollback_complete';
    // 连续两轮都停在同一处:第一轮由判官启动回滚,第二轮由 S1 续做
    const view = makeViewRefresher();
    for (const at of [T5, T6]) {
      const before = seen.crashes;
      await round(e.w, at, { view });
      expect(seen.crashes, '前提:执行器确实停在第四段入口').toBeGreaterThan(before);
      expect(first(e), '前提:回滚未完成').toMatchObject({
        lifecycle: 'rolling_back',
        deploy: { pi: 'removal_pending' },
        rollback: { phase: 'static_removal_pending' },
      });
      expect(atomInHead(e, first(e)), '前提:原子文件已删').toBe(false);

      expect(await breakerReason(e)).toBeNull();
      expect(seen.gated.at(-1)).toEqual([{ id: waiting.id, outcome: 'queued:rollback_pending' }]);
      // 整条权威记录没有变化 = 没有转移、没有终态理由
      expect(second(e)).toEqual(waiting);
      // 状态视图在这种中间状态下照常刷新,并说得出为什么没有过闸(W0-53 M4c)
      const s = await autoStatus(e, at);
      expect(s.doc.auto).toMatchObject({
        view_state: 'fresh',
        as_of: new Date(at).toISOString(),
        gate_deferred: { rollback_pending: 1 },
      });
      expect(s.doc.budget, '原子文件已删:不再算占用').toEqual({ used_pct: 0 });
      expect(s.text).toContain('gate_deferred: rollback_pending=1\n');
    }

    seen.crashAt = null;
    await round(e.w, T7, { view });
    expect(first(e)).toMatchObject({ lifecycle: 'rolled_back', deploy: { pi: 'none' } });
    expect(await breakerReason(e)).toBeNull();
    expect(seen.gated.at(-1)).toEqual([{ id: waiting.id, outcome: 'green' }]);
    expect(second(e)).toMatchObject({ lifecycle: 'shadow' });
    const done = (await autoStatus(e, T7)).doc;
    expect(done.auto.gate_deferred).toEqual({ rollback_pending: 0 });
    expect(done.pipeline?.states).toMatchObject({ rolled_back: 1, shadow: 1 });
  });
});
