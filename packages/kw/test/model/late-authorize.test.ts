import { describe, expect, it } from 'vitest';
import { createApprovalGate } from '../../src/approval/gate.js';
import { FakeModelAdapter } from '../../src/adapters/fake.js';
import { replayText } from '../../src/budget/ledger-core.js';
import { createModelPipeline } from '../../src/model/pipeline.js';
import type { Destination } from '../../src/ports/model.js';
import { FAKE_DEST, allApprovals, scriptOf } from '../helpers/model-env.js';
import { makeBudgetEnv } from '../helpers/budget-env.js';

/** KW1h Q7:授权在 reserve 之后、实际发送前签;晚拒 -> 不发送、预留全额结算、denied(approval)、不进入重试。 */
function world(flip: 'dest' | 'clock' | 'none' | 'transient') {
  const env = makeBudgetEnv({ budget: { max_concurrency: 4 } });
  const real = createApprovalGate({ approvals: allApprovals() });
  const dest: { current: Destination } = { current: FAKE_DEST };
  let checks = 0;
  let resolves = 0;
  const approvals = {
    check: (...a: Parameters<typeof real.check>) => {
      checks++;
      const r = real.check(...a);
      // 预检通过之后、reserve 之后的 authorize 才看到变化
      if (flip === 'dest') dest.current = { ...FAKE_DEST, account: 'moved' };
      if (flip === 'clock') env.clock.set('2028-01-01T00:00:00Z');
      return r;
    },
    authorize: (...a: Parameters<typeof real.authorize>) => real.authorize(...a),
  };
  const adapter = new FakeModelAdapter({
    script: scriptOf({ ok: { text: '{}' } }),
    verifier: real,
    vouchers: {
      claim: (v: never, x: never) =>
        (env.gate as never as { claimVoucher: (a: unknown, b: unknown) => 'ok' }).claimVoucher(
          v,
          x,
        ),
    },
  } as never);
  const pipeline = createModelPipeline({
    budget: env.gate,
    approvals,
    adapter,
    clock: env.clock,
    scheduler: env.sched,
    // transient:只有第 2 次取目的地(= 第 1 次尝试 reserve 之后的 authorize)看到变化;其后的预检全部通过
    resolveDestination: () =>
      flip === 'transient'
        ? ++resolves === 2
          ? { ...FAKE_DEST, account: 'moved' }
          : FAKE_DEST
        : dest.current,
    timeoutMs: 120_000,
    maxAttempts: 3,
  } as never);
  const call = () =>
    pipeline.call(
      {
        purpose: 'extract',
        system: '',
        user: 'x'.repeat(100),
        max_output_tokens: 50,
        call_id: 'c1',
      },
      { buildId: 'b-1', categories: ['docs'] },
    );
  const rows = () => replayText(env.mem.readText(env.ledgerPath)).state.rows;
  return { env, adapter, call, rows, checks: () => checks };
}

describe('Q7 晚拒:reserve 之后的 authorize 失败', () => {
  it('目的地在预检后变化 -> denied(approval);零发送;账本 reserve + 全额 settle(unknown_full);不重试', async () => {
    const w = world('dest');
    expect(await w.call()).toEqual({ kind: 'denied', layer: 'approval' });
    expect(w.adapter.calls).toBe(0);
    const rows = w.rows();
    const reserves = rows.filter((r) => r.t === 'reserve');
    const settles = rows.flatMap((r) => (r.t === 'settle' ? [r] : []));
    expect(reserves).toHaveLength(1); // 不重试
    expect(settles).toHaveLength(1);
    expect(settles[0]).toMatchObject({ reason: 'unknown_full', charged: 150 });
  });
  it('预检后时钟越过审批有效期 -> 同样晚拒(authorize 取的是 reserve 之后的现时)', async () => {
    const w = world('clock');
    expect(await w.call()).toEqual({ kind: 'denied', layer: 'approval' });
    expect(w.adapter.calls).toBe(0);
    expect(w.rows().filter((r) => r.t === 'settle')).toHaveLength(1);
  });
  it('晚拒后不进入重试:即使下一次尝试的预检会通过(目的地只在 authorize 时变化一次)', async () => {
    const w = world('transient');
    expect(await w.call()).toEqual({ kind: 'denied', layer: 'approval' });
    expect(w.adapter.calls).toBe(0);
    expect(w.checks()).toBe(1); // 只预检过一次:没有第 2 次尝试
    const rows = w.rows();
    expect(rows.filter((r) => r.t === 'reserve')).toHaveLength(1);
    expect(rows.flatMap((r) => (r.t === 'settle' ? [r] : []))).toMatchObject([
      { reason: 'unknown_full', charged: 150 },
    ]);
  });
  it('对照:无变化 -> 正常发送,账本一次 reserve', async () => {
    const w = world('none');
    const r = await w.call();
    expect(r).toMatchObject({ kind: 'ok' });
    // 结果带「实际签发的目的地」:缓存写入端按它派生键,不在写时重新现取
    expect(r).toMatchObject({ sent_to: FAKE_DEST });
    expect(w.adapter.calls).toBe(1);
  });
  it('预检仍在:预检即拒时零落账(不烧预算)', async () => {
    const env = makeBudgetEnv();
    const real = createApprovalGate({ approvals: [] });
    const adapter = new FakeModelAdapter({
      script: scriptOf({ ok: { text: '{}' } }),
      verifier: real,
    } as never);
    const pipeline = createModelPipeline({
      budget: env.gate,
      approvals: real,
      adapter,
      clock: env.clock,
      scheduler: env.sched,
      resolveDestination: () => FAKE_DEST,
      timeoutMs: 1000,
      maxAttempts: 3,
    });
    const r = await pipeline.call(
      { purpose: 'extract', system: '', user: 'x', max_output_tokens: 5, call_id: 'c' },
      { buildId: 'b-1', categories: ['docs'] },
    );
    expect(r).toEqual({ kind: 'denied', layer: 'approval' });
    expect(env.mem.exists(env.ledgerPath) ? env.mem.readText(env.ledgerPath) : '').toBe('');
  });
});
