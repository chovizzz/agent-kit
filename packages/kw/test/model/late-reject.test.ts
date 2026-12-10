import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApprovalGate } from '../../src/approval/gate.js';
import { replayText } from '../../src/budget/ledger-core.js';
import { createModelPipeline } from '../../src/model/pipeline.js';
import type { ModelAdapter } from '../../src/ports/model.js';
import { makeBudgetEnv } from '../helpers/budget-env.js';
import { FAKE_DEST, allApprovals } from '../helpers/model-env.js';

/**
 * KW1h(r3 未采纳小项「adapter.call 迟到 reject」的核查结论,钉住现语义):
 * 超时后 Promise.race 已经给适配器的 promise 挂了处理器,迟到的 reject 不会成为 unhandledRejection;
 * 预留按超时结算(aborted -> timeout_full 全额),重试 / 返回值不受迟到结果影响。
 */
describe('适配器在超时之后才 reject', () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown): void => {
    unhandled.push(e);
  };
  beforeEach(() => {
    unhandled.length = 0;
    process.on('unhandledRejection', onUnhandled);
  });
  afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
  });

  it('超时先到、适配器随后 reject:返回 retryable(timeout),全额结算,无 unhandledRejection', async () => {
    const env = makeBudgetEnv({ budget: { max_concurrency: 4 } });
    const real = createApprovalGate({ approvals: allApprovals() });
    let rejectLate!: (e: Error) => void;
    let called = false;
    const adapter: ModelAdapter = {
      id: 'fake',
      bound: 'enforced',
      inputUpperBound: () => 100,
      call: () =>
        new Promise((_res, rej) => {
          called = true;
          rejectLate = rej;
        }),
    } as never;
    const pipeline = createModelPipeline({
      budget: env.gate,
      approvals: real,
      adapter,
      clock: env.clock,
      scheduler: env.sched,
      resolveDestination: () => FAKE_DEST,
      timeoutMs: 1000,
      maxAttempts: 1,
    } as never);
    const p = pipeline.call(
      { purpose: 'extract', system: '', user: 'x', max_output_tokens: 50, call_id: 'c1' },
      { buildId: 'b-1', categories: ['docs'] },
    );
    // 先等预留 / 授权走完、适配器真被调用(超时定时器此时才登记),再推进虚拟时钟
    for (let i = 0; i < 200 && !called; i++) await new Promise((res) => setImmediate(res));
    expect(called).toBe(true);
    await env.sched.advance(1500);
    const r = await p;
    expect(r).toMatchObject({ kind: 'retryable', cause: 'timeout' });
    rejectLate(new Error('late boom'));
    for (let i = 0; i < 5; i++) await new Promise((res) => setImmediate(res));
    expect(unhandled).toEqual([]);
    const settles = replayText(env.mem.readText(env.ledgerPath)).state.rows.flatMap((x) =>
      x.t === 'settle' ? [x] : [],
    );
    expect(settles).toHaveLength(1);
    expect(settles[0]).toMatchObject({ reason: 'timeout_full' });
  });
});
