import fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import { dailyCharged } from '../../src/budget/accounting.js';
import {
  createAnswerDailyReader,
  createAnswerQuotaChargedView,
} from '../../src/budget/answer-daily.js';
import type { AnswerDailyReader, AnswerLedgerDir } from '../../src/budget/answer-daily.js';
import { createAnswerGate } from '../../src/budget/answer-gate.js';
import type { AnswerGate, AnswerReservation } from '../../src/budget/answer-gate.js';
import {
  answerDailyCharged,
  answerQuotaCharged,
  createMemoryAnswerLedger,
  replayAnswerText,
} from '../../src/budget/answer-ledger.js';
import type { MemoryAnswerLedger } from '../../src/budget/answer-ledger.js';
import { createBudgetGate } from '../../src/budget/gate.js';
import type { BudgetGate } from '../../src/budget/gate.js';
import { createMemoryLedger } from '../../src/budget/ledger.js';
import type { MemoryLedger } from '../../src/budget/ledger.js';
import { replayText } from '../../src/budget/ledger-core.js';
import type { Reservation, ReserveRequest, SettleOutcome } from '../../src/budget/types.js';
import type { BudgetCfg } from '../../src/config/types.js';
import { KwError } from '../../src/ports/errors.js';
import { BUDGET, ManualClock, ManualScheduler } from '../helpers/budget-env.js';
import { IDENT, QUOTA } from '../helpers/answer-env.js';
import { holds } from '../helpers/prop.js';

/**
 * KW5 S5.2c-1b(CONTRACT §19.24b):答题侧额度范围(`capScope`)、并发准入、主侧读答题合计。
 * 账本全是内存实现(与文件实现同一套重放 / 撕裂语义);文件目录枚举的严格性另见 answer-daily.test.ts。全部合成值。
 */
const DAILY = 1500;
const EVAL = 1000;
const CAPS: BudgetCfg = {
  ...BUDGET,
  call_max_tokens: 500,
  build_max_tokens: 1_000_000,
  daily_max_tokens: DAILY,
  max_concurrency: 64,
};
const RUNS = { numRuns: 30, seed: 20261219 } as const;

type World = {
  clock: ManualClock;
  main: MemoryLedger;
  ans: MemoryAnswerLedger;
  dir: AnswerLedgerDir;
  answerGate(o?: {
    capScope?: 'run' | 'quota';
    maxConcurrency?: number;
    evalMax?: number;
  }): AnswerGate;
  mainGate(o?: { withAnswer?: boolean; reader?: AnswerDailyReader }): BudgetGate;
};
function world(
  o: { budget?: Partial<BudgetCfg>; ansText?: string; mainText?: string } = {},
): World {
  const clock = new ManualClock();
  const main = createMemoryLedger(clock, o.mainText ?? '');
  const ans = createMemoryAnswerLedger(clock, QUOTA, o.ansText ?? '');
  const dir: AnswerLedgerDir = {
    list: () => Promise.resolve(ans.text() === '' ? [] : [QUOTA]),
    open: () => ans,
  };
  const budget = { ...CAPS, ...o.budget };
  return {
    clock,
    main,
    ans,
    dir,
    answerGate: (g = {}) =>
      createAnswerGate({
        main,
        answer: ans,
        clock,
        budget,
        evalMaxTokens: g.evalMax ?? EVAL,
        ident: IDENT,
        timeoutMs: 120_000,
        ...(g.capScope !== undefined ? { capScope: g.capScope } : {}),
        ...(g.maxConcurrency !== undefined ? { maxConcurrency: g.maxConcurrency } : {}),
      }),
    mainGate: (g = {}) =>
      createBudgetGate({
        ledger: main,
        clock,
        budget,
        timeoutMs: 120_000,
        corpus: 'fixture',
        adapterBound: 'enforced',
        scheduler: new ManualScheduler(clock),
        ...(g.reader !== undefined
          ? { answerDaily: g.reader }
          : g.withAnswer === true
            ? { answerDaily: createAnswerDailyReader(dir) }
            : {}),
      }),
  };
}

const areq = (run: string, call: string, n: number, arm: 'wiki' | 'control' = 'wiki') => ({
  run_id: run,
  arm,
  call_id: call,
  attempt: 1,
  input_upper: n - 10,
  output_cap: 10,
});
const mreq = (call: string, n: number): ReserveRequest => ({
  build_id: 'b-main',
  call_id: call,
  attempt: 1,
  purpose: 'verify',
  input_upper: n - 10,
  output_cap: 10,
});
type Mode = 'exact' | 'unknown' | 'timeout';
/** 返回 [结局, 该结局的结算额];exact 的实际用量不超过预留(overrun 本身是违规,另有用例)。 */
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
const isReserved = (x: { kind: string }): boolean => x.kind === 'reserved';

describe('capScope(§19.24b 第 4 条):运行额度的比较范围', () => {
  it('缺省 = run:两个 run 各自拿一份运行额度(现状);quota:同一额度第二个 run 不再另得一份', async () => {
    const dflt = world();
    const g = dflt.answerGate({ evalMax: 300 });
    const a = await Promise.all([1, 2, 3].map((i) => g.reserve(areq('run-1', `c${i}`, 100))));
    expect(a.map((x) => x.kind)).toEqual(['reserved', 'reserved', 'reserved']);
    // 第二个 run 在 run 口径下是新的一份
    const b = await g.reserve(areq('run-2', 'd1', 100));
    expect(b.kind).toBe('reserved');
    expect(answerQuotaCharged(replayAnswerText(dflt.ans.text(), QUOTA).state)).toBe(400);

    const q = world();
    const gq = q.answerGate({ evalMax: 300, capScope: 'quota' });
    for (const i of [1, 2, 3])
      expect((await gq.reserve(areq('run-1', `c${i}`, 100))).kind).toBe('reserved');
    const over = await gq.reserve(areq('run-2', 'd1', 100));
    expect(over).toEqual({ kind: 'denied', layer: 'run' });
    // 拒绝落 a_deny 行(与既有层同口径),额度不变
    const st = replayAnswerText(q.ans.text(), QUOTA).state;
    expect(st.rows.filter((r) => r.t === 'a_deny')).toHaveLength(1);
    expect(answerQuotaCharged(st)).toBe(300);
  });

  it('quota 口径按「结算额」释放:结算后余量回到额度,别的 run 可以再占;未结算按预留全额', async () => {
    const w = world();
    const g = w.answerGate({ evalMax: 300, capScope: 'quota' });
    const r1 = (await g.reserve(areq('run-1', 'c1', 200))) as AnswerReservation;
    expect(isReserved(r1)).toBe(true);
    expect((await g.reserve(areq('run-2', 'c2', 200))).kind).toBe('denied'); // 未结算全额占 200
    const [o, charged] = outcomeOf('exact', r1.tokens, 0.25);
    await g.settle(r1, o);
    expect(charged).toBe(50);
    expect((await g.reserve(areq('run-2', 'c2', 200))).kind).toBe('reserved'); // 50 + 200 <= 300
  });

  it('非法 capScope / maxConcurrency 在装配期拒绝(半成品配置不得悄悄变成缺省)', () => {
    const w = world();
    for (const bad of ['all', '', 1, null]) {
      expect(() =>
        createAnswerGate({
          main: w.main,
          answer: w.ans,
          clock: w.clock,
          budget: CAPS,
          evalMaxTokens: EVAL,
          ident: IDENT,
          timeoutMs: 1000,
          capScope: bad as never,
        }),
      ).toThrow(KwError);
    }
    for (const bad of [0, -1, 1.5, Number.NaN, '3']) {
      expect(() =>
        createAnswerGate({
          main: w.main,
          answer: w.ans,
          clock: w.clock,
          budget: CAPS,
          evalMaxTokens: EVAL,
          ident: IDENT,
          timeoutMs: 1000,
          maxConcurrency: bad as never,
        }),
      ).toThrow(KwError);
    }
  });

  it('属性:quota 口径下任意前缀,额度已计额 = 参考模型 <= 确认额度;放行 <=> 余量够(P12)', async () => {
    type Cmd =
      | { k: 'reserve'; run: string; n: number }
      | { k: 'settle'; pick: number; mode: Mode; frac: number }
      | { k: 'replay'; pick: number };
    const cmd: fc.Arbitrary<Cmd> = fc.oneof(
      {
        weight: 5,
        arbitrary: fc.record({
          k: fc.constant('reserve' as const),
          run: fc.constantFrom('r1', 'r2', 'r3', 'r4'),
          n: fc.integer({ min: 20, max: 400 }),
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
      {
        weight: 2,
        arbitrary: fc.record({ k: fc.constant('replay' as const), pick: fc.nat(1000) }),
      },
    );
    await holds(
      fc.asyncProperty(fc.array(cmd, { minLength: 1, maxLength: 16 }), async (cmds) => {
        const w = world({ budget: { daily_max_tokens: 1_000_000 } });
        const g = w.answerGate({ capScope: 'quota' });
        const live: Array<{
          req: ReturnType<typeof areq>;
          res: AnswerReservation;
          charged: number;
          settled: boolean;
        }> = [];
        const total = (): number => live.reduce((a, l) => a + l.charged, 0);
        let call = 0;
        for (const c of cmds) {
          if (c.k === 'reserve') {
            const req = areq(c.run, `c${call++}`, c.n);
            const fits = total() + c.n <= EVAL;
            const got = await g.reserve(req);
            if (got.kind === 'reserved') {
              if (!fits) return false;
              live.push({ req, res: got, charged: got.tokens, settled: false });
            } else if (fits || got.kind !== 'denied' || got.layer !== 'run') return false;
          } else if (c.k === 'settle') {
            const open = live.filter((l) => !l.settled);
            const l = open[c.pick % Math.max(open.length, 1)];
            if (l === undefined) continue;
            const [o, charged] = outcomeOf(c.mode, l.res.tokens, c.frac);
            await g.settle(l.res, o);
            l.charged = charged;
            l.settled = true;
          } else {
            const l = live[c.pick % Math.max(live.length, 1)];
            if (l === undefined) continue;
            const before = w.ans.text();
            const again = await g.reserve(l.req);
            if (again.kind !== 'reserved' || again.tokens !== l.res.tokens) return false;
            if (w.ans.text() !== before) return false; // P14:同键重放不追加
          }
          const got = answerQuotaCharged(replayAnswerText(w.ans.text(), QUOTA).state);
          if (got !== total() || got > EVAL) return false;
        }
        return true;
      }),
      RUNS,
    );
  });
});

describe('并发准入(§19.24b 第 5 条)', () => {
  it('主 + 答两侧未过期未结算预留数之和 >= maxConcurrency -> 未记账的 ledger 拒;结算后放行', async () => {
    const w = world();
    const mg = w.mainGate();
    const g = w.answerGate({ maxConcurrency: 2 });
    expect(isReserved(await mg.reserve(mreq('m1', 100)))).toBe(true);
    const a1 = (await g.reserve(areq('run-1', 'c1', 100))) as AnswerReservation;
    expect(a1.kind).toBe('reserved');
    const before = w.ans.text();
    expect(await g.reserve(areq('run-1', 'c2', 100))).toEqual({ kind: 'denied', layer: 'ledger' });
    expect(w.ans.text()).toBe(before); // 未记账:没有 a_deny 行
    const [o] = outcomeOf('exact', a1.tokens, 0.5);
    await g.settle(a1, o);
    expect((await g.reserve(areq('run-1', 'c2', 100))).kind).toBe('reserved');
  });

  it('只数答题一侧的名额不够:两本账本合起来才是并发(防只数一侧)', async () => {
    const w = world();
    const g = w.answerGate({ maxConcurrency: 2 });
    const mg = w.mainGate();
    expect(isReserved(await g.reserve(areq('run-1', 'c1', 100)))).toBe(true);
    // 答题侧只有 1 个 < 2,但主侧已有 1 个 -> 合计 2,第三个被拒
    expect(isReserved(await mg.reserve(mreq('m1', 100)))).toBe(true);
    expect((await g.reserve(areq('run-1', 'c2', 100))).kind).toBe('denied');
  });

  it('过期的未结算预留不占名额(仍占 token 额度);缺省不设上限 = 现状', async () => {
    const w = world();
    const g = w.answerGate({ maxConcurrency: 1 });
    expect(isReserved(await g.reserve(areq('run-1', 'c1', 100)))).toBe(true);
    expect((await g.reserve(areq('run-1', 'c2', 100))).kind).toBe('denied');
    w.clock.advance(121_000); // 超过 timeoutMs
    expect(isReserved(await g.reserve(areq('run-1', 'c2', 100)))).toBe(true);
    const st = replayAnswerText(w.ans.text(), QUOTA).state;
    expect(answerQuotaCharged(st)).toBe(200); // 过期的 100 仍计入

    const d = world();
    const gd = d.answerGate(); // 缺省
    for (const i of [1, 2, 3, 4, 5])
      expect(isReserved(await gd.reserve(areq('run-1', `c${i}`, 50)))).toBe(true);
  });

  it('同键重放先于并发准入:已有预留的重放不因名额满被拒', async () => {
    const w = world();
    const g = w.answerGate({ maxConcurrency: 1 });
    const r = areq('run-1', 'c1', 100);
    expect(isReserved(await g.reserve(r))).toBe(true);
    expect(isReserved(await g.reserve(r))).toBe(true);
  });
});

describe('主侧读答题合计(§19.24b 第 3 条)', () => {
  it('合并日额度:答题账本占了当日额度,主侧预留据此被拒;不传依赖(现状)则只算主账本', async () => {
    const w = world();
    const g = w.answerGate();
    for (const i of [1, 2, 3])
      expect(isReserved(await g.reserve(areq(`run-${i}`, `c${i}`, 400)))).toBe(true);
    // 答题当日 1200;主侧再要 400 -> 1600 > 1500
    const bare = w.mainGate();
    const withAns = w.mainGate({ withAnswer: true });
    const denied = await withAns.reserve(mreq('m1', 400));
    expect(denied).toEqual({ kind: 'denied', layer: 'daily' });
    // 对照:不带依赖的闸不读答题合计(既有行为逐字节不变)
    expect(isReserved(await bare.reserve(mreq('m1', 400)))).toBe(true);
  });

  it('余量够则放行,且恰好等于上限的一笔放行、多 1 个 token 被拒', async () => {
    const w = world();
    const g = w.answerGate();
    expect(isReserved(await g.reserve(areq('run-1', 'c1', 500)))).toBe(true);
    expect(isReserved(await g.reserve(areq('run-1', 'c2', 500)))).toBe(true);
    const mg = w.mainGate({ withAnswer: true });
    // 答题当日 1000,上限 1500:主侧 500 放行(合计恰为 1500);再多 1 个 token 拒
    expect(isReserved(await mg.reserve(mreq('m1', 500)))).toBe(true);
    expect(await mg.reserve(mreq('m2', 11))).toEqual({ kind: 'denied', layer: 'daily' });
  });

  it('day 取两侧末次预留日较大者:时钟回拨不重置答题侧的日额度', async () => {
    const w = world();
    w.clock.set('2026-06-02T08:00:00Z');
    const g = w.answerGate();
    for (const i of [1, 2, 3])
      expect(isReserved(await g.reserve(areq(`run-${i}`, `c${i}`, 400)))).toBe(true);
    w.clock.set('2026-06-01T08:00:00Z'); // 回拨
    const mg = w.mainGate({ withAnswer: true });
    expect(await mg.reserve(mreq('m1', 400))).toEqual({ kind: 'denied', layer: 'daily' });
    const st = replayText(w.main.text()).state;
    expect(dailyCharged(st, '2026-06-02')).toBe(0); // 被拒的不占账
  });

  it('读取失败 fail-closed:锁忙 -> 未记账的 ledger 拒;损坏 / 目录异常 -> 上抛;主账本不追加', async () => {
    const w = world();
    const before = w.main.text();
    const busy = w.mainGate({
      reader: { snapshot: () => Promise.reject(new KwError('E_LEDGER_BUSY')) },
    });
    expect(await busy.reserve(mreq('m1', 100))).toEqual({ kind: 'denied', layer: 'ledger' });
    const bad = w.mainGate({
      reader: {
        snapshot: () =>
          Promise.reject(new KwError('E_LEDGER_CORRUPT', { reason: 'answer_dir_entry' })),
      },
    });
    const got = await Promise.allSettled([bad.reserve(mreq('m1', 100))]);
    expect(got[0]?.status).toBe('rejected');
    const err = (got[0] as PromiseRejectedResult).reason as unknown;
    expect(err instanceof KwError).toBe(true);
    expect((err as KwError).code).toBe('E_LEDGER_CORRUPT');
    expect(w.main.text()).toBe(before);
  });

  it('同键重放先于答题合计读取:已有预留的重放在读取失败时仍幂等返回', async () => {
    const w = world();
    const ok = w.mainGate();
    const first = await ok.reserve(mreq('m1', 100));
    expect(isReserved(first)).toBe(true);
    const failing = w.mainGate({
      reader: { snapshot: () => Promise.reject(new KwError('E_LEDGER_BUSY')) },
    });
    const again = await failing.reserve(mreq('m1', 100));
    expect(again.kind).toBe('reserved');
    expect(replayText(w.main.text()).state.res.size).toBe(1);
  });

  it('多本答题账本逐本求和;空目录 = 0', async () => {
    const clock = new ManualClock();
    const main = createMemoryLedger(clock);
    const qa = 'a'.repeat(64);
    const qb = 'b'.repeat(64);
    const ledgers = new Map<string, MemoryAnswerLedger>([
      [qa, createMemoryAnswerLedger(clock, qa)],
      [qb, createMemoryAnswerLedger(clock, qb)],
    ]);
    const dir: AnswerLedgerDir = {
      list: () => Promise.resolve([...ledgers.keys()].filter((k) => ledgers.get(k)!.text() !== '')),
      open: (q) => ledgers.get(q) as MemoryAnswerLedger,
    };
    const empty = await createAnswerDailyReader(dir).snapshot();
    expect(empty.lastDay).toBeNull();
    expect(empty.chargedOn('2026-06-01')).toBe(0);
    for (const q of [qa, qb]) {
      const g = createAnswerGate({
        main,
        answer: ledgers.get(q) as MemoryAnswerLedger,
        clock,
        budget: CAPS,
        evalMaxTokens: EVAL,
        ident: IDENT,
        timeoutMs: 120_000,
      });
      expect(isReserved(await g.reserve(areq('run-1', 'c1', 300)))).toBe(true);
    }
    const snap = await createAnswerDailyReader(dir).snapshot();
    expect(snap.chargedOn('2026-06-01')).toBe(600);
    expect(snap.chargedOn('2026-06-02')).toBe(0);
    expect(snap.lastDay).toBe('2026-06-01');
    // 额度视图只看自己那一本
    const view = createAnswerQuotaChargedView(dir);
    expect(await view.charged(qa)).toBe(300);
    expect(await view.charged('c'.repeat(64))).toBe(0);
    await expect(view.charged('not-an-id')).rejects.toBeInstanceOf(KwError);
  });

  it('属性(P12):主侧 + 答题侧交错(含并发突发),任意前缀 主日合计 + 答题日合计 <= daily_max;额度 <= 确认额度', async () => {
    type Cmd =
      | { k: 'mreserve'; n: number }
      | { k: 'areserve'; run: string; n: number }
      | { k: 'msettle'; pick: number; mode: Mode; frac: number }
      | { k: 'asettle'; pick: number; mode: Mode; frac: number }
      | { k: 'burst'; ns: number[] };
    const modeArb = fc.constantFrom<Mode>('exact', 'unknown', 'timeout');
    const cmd: fc.Arbitrary<Cmd> = fc.oneof(
      {
        weight: 4,
        arbitrary: fc.record({
          k: fc.constant('mreserve' as const),
          n: fc.integer({ min: 20, max: 400 }),
        }),
      },
      {
        weight: 4,
        arbitrary: fc.record({
          k: fc.constant('areserve' as const),
          run: fc.constantFrom('r1', 'r2', 'r3'),
          n: fc.integer({ min: 20, max: 400 }),
        }),
      },
      {
        weight: 2,
        arbitrary: fc.record({
          k: fc.constant('msettle' as const),
          pick: fc.nat(1000),
          mode: modeArb,
          frac: fc.double({ min: 0, max: 1, noNaN: true }),
        }),
      },
      {
        weight: 2,
        arbitrary: fc.record({
          k: fc.constant('asettle' as const),
          pick: fc.nat(1000),
          mode: modeArb,
          frac: fc.double({ min: 0, max: 1, noNaN: true }),
        }),
      },
      {
        weight: 2,
        arbitrary: fc.record({
          k: fc.constant('burst' as const),
          ns: fc.array(fc.integer({ min: 20, max: 300 }), { minLength: 2, maxLength: 4 }),
        }),
      },
    );
    await holds(
      fc.asyncProperty(fc.array(cmd, { minLength: 1, maxLength: 14 }), async (cmds) => {
        const w = world();
        const mgs = [w.mainGate({ withAnswer: true }), w.mainGate({ withAnswer: true })];
        const ags = [w.answerGate({ capScope: 'quota' }), w.answerGate({ capScope: 'quota' })];
        const mlive: Array<{ res: Reservation; settled: boolean }> = [];
        const alive: Array<{ res: AnswerReservation; settled: boolean }> = [];
        let call = 0;
        const invariants = (): boolean => {
          const mst = replayText(w.main.text()).state;
          const ast = replayAnswerText(w.ans.text(), QUOTA).state;
          return (
            dailyCharged(mst, '2026-06-01') + answerDailyCharged(ast, '2026-06-01') <= DAILY &&
            answerQuotaCharged(ast) <= EVAL
          );
        };
        for (const c of cmds) {
          if (c.k === 'mreserve') {
            const got = await mgs[call % 2]!.reserve(mreq(`m${call++}`, c.n));
            if (got.kind === 'reserved') mlive.push({ res: got, settled: false });
          } else if (c.k === 'areserve') {
            const got = await ags[call % 2]!.reserve(areq(c.run, `a${call++}`, c.n));
            if (got.kind === 'reserved') alive.push({ res: got, settled: false });
          } else if (c.k === 'msettle') {
            const open = mlive.filter((l) => !l.settled);
            const l = open[c.pick % Math.max(open.length, 1)];
            if (l === undefined) continue;
            await mgs[0]!.settle(l.res, outcomeOf(c.mode, l.res.tokens, c.frac)[0]);
            l.settled = true;
          } else if (c.k === 'asettle') {
            const open = alive.filter((l) => !l.settled);
            const l = open[c.pick % Math.max(open.length, 1)];
            if (l === undefined) continue;
            await ags[0]!.settle(l.res, outcomeOf(c.mode, l.res.tokens, c.frac)[0]);
            l.settled = true;
          } else {
            // 突发:两侧同时抢(锁序 主 -> 答,不死锁,也不超发)
            const base = call;
            call += c.ns.length;
            const got = await Promise.all(
              c.ns.map((n, i) =>
                i % 2 === 0
                  ? mgs[i % 2]!.reserve(mreq(`m${base + i}`, n))
                  : ags[i % 2]!.reserve(areq('r1', `a${base + i}`, n)),
              ),
            );
            for (const g of got) {
              if (g.kind !== 'reserved') continue;
              if ('build_id' in g) mlive.push({ res: g, settled: false });
              else alive.push({ res: g, settled: false });
            }
          }
          if (!invariants()) return false;
        }
        return true;
      }),
      RUNS,
    );
  });
});

describe('崩溃点枚举(P13 / P14):任意字节处撕裂后重放同一批请求,每个键恰计一次', () => {
  // 逐字节穷举前缀是 O(n²):按前缀下标对 SHARDS 取余拆成多个用例(全集仍是每一个字节前缀),单个用例在满负载下也远离超时
  const SHARDS = 8;
  const run = async (text: string): Promise<{ text: string; rows: number; charged: number }> => {
    const w = world({ ansText: text });
    const g = w.answerGate({ capScope: 'quota' });
    const keys = ['c1', 'c2'];
    const got: AnswerReservation[] = [];
    for (const [i, k] of keys.entries()) {
      const r = await g.reserve(areq('run-1', k, 100 + i * 50));
      if (r.kind !== 'reserved') throw new Error('unexpected deny');
      got.push(r);
      if (i === 1) {
        await g.settle(got[0] as AnswerReservation, outcomeOf('exact', got[0]!.tokens, 0.4)[0]);
      }
    }
    await g.settle(got[1] as AnswerReservation, outcomeOf('unknown', got[1]!.tokens, 0)[0]);
    // 再把整批同键请求重放一遍(幂等)
    for (const [i, k] of keys.entries()) await g.reserve(areq('run-1', k, 100 + i * 50));
    const st = replayAnswerText(w.ans.text(), QUOTA).state;
    return {
      text: w.ans.text(),
      rows: st.rows.filter((r) => r.t === 'a_reserve').length,
      charged: answerQuotaCharged(st),
    };
  };
  let full: { text: string; rows: number; charged: number } | undefined;
  beforeAll(async () => {
    full = await run('');
  });
  it('无崩溃基准:预留行数 = 键数,c1 结算 floor(100*0.4) = 40,c2 unknown 全额 150', () => {
    expect(full).toBeDefined();
    expect(full?.rows).toBe(2);
    expect(full?.charged).toBe(40 + 150);
  });
  it.each(Array.from({ length: SHARDS }, (_, i) => i))(
    '答题账本的每一个字节前缀(分片:下标 mod SHARDS = %i):重放全部请求后,预留行数 = 键数,额度已计额与无崩溃一致',
    async (shard) => {
      expect(full).toBeDefined();
      const base = full as { text: string; rows: number; charged: number };
      for (let k = shard; k <= base.text.length; k += SHARDS) {
        const got = await run(base.text.slice(0, k));
        expect(got.rows, `prefix ${k}`).toBe(2);
        expect(got.charged, `prefix ${k}`).toBe(base.charged);
      }
    },
  );
});
