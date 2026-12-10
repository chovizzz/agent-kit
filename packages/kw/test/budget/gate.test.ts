import { describe, expect, it } from 'vitest';
import { createBudgetGate } from '../../src/budget/gate.js';
import { createMemoryLedger } from '../../src/budget/ledger.js';
import { replayText } from '../../src/budget/ledger-core.js';
import type { LedgerPort, ReserveRequest } from '../../src/budget/types.js';
import { KwError } from '../../src/ports/errors.js';
import {
  BUDGET,
  ManualClock,
  ManualScheduler,
  makeBudgetEnv,
  tick,
} from '../helpers/budget-env.js';
import { MemFs } from '../helpers/mem-fs.js';
import { OK_TEXT, makeModelEnv, scriptOf } from '../helpers/model-env.js';
import { codeOf } from '../helpers/pipe.js';

let seqNo = 0;
const rr = (n: number, o: Partial<ReserveRequest> = {}): ReserveRequest => ({
  build_id: 'b-1',
  call_id: `c-${n}-${seqNo++}`,
  attempt: 1,
  purpose: 'extract',
  input_upper: n - 100,
  output_cap: 100,
  ...o,
});
const rows = (e: { mem: MemFs; ledgerPath: string }) =>
  replayText(e.mem.readText(e.ledgerPath)).state.rows;
const reserveRows = (e: { mem: MemFs; ledgerPath: string }) =>
  rows(e).filter((r) => r.t === 'reserve');
const settleRows = (e: { mem: MemFs; ledgerPath: string }) =>
  rows(e).flatMap((r) => (r.t === 'settle' ? [r] : []));

const OK = scriptOf({
  ok: { text: OK_TEXT, usage: { kind: 'exact', input_tokens: 10, output_tokens: 5 } },
});

describe('T7.1 原子预留:两个并发调用各需 800,build_max=1000', () => {
  it('恰有一个预留成功,另一个 Denied(build),适配器只被调用一次', async () => {
    // 第一个调用在适配器里被 hold 住(尚未结算),第二个预留时它仍占着 800
    let release!: () => void;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    const e = makeModelEnv({
      script: scriptOf({
        delay_ms: 1,
        ok: { text: OK_TEXT, usage: { kind: 'exact', input_tokens: 10, output_tokens: 5 } },
      }),
      budget: { build_max_tokens: 1000 },
      hold,
    });
    const pa = e.call('x'.repeat(700));
    const pb = e.call('y'.repeat(700));
    await tick();
    await tick();
    release();
    const [a, b] = await Promise.all([pa, pb]);
    const kinds = [a.kind, b.kind].sort();
    expect(kinds).toEqual(['denied', 'ok']);
    const denied = [a, b].find((r) => r.kind === 'denied');
    expect(denied).toEqual({ kind: 'denied', layer: 'build' });
    expect(e.adapter.calls).toBe(1);
    expect(reserveRows(e)).toHaveLength(1);
    expect(rows(e).filter((r) => r.t === 'deny')).toHaveLength(1);
    // 预留先于调用落账(fsync):账本里先有 reserve 行,再有 settle
    const ts = rows(e).map((r) => r.t);
    expect(ts[0]).toBe('reserve');
    expect(ts.indexOf('reserve')).toBeLessThan(ts.indexOf('settle'));
  });
  it('网关层:并发预留同样只成功一个(不经 Pipeline)', async () => {
    const e = makeBudgetEnv({ budget: { build_max_tokens: 1000 } });
    const res = await Promise.all([e.gate.reserve(rr(800)), e.gate.reserve(rr(800))]);
    expect(res.filter((r) => r.kind !== 'denied')).toHaveLength(1);
    expect(res.find((r) => r.kind === 'denied')).toEqual({ kind: 'denied', layer: 'build' });
  });
});

describe('T7.2 超时不释放', () => {
  it('hang -> 超时:charged=reserved(timeout_full);紧接着同量级预留被拒', async () => {
    const e = makeModelEnv({
      script: scriptOf({ hang: true }),
      budget: { build_max_tokens: 1000 },
      maxAttempts: 1,
    });
    const p = e.call('x'.repeat(700));
    await tick();
    await tick();
    await e.sched.advance(120_000);
    const r = await p;
    expect(r).toMatchObject({ kind: 'retryable', cause: 'timeout' });
    const s = settleRows(e);
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ charged: 800, reason: 'timeout_full' });
    expect(await e.gate.reserve(rr(800, { call_id: 'next' }))).toEqual({
      kind: 'denied',
      layer: 'build',
    });
  });
});

describe('T7.3 重试计入', () => {
  it('retryable 连续 3 次、max_attempts=3、预算只够 2 次:第 3 次预留被拒;总计量 = 2 次预留', async () => {
    const e = makeModelEnv({
      script: scriptOf({ retryable: { cause: 'server_error' } }),
      budget: { build_max_tokens: 1700 },
      maxAttempts: 3,
    });
    const r = await e.call('x'.repeat(700), { id: 'same-call' });
    expect(r).toEqual({ kind: 'denied', layer: 'build' });
    expect(e.adapter.calls).toBe(2);
    const rs = reserveRows(e);
    expect(rs).toHaveLength(2);
    expect(rs.map((x) => (x.t === 'reserve' ? x.attempt : 0))).toEqual([1, 2]);
    expect(rs.every((x) => x.t === 'reserve' && x.call_id === 'same-call')).toBe(true);
    const usage = await e.gate.usage('b-1');
    expect(usage.build_charged).toBe(1600);
    const v = await e.gate.verdict('b-1');
    expect(v.ok).toBe(false);
    expect(v.violations.map((x) => x.code)).toContain('denied_phase');
  });
});

describe('T7.4 超额检测', () => {
  it('fake 报告 usage > 预留:settle.reason=overrun;verdict ∋ overrun', async () => {
    const e = makeModelEnv({
      script: scriptOf({
        ok: { text: OK_TEXT, usage: { kind: 'exact', input_tokens: 900, output_tokens: 200 } },
      }),
    });
    const r = await e.call('x'.repeat(700));
    expect(r.kind).toBe('ok');
    expect(settleRows(e)[0]).toMatchObject({ reason: 'overrun', charged: 1100 });
    const v = await e.gate.verdict('b-1');
    expect(v.ok).toBe(false);
    expect(v.violations.map((x) => x.code)).toContain('overrun');
  });
  it('分项超额:合计未超预留,但输出超过 output_cap -> over_cap_component', async () => {
    const e = makeModelEnv({
      // 预留 = 700 + 100;实际 in=100,out=300(合计 400 <= 800,但 out > output_cap=100)
      script: scriptOf({
        ok: { text: OK_TEXT, usage: { kind: 'exact', input_tokens: 100, output_tokens: 300 } },
      }),
    });
    await e.call('x'.repeat(700));
    expect(settleRows(e)[0]).toMatchObject({ reason: 'exact', charged: 400 });
    const v = await e.gate.verdict('b-1');
    expect(v.violations.map((x) => x.code)).toContain('over_cap_component');
    expect(v.violations.map((x) => x.code)).not.toContain('overrun');
  });
  it('正向对照:精确用量在预留内 -> exact,verdict ok', async () => {
    const e = makeModelEnv({ script: OK });
    await e.call('x'.repeat(700));
    expect(settleRows(e)[0]).toMatchObject({ reason: 'exact', charged: 15 });
    expect(await e.gate.verdict('b-1')).toEqual({ ok: true, violations: [] });
  });
});

describe('T7.5 跨进程账本', () => {
  it('两个「进程」共享 data_dir,每日上限只够其一:第二个 Denied(daily),合计 charged ≤ daily_max', async () => {
    const mem = new MemFs();
    const clock = new ManualClock();
    const a = makeBudgetEnv({
      mem,
      clock,
      pid: 100,
      budget: { daily_max_tokens: 1000, build_max_tokens: 1000 },
    });
    const b = makeBudgetEnv({
      mem,
      clock,
      pid: 200,
      budget: { daily_max_tokens: 1000, build_max_tokens: 1000 },
    });
    const ra = await a.gate.reserve(rr(600, { build_id: 'b-A' }));
    const rb = await b.gate.reserve(rr(600, { build_id: 'b-B' }));
    expect('tokens' in ra).toBe(true);
    expect(rb).toEqual({ kind: 'denied', layer: 'daily' });
  });

  it('锁的见证:A 持锁并停在落账前,B 必须等到 A 完成(去掉锁则两个都成功而变红)', async () => {
    const mem = new MemFs();
    const clock = new ManualClock();
    const budget = { daily_max_tokens: 1000, build_max_tokens: 1000 };
    let release!: () => void;
    const gateP = new Promise<void>((r) => {
      release = r;
    });
    let reached!: () => void;
    const reachedP = new Promise<void>((r) => {
      reached = r;
    });
    const a = makeBudgetEnv({ mem, clock, pid: 100, budget });
    const b = makeBudgetEnv({ mem, clock, pid: 200, budget, onLockSleep: () => release() });
    let paused = false;
    a.rec.setHook(async (ev) => {
      if (!paused && ev.phase === 'before' && ev.op === 'open' && ev.path === a.ledgerPath) {
        paused = true;
        reached();
        await gateP;
      }
    });
    const pA = a.gate.reserve(rr(600, { build_id: 'b-A' }));
    await reachedP;
    const pB = b.gate.reserve(rr(600, { build_id: 'b-B' }));
    void pB.then(() => release()); // 防止无锁变体死锁
    const [ra, rb] = await Promise.all([pA, pB]);
    expect('tokens' in ra).toBe(true);
    expect(rb).toEqual({ kind: 'denied', layer: 'daily' });
    const total = reserveRows(a).reduce((n, r) => n + (r.t === 'reserve' ? r.tokens : 0), 0);
    expect(total).toBeLessThanOrEqual(1000);
  });

  it('锁等待超时 -> Denied(ledger):fail-closed,宁可不调用', async () => {
    const mem = new MemFs();
    const clock = new ManualClock();
    const a = makeBudgetEnv({ mem, clock, pid: 100 });
    const b = makeBudgetEnv({ mem, clock, pid: 200 });
    let release!: () => void;
    const gateP = new Promise<void>((r) => {
      release = r;
    });
    let reached!: () => void;
    const reachedP = new Promise<void>((r) => {
      reached = r;
    });
    let paused = false;
    a.rec.setHook(async (ev) => {
      if (!paused && ev.phase === 'before' && ev.op === 'open' && ev.path === a.ledgerPath) {
        paused = true;
        reached();
        await gateP;
      }
    });
    const pA = a.gate.reserve(rr(100, { build_id: 'b-A' }));
    await reachedP;
    const rb = await b.gate.reserve(rr(100, { build_id: 'b-B' })); // B 的虚拟 sleep 推进时钟直到 10s 超时
    expect(rb).toEqual({ kind: 'denied', layer: 'ledger' });
    release();
    await pA;
  });
});

describe('T7.6 崩溃遗留全额计入', () => {
  it('reserve 后 settle 前「被杀」;重启后遗留预留仍占额度;unsettled 只在所属构建判违规', async () => {
    const mem = new MemFs();
    const clock = new ManualClock();
    const budget = { daily_max_tokens: 1000, build_max_tokens: 1000 };
    const first = makeBudgetEnv({ mem, clock, pid: 100, budget });
    const r1 = await first.gate.reserve(rr(600, { build_id: 'b-dead', call_id: 'c1' }));
    expect('tokens' in r1).toBe(true);
    // 重启:全新的 gate 实例(不同 pid),没有进程内状态
    const second = makeBudgetEnv({ mem, clock, pid: 101, budget });
    expect(await second.gate.reserve(rr(500, { build_id: 'b-new', call_id: 'c2' }))).toEqual({
      kind: 'denied',
      layer: 'daily',
    });
    const ok = await second.gate.reserve(rr(300, { build_id: 'b-ok', call_id: 'c3' }));
    expect('tokens' in ok).toBe(true);
    if (!('tokens' in ok)) throw new Error('unreachable');
    await second.gate.settle(ok, {
      kind: 'ok',
      text: '',
      usage: { kind: 'exact', input_tokens: 10, output_tokens: 5 },
    });
    expect(await second.gate.verdict('b-ok')).toEqual({ ok: true, violations: [] });
    const dead = await second.gate.verdict('b-dead');
    expect(dead.ok).toBe(false);
    expect(dead.violations).toContainEqual({ code: 'unsettled', count: 1 });
  });
});

describe('T7.7 日归属与时钟回拨', () => {
  it('预留于 23:59、结算于 00:01:额度记在 23:59 所属日;00:01 的新预留算新一天', async () => {
    const clock = new ManualClock(Date.parse('2026-06-01T23:59:00Z'));
    const e = makeBudgetEnv({ clock, budget: { daily_max_tokens: 1000, build_max_tokens: 5000 } });
    const r = await e.gate.reserve(rr(800, { call_id: 'late' }));
    if (!('tokens' in r)) throw new Error('denied');
    expect(r.day).toBe('2026-06-01');
    clock.advance(2 * 60_000);
    await e.gate.settle(r, {
      kind: 'ok',
      text: '',
      usage: { kind: 'exact', input_tokens: 700, output_tokens: 50 },
    });
    const next = await e.gate.reserve(rr(800, { call_id: 'next-day' }));
    expect('tokens' in next && next.day).toBe('2026-06-02');
    const u = await e.gate.usage('b-1');
    expect(u.day).toBe('2026-06-02');
    expect(u.day_charged).toBe(800);
    const reserveDays = reserveRows(e).map((x) => (x.t === 'reserve' ? x.day : ''));
    expect(reserveDays).toEqual(['2026-06-01', '2026-06-02']);
  });
  it('时钟回拨不重置额度:day = max(本地日, 账本末次日)', async () => {
    const clock = new ManualClock(Date.parse('2026-06-02T10:00:00Z'));
    const e = makeBudgetEnv({ clock, budget: { daily_max_tokens: 1000, build_max_tokens: 5000 } });
    const r = await e.gate.reserve(rr(800, { call_id: 'd2' }));
    expect('tokens' in r).toBe(true);
    clock.set('2026-06-01T10:00:00Z'); // 回拨一天
    const again = await e.gate.reserve(rr(800, { call_id: 'rolled-back' }));
    expect(again).toEqual({ kind: 'denied', layer: 'daily' });
  });
});

describe('T7.8 保守记账与无上界适配器', () => {
  it('usage_unknown:按预留全额结算(unknown_full)', async () => {
    const e = makeModelEnv({ script: scriptOf({ usage_unknown: { text: OK_TEXT } }) });
    const r = await e.call('x'.repeat(700));
    expect(r.kind).toBe('usage_unknown');
    expect(settleRows(e)[0]).toMatchObject({ charged: 800, reason: 'unknown_full' });
  });
  it('bound:none + 真语料 -> E_ADAPTER_NO_BOUND(退出码 3);夹具语料允许(实验用途)', async () => {
    const real = makeBudgetEnv({ corpus: 'real', bound: 'none' });
    let err: unknown;
    try {
      await real.gate.reserve(rr(100));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(KwError);
    expect((err as KwError).code).toBe('E_ADAPTER_NO_BOUND');
    expect((err as KwError).exitCode).toBe(3);
    const fx = makeBudgetEnv({ corpus: 'fixture', bound: 'none' });
    expect('tokens' in (await fx.gate.reserve(rr(100)))).toBe(true);
  });
});

describe('T7.9 voucher 单次消费', () => {
  it('(a) 裸适配器无 voucher:protocol_error no_voucher,未发送', async () => {
    const e = makeModelEnv({ script: OK });
    const bare = await e.adapter.call(
      { purpose: 'extract', system: '', user: 'u', max_output_tokens: 1, call_id: 'c' } as never,
      new AbortController().signal,
    );
    expect(bare).toMatchObject({ kind: 'protocol_error', code: 'no_voucher' });
    expect(e.adapter.calls).toBe(0);
  });
  it('(b) 同一 voucher 消费两次:voucher_reused + violation(double_dispatch) -> 否决发布', async () => {
    const e = makeModelEnv({ script: OK });
    const r = await e.gate.reserve(rr(300, { call_id: 'once' }));
    if (!('tokens' in r)) throw new Error('denied');
    // 幂等 reserve:同一预留拿到同一 voucher(消费状态共享)
    const again = await e.gate.reserve(rr(300, { call_id: 'once' }));
    expect('voucher' in again && again.voucher === r.voucher).toBe(true);
    expect(r.voucher.consume()).toBe('ok');
    expect(r.voucher.consume()).toBe('reused');
    await e.gate.settle(r, { kind: 'aborted' });
    const v = await e.gate.verdict('b-1');
    expect(v.ok).toBe(false);
    expect(v.violations).toContainEqual({ code: 'double_dispatch', count: 1 });
  });
});

describe('T7.10 账本校验', () => {
  it('哈希链被改:reserve 抛 E_LEDGER_CORRUPT(退出码 4),零调用', async () => {
    const e = makeModelEnv({ script: OK });
    await e.call('x'.repeat(100));
    const calls = e.adapter.calls;
    const lines = e.mem.readText(e.ledgerPath).split('\n');
    const row = JSON.parse(lines[0] as string) as Record<string, unknown>;
    row['tokens'] = 1;
    lines[0] = JSON.stringify(Object.fromEntries(Object.entries(row).sort()));
    e.mem.overwrite(e.ledgerPath, lines.join('\n'));
    let err: unknown;
    try {
      await e.call('y'.repeat(100));
    } catch (x) {
      err = x;
    }
    expect((err as KwError).code).toBe('E_LEDGER_CORRUPT');
    expect((err as KwError).exitCode).toBe(4);
    expect(e.adapter.calls).toBe(calls);
    const v = await e.gate.verdict('b-1');
    expect(v).toEqual({ ok: false, violations: [{ code: 'ledger_error', count: 1 }] });
  });
  it('撕裂末行:按 §7.4 修复后继续;已确认 reserve 不丢', async () => {
    const e = makeModelEnv({ script: OK });
    await e.call('x'.repeat(100));
    const before = rows(e).length;
    e.mem.overwrite(e.ledgerPath, e.mem.readText(e.ledgerPath) + '{"seq":99,"pre');
    const r = await e.call('z'.repeat(100));
    expect(r.kind).toBe('ok');
    expect(rows(e).length).toBeGreaterThan(before);
    expect(rows(e).filter((x) => x.t === 'reserve')).toHaveLength(2);
    expect(
      e.mem.list('/home/u/.kw/demo/ledger').some((n) => n.startsWith('usage.jsonl.torn-')),
    ).toBe(true);
  });
});

describe('T7.12 非抽取阶段的拒绝同样否决发布', () => {
  it.each(['verify', 'curate'] as const)(
    '%s 阶段预算被拒 -> verdict 含 denied_phase,ok=false',
    async (purpose) => {
      const e = makeModelEnv({
        script: OK,
        budget: { build_max_tokens: 500, call_max_tokens: 400 },
      });
      const r = await e.call('x'.repeat(700), { purpose });
      expect(r).toEqual({ kind: 'denied', layer: 'call' });
      expect(e.adapter.calls).toBe(0);
      const v = await e.gate.verdict('b-1');
      expect(v.ok).toBe(false);
      expect(v.violations.map((x) => x.code)).toContain('denied_phase');
    },
  );
});

describe('封口(§7.6)与幂等', () => {
  it('verdict 写入封口行;封口后任何 reserve 一律 Denied(sealed) 并记 violation', async () => {
    const e = makeBudgetEnv();
    expect(await e.gate.verdict('b-1')).toEqual({ ok: true, violations: [] });
    expect(await e.gate.reserve(rr(100))).toEqual({ kind: 'denied', layer: 'sealed' });
    const types = rows(e).map((r) => r.t);
    expect(types).toContain('build_close');
    expect(types).toContain('violation');
    // 再次 verdict 不重复封口,但结果反映后来的违规
    const again = await e.gate.verdict('b-1');
    expect(again.ok).toBe(false);
    expect(rows(e).filter((r) => r.t === 'build_close')).toHaveLength(1);
  });
  it('封口时有在途(未结算)预留 -> unsettled', async () => {
    const e = makeBudgetEnv();
    await e.gate.reserve(rr(100, { call_id: 'inflight' }));
    const v = await e.gate.verdict('b-1');
    expect(v.violations).toContainEqual({ code: 'unsettled', count: 1 });
  });
  it('重复 settle:内容相同无操作;不同 -> E_LEDGER_CONFLICT', async () => {
    const e = makeBudgetEnv();
    const r = await e.gate.reserve(rr(300, { call_id: 'idem' }));
    if (!('tokens' in r)) throw new Error('denied');
    const out = {
      kind: 'ok',
      text: '',
      usage: { kind: 'exact', input_tokens: 10, output_tokens: 5 },
    } as const;
    await e.gate.settle(r, out);
    const n = rows(e).length;
    await e.gate.settle(r, out);
    expect(rows(e)).toHaveLength(n);
    expect(
      await codeOf(
        e.gate.settle(r, {
          kind: 'ok',
          text: '',
          usage: { kind: 'exact', input_tokens: 99, output_tokens: 5 },
        }),
      ),
    ).toBe('E_LEDGER_CONFLICT');
  });
  it('重复 reserve(同 build/call/attempt):返回原预留,账本不增行', async () => {
    const e = makeBudgetEnv();
    const a = await e.gate.reserve(rr(300, { call_id: 'same' }));
    const n = rows(e).length;
    const b = await e.gate.reserve(rr(300, { call_id: 'same' }));
    expect(rows(e)).toHaveLength(n);
    expect(b).toEqual(a);
  });
});

describe('并发饱和 = 排队,不是违规(§7.3)', () => {
  it('max_concurrency=1:第二个调用 FIFO 排队,第一个结算后继续,最终都成功且无 deny', async () => {
    const e = makeModelEnv({
      script: scriptOf({ hang: true }, { ok: { text: OK_TEXT } }),
      budget: { max_concurrency: 1 },
      maxAttempts: 2,
    });
    const p1 = e.call('a'.repeat(100), { id: 'c1' });
    await tick();
    await tick();
    const p2 = e.call('b'.repeat(100), { id: 'c2' });
    await tick();
    await tick();
    expect(reserveRows(e)).toHaveLength(1); // 第二个在排队
    await e.sched.advance(120_000); // 第一个超时 -> 结算 -> 唤醒第二个
    const r2 = await p2;
    expect(r2.kind).toBe('ok');
    expect(rows(e).filter((r) => r.t === 'deny')).toHaveLength(0);
    await p1; // 第一个超时后重试(attempt 2)得到 ok 步
  });
  it('等待超时才 Denied(concurrency),并记 deny 行(计入 denied_phase)', async () => {
    const mem = new MemFs();
    const clock = new ManualClock();
    const a = makeBudgetEnv({
      mem,
      clock,
      pid: 100,
      budget: { max_concurrency: 1 },
      timeoutMs: 600_000,
    });
    const b = makeBudgetEnv({
      mem,
      clock,
      pid: 200,
      budget: { max_concurrency: 1 },
      timeoutMs: 1_000,
    });
    expect(
      'tokens' in (await a.gate.reserve(rr(100, { build_id: 'b-A', call_id: 'occupy' }))),
    ).toBe(true);
    const pb = b.gate.reserve(rr(100, { build_id: 'b-B', call_id: 'wait' }));
    await tick();
    await b.sched.advance(1_000);
    expect(await pb).toEqual({ kind: 'denied', layer: 'concurrency' });
    const v = await b.gate.verdict('b-B');
    expect(v.violations.map((x) => x.code)).toContain('denied_phase');
  });
});

describe('verdict 落账期间新到的旁路上报不丢(M-VERDICT-PENDING-DELTA/1)', () => {
  it('落账 double_dispatch 的 append 期间又到一次 reportBypass -> 第二次 verdict 累计 2(而非 1)', async () => {
    const clock = new ManualClock();
    const inner = createMemoryLedger(clock);
    let injected = false;
    const ref: { gate?: ReturnType<typeof createBudgetGate> } = {};
    const ledger: LedgerPort = {
      withLock: (fn) =>
        inner.withLock((tx) =>
          fn({
            replay: () => tx.replay(),
            append: async (e) => {
              await tx.append(e);
              if (e.t === 'violation' && e.code === 'double_dispatch' && !injected) {
                injected = true;
                ref.gate?.reportBypass('b-1'); // 落账期间新到的上报
              }
            },
          }),
        ),
    };
    const gate = createBudgetGate({
      ledger,
      clock,
      budget: BUDGET,
      timeoutMs: 120_000,
      corpus: 'fixture',
      adapterBound: 'enforced',
      scheduler: new ManualScheduler(clock),
    });
    ref.gate = gate;
    gate.reportBypass('b-1');
    const v1 = await gate.verdict('b-1');
    expect(injected).toBe(true);
    expect(v1.violations).toContainEqual({ code: 'double_dispatch', count: 1 });
    const v2 = await gate.verdict('b-1');
    expect(v2.violations).toContainEqual({ code: 'double_dispatch', count: 2 });
    const dd = replayText(inner.text()).state.rows.flatMap((r) =>
      r.t === 'violation' && r.code === 'double_dispatch' ? [r.count] : [],
    );
    expect(dd).toEqual([1, 1]);
  });
});

describe('reserve 请求自带非有限数:拒绝而非落非法行(M-LEDGER-NAN-GUARD)', () => {
  it.each([
    ['input_upper NaN', { input_upper: Number.NaN, output_cap: 10 }],
    ['output_cap NaN', { input_upper: 10, output_cap: Number.NaN }],
  ])('%s -> denied(call);账本零 reserve 行,有 deny(call) 行', async (_n, patch) => {
    const e = makeBudgetEnv();
    const r = await e.gate.reserve(rr(100, patch));
    expect(r).toEqual({ kind: 'denied', layer: 'call' });
    const all = rows(e);
    expect(all.filter((x) => x.t === 'reserve')).toHaveLength(0);
    expect(all.filter((x) => x.t === 'deny')).toMatchObject([{ layer: 'call' }]);
  });
});
