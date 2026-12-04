/**
 * W9b:`runPersonalStep` 的判官钩子(④ 创建与 ⑤ 闸之间):评估先于 G0;未放行(信号待决 / 读不出 / 未装配 / 报告畸形 / 抛错)的 proposed 候选(含往轮被拦的)本步不过闸、不增影响;
 * 红闸(减影响)不受影响;钩子的 halted / 丢锁照常中止。钩子是结构类型(`JudgeStepHook`),本步不 import 判决槽。
 */
import { describe, expect, it } from 'vitest';
import { RsiLockError } from '../../../src/rsi/lock-error.js';
import type { JudgeStepHook } from '../../../src/rsi/personal/candidate-ports.js';
import { runPersonalStep } from '../../../src/rsi/personal/candidate-step.js';
import { PersonalLockLost } from '../../../src/rsi/personal/stage/errors.js';
import { gateFactsNoBusy, staged, world3, type World3 } from './w3-fixture.js';

const V1B = 2;

function proposeOne(w: World3): { gateCalls: () => number } {
  let n = 0;
  w.stagedList = [staged()];
  w.gateFacts.fn = async () => {
    n++;
    return gateFactsNoBusy();
  };
  return { gateCalls: () => n };
}

const report = (over: Record<string, unknown> = {}): unknown => ({
  evaluated: 1,
  transitioned: [],
  blocked: [],
  deferred: [],
  halted: null,
  unavailable: false,
  ...over,
});

/** 钩子:把本轮新建的全部 id 报为「被拦」 */
const blockAll =
  (code = 'judge_signal_pending'): JudgeStepHook['run'] =>
  async (a) =>
    report({ blocked: a.ids.map((id) => ({ id, code })) }) as Awaited<
      ReturnType<JudgeStepHook['run']>
    >;

const onlyRecord = (w: World3): { lifecycle: string } | undefined =>
  [...w.store.records.values()][0];

describe('judge_new_candidate_evaluated_before_g0', () => {
  it('钩子在闸之前被调用,带上全部 proposed 的 id;放行时候选照常过闸进 shadow(对照)', async () => {
    const w = world3({ phase: V1B });
    const g = proposeOne(w);
    const r = await runPersonalStep(w.d);
    expect(r.created).toHaveLength(1);
    expect(w.judge.calls).toEqual([{ ids: r.created }]);
    expect(w.judge.gateCallsAtRun).toEqual([0]);
    expect(g.gateCalls()).toBe(1);
    expect(onlyRecord(w)?.lifecycle).toBe('shadow');
  });

  it('没有 proposed 候选 → 不调钩子', async () => {
    const w = world3({ phase: V1B });
    w.stagedList = [];
    await runPersonalStep(w.d);
    expect(w.judge.calls).toEqual([]);
  });
});

describe('未放行 → 新建候选本步不增影响(green 不转移;闸事实只读,照常计算以便红闸仍能收紧),不改状态,不 halt', () => {
  const cases: [string, (w: World3) => void][] = [
    ['钩子报 blocked', (w) => void (w.d.judge = { run: blockAll() })],
    ['钩子报 unavailable', (w) => void (w.judge.report = report({ unavailable: true }))],
    ['钩子抛错', (w) => void (w.judge.throws = new Error('boom'))],
    ['报告畸形(空对象)', (w) => void (w.judge.report = {})],
    ['报告畸形(blocked 里没有 id)', (w) => void (w.judge.report = report({ blocked: [{}] }))],
    [
      '报告畸形(halted 是未知字符串)',
      (w) => void (w.judge.report = report({ halted: 'whatever' })),
    ],
    ['缺钩子(未装配)', (w) => void delete w.d.judge],
  ];
  it.each(cases)('judge_unwired_blocks_promotion:%s', async (_n, setup) => {
    const w = world3({ phase: V1B });
    proposeOne(w);
    setup(w);
    const r = await runPersonalStep(w.d);
    expect(r.created).toHaveLength(1);
    expect(r.halted).toBeNull();
    expect(onlyRecord(w)?.lifecycle).toBe('proposed');
    expect(r.growthDenied).toContainEqual({ op: 'candidate_create', code: 'judge_blocked' });
    expect(w.growth.claims.filter((c) => c.cand !== null)).toEqual([]); // 没有任何 gates_passed 的 claim
  });

  it('钩子抛错记 effectsFailed(judge:run_threw),不吞;被拦的候选记 growthDenied(judge_blocked)', async () => {
    const w = world3({ phase: V1B });
    proposeOne(w);
    w.judge.throws = new Error('boom');
    const r = await runPersonalStep(w.d);
    expect(r.effectsFailed).toContain('judge:run_threw');
    expect(r.growthDenied).toContainEqual({ op: 'candidate_create', code: 'judge_blocked' });
  });
});

describe('judge_blocked_candidate_reevaluated_next_step', () => {
  it('上一步被拦、仍停在 proposed 的候选:下一步没有新建也照样先评估;仍被拦 → 仍不过闸;放行后才进 shadow', async () => {
    const w = world3({ phase: V1B });
    proposeOne(w);
    const seen: (readonly string[])[] = [];
    const block = blockAll('judge_indeterminate');
    w.d.judge = {
      run: async (a) => {
        seen.push([...a.ids]);
        return block(a);
      },
    };
    const first = await runPersonalStep(w.d);
    expect(first.created).toHaveLength(1);
    w.stagedList = [];
    const second = await runPersonalStep(w.d);
    expect(second.created).toEqual([]);
    expect(seen).toEqual([first.created, first.created]);
    expect(onlyRecord(w)?.lifecycle).toBe('proposed');
    w.d.judge = w.judge.port;
    await runPersonalStep(w.d);
    expect(onlyRecord(w)?.lifecycle).toBe('shadow');
  });
});

describe('减影响不受影响;halted / 丢锁照常中止', () => {
  it('红闸(gate_red)对被拦的新建候选照常 rejected(只拦增影响的 green)', async () => {
    const w = world3({ phase: V1B });
    w.stagedList = [staged()];
    w.gateFacts.fn = async () => gateFactsNoBusy(undefined, { tombstoned: true });
    w.d.judge = { run: blockAll() };
    const r = await runPersonalStep(w.d);
    expect(r.halted).toBeNull();
    expect(onlyRecord(w)?.lifecycle).toBe('rejected');
  });

  it('钩子报 halted(完整性)→ runPersonalStep halted 同值,不过闸', async () => {
    const w = world3({ phase: V1B });
    const g = proposeOne(w);
    w.judge.report = report({ halted: 'repo_invalid' });
    const r = await runPersonalStep(w.d);
    expect(r.halted).toBe('repo_invalid');
    expect(g.gateCalls()).toBe(0);
  });

  it('钩子抛 rsi 丢锁 → halted lock_lost', async () => {
    const w = world3({ phase: V1B });
    proposeOne(w);
    w.judge.throws = new RsiLockError('lock_lost');
    expect((await runPersonalStep(w.d)).halted).toBe('lock_lost');
  });

  it('钩子抛个人锁丢失(PersonalLockLost)→ 原样上抛,不当成钩子故障继续', async () => {
    const w = world3({ phase: V1B });
    proposeOne(w);
    const err = new PersonalLockLost();
    w.judge.throws = err;
    await expect(runPersonalStep(w.d)).rejects.toBe(err);
  });
});
