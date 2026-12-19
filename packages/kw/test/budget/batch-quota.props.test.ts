import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { quotaCharged } from '../../src/budget/accounting.js';
import { createBudgetGate } from '../../src/budget/gate.js';
import type { BudgetGate } from '../../src/budget/gate.js';
import { createMemoryLedger } from '../../src/budget/ledger.js';
import type { MemoryLedger } from '../../src/budget/ledger.js';
import { replayText } from '../../src/budget/ledger-core.js';
import { quotaOfBuildId, realBuildId } from '../../src/budget/quota-id.js';
import { createQuotaChargedView } from '../../src/budget/quota-view.js';
import type { Reservation, ReserveRequest, SettleOutcome } from '../../src/budget/types.js';
import { BUDGET, ManualClock, ManualScheduler } from '../helpers/budget-env.js';
import { holds } from '../helpers/prop.js';

/**
 * KW5 S5.2c-1a(CONTRACT §19.24a):额度层的状态机 / 幂等 / 崩溃属性。内存账本与文件账本同一套重放 / 撕裂语义(LSP)。
 * 全部合成值;不超额属性只在无 overrun 结算下成立(overrun 本身是违规,另有用例)。
 */
const QA = 'a'.repeat(64);
const QB = 'b'.repeat(64);
const CAP = { [QA]: 1500, [QB]: 900 } as const;
type Q = typeof QA | typeof QB;
const RUNS = { numRuns: 40, seed: 20261218 } as const;
const OPEN = {
  ...BUDGET,
  call_max_tokens: 500,
  build_max_tokens: 1_000_000,
  daily_max_tokens: 1_000_000,
  max_concurrency: 1000,
};

type World = {
  ledger: MemoryLedger;
  clock: ManualClock;
  gate: (q: Q, proc: number) => BudgetGate;
  restart: () => void;
};
function world(): World {
  const clock = new ManualClock();
  const sched = new ManualScheduler(clock);
  const ledger = createMemoryLedger(clock);
  let gen = 0;
  const gates = new Map<string, BudgetGate>();
  const mk = (q: Q): BudgetGate =>
    createBudgetGate({
      ledger,
      clock,
      budget: OPEN,
      timeoutMs: 120_000,
      corpus: 'fixture',
      adapterBound: 'enforced',
      scheduler: sched,
      quota: { id: q, maxTokens: CAP[q] },
    });
  return {
    ledger,
    clock,
    gate: (q, proc) => {
      const k = `${q}/${proc}/${gen}`;
      let g = gates.get(k);
      if (g === undefined) {
        g = mk(q);
        gates.set(k, g);
      }
      return g;
    },
    restart: () => void gen++,
  };
}
const chargedOf = (w: World, q: string): Promise<number> =>
  createQuotaChargedView(w.ledger).charged(q);
const req = (q: Q, nonce: string, call: string, n: number): ReserveRequest => ({
  build_id: realBuildId(q, nonce),
  call_id: call,
  attempt: 1,
  purpose: 'verify',
  input_upper: n - 100,
  output_cap: 100,
});
type Mode = 'exact' | 'unknown' | 'timeout';
const outcomeOf = (mode: Mode, tokens: number, frac: number): [SettleOutcome, number] => {
  if (mode === 'exact') {
    const sum = Math.floor(tokens * frac);
    const a = Math.floor(sum / 2);
    return [
      { kind: 'ok', text: '{}', usage: { kind: 'exact', input_tokens: a, output_tokens: sum - a } },
      sum,
    ];
  }
  return mode === 'unknown'
    ? [{ kind: 'usage_unknown', cause: 'x' }, tokens]
    : [{ kind: 'aborted' }, tokens];
};

type Cmd =
  | { k: 'reserve'; q: Q; proc: number; nonce: number; n: number }
  | { k: 'settle'; pick: number; mode: Mode; frac: number }
  | { k: 'replay'; pick: number }
  | { k: 'restart' };
const qArb = fc.constantFrom<Q>(QA, QB);
const cmdArb: fc.Arbitrary<Cmd> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      k: fc.constant('reserve' as const),
      q: qArb,
      proc: fc.integer({ min: 0, max: 2 }),
      nonce: fc.integer({ min: 0, max: 2 }),
      n: fc.integer({ min: 120, max: 500 }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      k: fc.constant('settle' as const),
      pick: fc.nat(1000),
      mode: fc.constantFrom<Mode>('exact', 'unknown', 'timeout'),
      frac: fc.double({ min: 0, max: 1, noNaN: true }),
    }),
  },
  { weight: 2, arbitrary: fc.record({ k: fc.constant('replay' as const), pick: fc.nat(1000) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('restart' as const) }) },
);
type Live = { q: Q; req: ReserveRequest; res: Reservation; charged: number; settled: boolean };

describe('额度层状态机属性(P12 / P14 / P15 / P20):占用 / 释放 / 重放 / 崩溃遗留交错', () => {
  it('任意前缀:额度已计额 = 参考模型 <= 确认额度;重放同键不重复计费;两个额度互不计入;放行 <=> 余量够', async () => {
    await holds(
      fc.asyncProperty(fc.array(cmdArb, { minLength: 1, maxLength: 18 }), async (cmds) => {
        const w = world();
        const live: Live[] = [];
        let call = 0;
        const model = (q: Q): number =>
          live.filter((l) => l.q === q).reduce((a, l) => a + l.charged, 0);
        for (const c of cmds) {
          if (c.k === 'reserve') {
            const before = model(c.q);
            const r = req(c.q, `n${c.nonce}`, `c${call++}`, c.n);
            const got = await w.gate(c.q, c.proc).reserve(r);
            const fits = before + c.n <= CAP[c.q];
            if (got.kind === 'reserved') {
              if (!fits) return false; // 越过确认额度
              live.push({ q: c.q, req: r, res: got, charged: got.tokens, settled: false });
            } else if (fits)
              return false; // 余量够却被拒(误拒)
            else if (got.kind !== 'denied' || got.layer !== 'build') return false;
          } else if (c.k === 'settle') {
            const open = live.filter((l) => !l.settled);
            const l = open[c.pick % Math.max(open.length, 1)];
            if (l === undefined) continue;
            const [o, charged] = outcomeOf(c.mode, l.res.tokens, c.frac);
            await w.gate(l.q, 0).settle(l.res, o);
            l.charged = charged;
            l.settled = true;
          } else if (c.k === 'replay') {
            const l = live[c.pick % Math.max(live.length, 1)];
            if (l === undefined) continue;
            const again = await w.gate(l.q, 1).reserve(l.req);
            if (again.kind !== 'reserved' || again.tokens !== l.res.tokens) return false;
          } else w.restart(); // 进程崩溃 / 重启:未结算预留永不结算,全额留账
          for (const q of [QA, QB] as const) {
            const got = await chargedOf(w, q);
            if (got !== model(q) || got > CAP[q]) return false;
          }
        }
        return true;
      }),
      RUNS,
    );
  });

  it('P15 前缀往返与隔离:quotaOfBuildId(realBuildId(a, n)) = a;任意不以 q + 64 位十六进制 + 连字符开头的 build_id -> null', async () => {
    const hex64 = fc.stringMatching(/^[0-9a-f]{64}$/);
    const nonce = fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,40}$/);
    await holds(
      fc.property(hex64, nonce, (a, n) => quotaOfBuildId(realBuildId(a, n)) === a),
      RUNS,
    );
    await holds(
      fc.property(fc.string({ maxLength: 120 }), (s) => {
        const m = /^q([0-9a-f]{64})-([a-z0-9][a-z0-9-]{0,63})$/.exec(s);
        return quotaOfBuildId(s) === (m === null ? null : (m[1] as string));
      }),
      RUNS,
    );
  });

  it('P13 撕裂前缀不减账:任意字节处截断,额度已计额 = 截断点之前最后一个完整行的状态(撕裂行不被半计也不被丢)', async () => {
    await holds(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 120, max: 500 }), { minLength: 1, maxLength: 6 }),
        fc.nat(),
        async (sizes, cutSeed) => {
          const w = world();
          let i = 0;
          for (const n of sizes) {
            const r = await w.gate(QA, 0).reserve(req(QA, 'n0', `c${i++}`, n));
            if (r.kind === 'reserved' && i % 2 === 0)
              await w.gate(QA, 0).settle(r, { kind: 'usage_unknown', cause: 'x' });
          }
          const text = w.ledger.text();
          const cut = cutSeed % (text.length + 1);
          const lastNl = text.lastIndexOf('\n', cut - 1);
          const whole = text.slice(0, lastNl + 1);
          const torn = createMemoryLedger(w.clock, text.slice(0, cut));
          const exact = quotaCharged(replayText(whole).state, QA);
          const got = await createQuotaChargedView(torn).charged(QA);
          return got === exact;
        },
      ),
      RUNS,
    );
  });
});

describe('崩溃点枚举:任一操作之后崩溃、重启并整体重放,账本字节与不崩溃完全相同(不重复计费)', () => {
  it('每个切点:重放 = 幂等;最终账本文本逐字节等于一次跑完', async () => {
    const opsArb = fc.array(
      fc.record({
        n: fc.integer({ min: 120, max: 300 }),
        settle: fc.option(fc.constantFrom<Mode>('exact', 'unknown', 'timeout'), { nil: undefined }),
        frac: fc.double({ min: 0, max: 1, noNaN: true }),
      }),
      { minLength: 1, maxLength: 5 },
    );
    await holds(
      fc.asyncProperty(opsArb, async (ops) => {
        const run = async (w: World, upto: number): Promise<void> => {
          for (const [k, op] of ops.slice(0, upto).entries()) {
            const r = await w.gate(QA, 0).reserve(req(QA, 'n0', `c${k}`, op.n));
            if (r.kind !== 'reserved') continue;
            if (op.settle !== undefined) {
              const [o] = outcomeOf(op.settle, r.tokens, op.frac);
              await w.gate(QA, 0).settle(r, o);
            }
          }
        };
        const straight = world();
        await run(straight, ops.length);
        for (let cut = 0; cut <= ops.length; cut++) {
          const w = world();
          await run(w, cut);
          w.restart();
          await run(w, ops.length); // 崩溃后整体重放
          if (w.ledger.text() !== straight.ledger.text()) return false;
          if ((await chargedOf(w, QA)) !== (await chargedOf(straight, QA))) return false;
        }
        return true;
      }),
      RUNS,
    );
  });
});

describe('额度层的用例(含负向)', () => {
  const gateOf = (q: { id: string; maxTokens: number } | undefined): [BudgetGate, MemoryLedger] => {
    const clock = new ManualClock();
    const ledger = createMemoryLedger(clock);
    return [
      createBudgetGate({
        ledger,
        clock,
        budget: OPEN,
        timeoutMs: 120_000,
        corpus: 'fixture',
        adapterBound: 'enforced',
        scheduler: new ManualScheduler(clock),
        ...(q !== undefined ? { quota: q } : {}),
      }),
      ledger,
    ];
  };
  const denied = async (p: Promise<unknown>): Promise<string> => {
    const r = (await p) as { kind: string; layer?: string };
    return `${r.kind}:${r.layer ?? ''}`;
  };

  it('第 N+1 笔越过确认额度 -> denied{build};结算为更小实际值后额度释放,再次可预留', async () => {
    const [g, l] = gateOf({ id: QA, maxTokens: 600 });
    const a = await g.reserve(req(QA, 'n0', 'c1', 400));
    expect(a.kind).toBe('reserved');
    expect(await denied(g.reserve(req(QA, 'n1', 'c2', 300)))).toBe('denied:build');
    await g.settle(a as Reservation, {
      kind: 'ok',
      text: '{}',
      usage: { kind: 'exact', input_tokens: 10, output_tokens: 10 },
    });
    expect(await createQuotaChargedView(l).charged(QA)).toBe(20);
    expect((await g.reserve(req(QA, 'n1', 'c2', 300))).kind).toBe('reserved');
  });
  it('同一额度跨 attempt(不同 nonce)求和;崩溃遗留的未结算预留全额计入', async () => {
    const [g, l] = gateOf({ id: QA, maxTokens: 700 });
    expect((await g.reserve(req(QA, 'n0', 'c1', 400))).kind).toBe('reserved'); // 永不结算
    expect(await denied(g.reserve(req(QA, 'n1', 'c1', 400)))).toBe('denied:build');
    expect(await createQuotaChargedView(l).charged(QA)).toBe(400);
  });
  it('同键重放不因额度检查被拒(额度检查在幂等返回之后),也不追加行', async () => {
    const [g, l] = gateOf({ id: QA, maxTokens: 400 });
    const r = req(QA, 'n0', 'c1', 400);
    expect((await g.reserve(r)).kind).toBe('reserved');
    const rows = replayText(l.text()).state.rows.length;
    expect((await g.reserve(r)).kind).toBe('reserved');
    expect(replayText(l.text()).state.rows.length).toBe(rows);
  });
  it('归属核对:带额度的闸拒绝别的额度 / 无前缀 build_id 的预留(记 deny{build},不占额度)', async () => {
    const [g, l] = gateOf({ id: QA, maxTokens: 10_000 });
    expect(await denied(g.reserve(req(QB, 'n0', 'c1', 200)))).toBe('denied:build');
    expect(await denied(g.reserve({ ...req(QA, 'n0', 'c2', 200), build_id: 'b-plain' }))).toBe(
      'denied:build',
    );
    expect(await createQuotaChargedView(l).charged(QA)).toBe(0);
    expect(await createQuotaChargedView(l).charged(QB)).toBe(0);
  });
  it('不带额度依赖 = 行为不变:任意 build_id 都可预留;额度已计额只数前缀归属的行', async () => {
    const [g, l] = gateOf(undefined);
    expect((await g.reserve({ ...req(QA, 'n0', 'c1', 200), build_id: 'b-plain' })).kind).toBe(
      'reserved',
    );
    expect((await g.reserve(req(QA, 'n0', 'c2', 200))).kind).toBe('reserved');
    expect(await createQuotaChargedView(l).charged(QA)).toBe(200);
  });
  it('额度依赖不合法 -> 装配期拒(不悄悄变成无额度)', () => {
    for (const q of [
      { id: 'A'.repeat(64), maxTokens: 10 },
      { id: QA.slice(1), maxTokens: 10 },
      { id: QA, maxTokens: 0 },
      { id: QA, maxTokens: -1 },
      { id: QA, maxTokens: 1.5 },
      { id: QA, maxTokens: Number.NaN },
    ])
      expect(() => gateOf(q), JSON.stringify(q)).toThrow();
  });
  it('realBuildId 拒绝非法额度身份 / nonce', () => {
    for (const [q, n] of [
      ['x', 'n0'],
      [QA, ''],
      [QA, 'N0'],
      [QA, 'a/b'],
      [QA, 'x'.repeat(65)],
    ] as const)
      expect(() => realBuildId(q, n), `${q}|${n}`).toThrow();
  });
  it('quotaOfBuildId 严格:多余尾巴 / 大写 / 前缀位移 -> null', () => {
    const ok = realBuildId(QA, 'n0');
    expect(quotaOfBuildId(ok)).toBe(QA);
    for (const s of [`${ok}/x`, ` ${ok}`, ok.toUpperCase(), `q${QA}`, `q${QA}-`, `x${ok}`, ''])
      expect(quotaOfBuildId(s), s).toBeNull();
  });
});
