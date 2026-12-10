import { describe, expect, it } from 'vitest';
import { createBudgetGate } from '../../src/budget/gate.js';
import { replayText } from '../../src/budget/ledger-core.js';
import type { LedgerPort, ReserveRequest } from '../../src/budget/types.js';
import { KwError } from '../../src/ports/errors.js';
import { BUDGET, makeBudgetEnv, tick } from '../helpers/budget-env.js';
import type { BudgetEnv } from '../helpers/budget-env.js';
import { MemFs } from '../helpers/mem-fs.js';

const rr = (id: string, o: Partial<ReserveRequest> = {}): ReserveRequest => ({
  build_id: 'b-1',
  call_id: id,
  attempt: 1,
  purpose: 'extract',
  input_upper: 10,
  output_cap: 10,
  ...o,
});
const rowsOf = (e: Pick<BudgetEnv, 'mem' | 'ledgerPath'>) =>
  replayText(e.mem.readText(e.ledgerPath)).state.rows;
const claimOf = (id: string) => ({ call_id: id, input_upper: 10, output_cap: 10 });
const reserved = async (e: BudgetEnv, id: string) => {
  const r = await e.gate.reserve(rr(id));
  if (r.kind !== 'reserved') throw new Error(`denied ${id}`);
  return r;
};

describe('KW1h #6 封口先于幂等(§7.6 优先于 §7.3)', () => {
  it('verdict 封口后,同键 reserve 不再返回 reserved,而是 denied(sealed) 并记 deny + violation', async () => {
    const e = makeBudgetEnv();
    const r = await reserved(e, 'k');
    await e.gate.settle(r, { kind: 'aborted' });
    await e.gate.verdict('b-1');
    const again = await e.gate.reserve(rr('k'));
    expect(again).toEqual({ kind: 'denied', layer: 'sealed' });
    const ts = rowsOf(e).map((x) => x.t);
    expect(ts.slice(-2)).toEqual(['deny', 'violation']);
  });
  it('新进程(新 Gate,同账本)重放后同键 reserve 同样 denied(sealed)', async () => {
    const mem = new MemFs();
    const a = makeBudgetEnv({ mem, pid: 100 });
    const r = await reserved(a, 'k');
    await a.gate.settle(r, { kind: 'aborted' });
    await a.gate.verdict('b-1');
    const b = makeBudgetEnv({ mem, pid: 101, clock: a.clock });
    expect(await b.gate.reserve(rr('k'))).toEqual({ kind: 'denied', layer: 'sealed' });
  });
});

describe('KW1h Q2 已结算 / 他进程签发的预留:幂等返回不变,但凭证不可再派发', () => {
  it('同一进程:已结算 attempt 再 reserve -> 仍返回同一预留(§7.3 幂等),其 voucher 认领 -> reused,verdict 记 double_dispatch', async () => {
    const e = makeBudgetEnv();
    const r = await reserved(e, 'k');
    expect(e.gate.claimVoucher(r.voucher, claimOf('k'))).toBe('ok');
    await e.gate.settle(r, { kind: 'aborted' });
    const again = await e.gate.reserve(rr('k'));
    expect(again.kind).toBe('reserved');
    expect(e.gate.claimVoucher((again as typeof r).voucher, claimOf('k'))).toBe('reused');
    const v = await e.gate.verdict('b-1');
    expect(v.violations).toContainEqual({ code: 'double_dispatch', count: 1 });
  });
  it('未派发即结算(如晚拒授权):结算后该 voucher 作废 -> 认领 reused', async () => {
    const e = makeBudgetEnv();
    const r = await reserved(e, 'k');
    await e.gate.settle(r, { kind: 'usage_unknown', cause: 'approval_denied_after_reserve' });
    expect(e.gate.claimVoucher(r.voucher, claimOf('k'))).toBe('reused');
  });
  it('他进程签发的未结算预留:本进程重放后 reserve 同键拿到的 voucher 不可派发(不重签新凭证)', async () => {
    const mem = new MemFs();
    const a = makeBudgetEnv({ mem, pid: 100 });
    await reserved(a, 'k'); // 进程 A 预留后崩溃,未结算
    const b = makeBudgetEnv({ mem, pid: 101, clock: a.clock });
    const rb = await b.gate.reserve(rr('k'));
    if (rb.kind !== 'reserved') throw new Error('expected reserved');
    expect(b.gate.claimVoucher(rb.voucher, claimOf('k'))).toBe('reused');
  });
});

describe('KW1h #7 并发准入:严格 FIFO,now 在锁内读,只吞 E_LEDGER_BUSY', () => {
  it('max_concurrency=1:B、C 先排队,A 结算落账的瞬间到达的 D 不得插队 -> 顺序 B,C,D', async () => {
    const e = makeBudgetEnv({ budget: { max_concurrency: 1 } });
    // 确定性交错:A 的结算事务一结束(wake 之前),同步发起 D 的 reserve
    let onSettled: (() => void) | null = null;
    const lw: LedgerPort = {
      ...e.ledger,
      withLock: async (f) => {
        const out = await e.ledger.withLock(f);
        const go = onSettled;
        onSettled = null;
        go?.();
        return out;
      },
    };
    const gate = createBudgetGate({
      ledger: lw,
      clock: e.clock,
      budget: { ...BUDGET, max_concurrency: 1 },
      timeoutMs: 120_000,
      corpus: 'fixture',
      adapterBound: 'enforced',
      scheduler: e.sched,
    });
    const first = await gate.reserve(rr('A'));
    if (first.kind !== 'reserved') throw new Error('denied A');
    const order: string[] = [];
    const run = (id: string): Promise<void> =>
      gate.reserve(rr(id)).then(async (r) => {
        if (r.kind !== 'reserved') throw new Error(`denied ${id}`);
        order.push(id);
        await gate.settle(r, { kind: 'aborted' });
      });
    const pb = run('B');
    await tick();
    await tick();
    const pc = run('C');
    await tick();
    await tick();
    let pd: Promise<void> = Promise.resolve();
    onSettled = () => {
      pd = run('D');
    };
    await gate.settle(first, { kind: 'aborted' });
    await Promise.all([pb, pc, pd]);
    expect(order).toEqual(['B', 'C', 'D']);
  });
  it('判 busy 与登记等待之间有预留结算:不丢通知,B 不等超时即获准(G-ADMIT-FREED)', async () => {
    const e = makeBudgetEnv({ budget: { max_concurrency: 1 } });
    let armed = false;
    let hook: (() => Promise<void>) | null = null;
    const lw: LedgerPort = {
      ...e.ledger,
      withLock: async (f) => {
        const out = await e.ledger.withLock(f);
        if (armed && hook) {
          armed = false;
          await hook(); // B 的判定(busy)已出结果、尚未登记等待:此刻 A 结算(wake 时无人登记)
        }
        return out;
      },
    };
    const gate = createBudgetGate({
      ledger: lw,
      clock: e.clock,
      budget: { ...BUDGET, max_concurrency: 1 },
      timeoutMs: 120_000,
      corpus: 'fixture',
      adapterBound: 'enforced',
      scheduler: e.sched,
    });
    const a = await gate.reserve(rr('A'));
    if (a.kind !== 'reserved') throw new Error('denied A');
    hook = () => gate.settle(a, { kind: 'aborted' });
    armed = true;
    let got: string | undefined;
    const pb = gate.reserve(rr('B')).then((r) => {
      got = r.kind;
    });
    for (let i = 0; i < 20; i++) await tick(); // 不推进虚拟时钟:超时路径不会触发
    expect(got).toBe('reserved');
    await pb;
    expect(rowsOf(e).filter((x) => x.t === 'deny')).toHaveLength(0);
  });
  it('now 在持锁后才读:锁等待期间跨午夜,预留的 day / deadline 以持锁时刻为准', async () => {
    const e = makeBudgetEnv();
    e.clock.set('2026-06-01T23:59:59Z');
    const slow: LedgerPort = {
      ...e.ledger,
      withLock: (f) =>
        e.ledger.withLock((tx) => {
          e.clock.advance(2000); // 模拟拿锁前等了 2 秒,跨过午夜
          return f(tx);
        }),
    };
    const gate = createBudgetGate({
      ledger: slow,
      clock: e.clock,
      budget: BUDGET,
      timeoutMs: 120_000,
      corpus: 'fixture',
      adapterBound: 'enforced',
      scheduler: e.sched,
    });
    const r = await gate.reserve(rr('k'));
    expect(r.kind).toBe('reserved');
    const row = rowsOf(e).find((x) => x.t === 'reserve');
    expect(row).toMatchObject({ day: '2026-06-02', deadline: '2026-06-02T00:02:01.000Z' });
  });
  it('等待超时后的最后一次核对:E_LEDGER_CORRUPT 上抛,不被吞成 deny(concurrency)', async () => {
    const e = makeBudgetEnv({ budget: { max_concurrency: 1 } });
    await reserved(e, 'A');
    let boom = false;
    const flaky: LedgerPort = {
      ...e.ledger,
      withLock: (f) => {
        if (boom) {
          boom = false; // 只让「超时后的最后核对」这一次失败;之后的写入正常,这样吞错会表现为记 deny(concurrency)
          throw new KwError('E_LEDGER_CORRUPT', { reason: 'test' });
        }
        return e.ledger.withLock(f);
      },
    };
    const gate = createBudgetGate({
      ledger: flaky,
      clock: e.clock,
      budget: { ...BUDGET, max_concurrency: 1 },
      timeoutMs: 1000,
      corpus: 'fixture',
      adapterBound: 'enforced',
      scheduler: e.sched,
    });
    const pb = gate.reserve(rr('B'));
    const settled = pb.then(
      (v) => ({ ok: v }),
      (err: unknown) => ({ err }),
    );
    await tick();
    boom = true;
    await e.sched.advance(1500);
    const out = await settled;
    expect('err' in out && (out.err as KwError).code).toBe('E_LEDGER_CORRUPT');
    expect(rowsOf(e).filter((x) => x.t === 'deny')).toHaveLength(0);
  });
});
