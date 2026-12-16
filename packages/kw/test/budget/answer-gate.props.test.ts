import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { AnswerReservation } from '../../src/budget/answer-gate.js';
import { answerDailyCharged, replayAnswerText } from '../../src/budget/answer-ledger.js';
import { dailyCharged } from '../../src/budget/accounting.js';
import { replayText } from '../../src/budget/ledger-core.js';
import type { Reservation } from '../../src/budget/types.js';
import { ManualClock } from '../helpers/budget-env.js';
import { ANSWER_FILE, MAIN_FILE, QUOTA, makeAnswerEnv } from '../helpers/answer-env.js';
import type { AnswerEnv } from '../helpers/answer-env.js';
import { MemFs } from '../helpers/mem-fs.js';

/**
 * 属性:任意交错的「答题预留 / 结算 / 崩溃 / 重启重放」序列下,
 * (1) 答题侧每一次放行 / 拒绝都与独立参考模型一致(合并核算:主账本当日 + 答题账本当日 + 本笔);
 * (2) 最终两本账本合计不超日限额(无 overrun 时);
 * (3) 重放幂等:同键重放不追加行、不改字节;重启后的状态与参考模型一致。
 * 主账本一侧的写者只出现在序列开头(`mainPre`)与「结算」:主账本 `reserve` 还不读答题合计(S5.2c),
 * 序列中途再让它预留,合计不越线就不再是答题侧能保证的性质——契约与测试都不声称它。
 * 固定种子:回归集靠它复现;变更种子须走评审。
 */
const RUNS = { numRuns: 25, seed: 20261216 } as const;
const CAPS = {
  call_max_tokens: 500,
  build_max_tokens: 5000,
  daily_max_tokens: 1500,
  max_concurrency: 64,
};
const EVAL_MAX = 1000;
const DAY_MS = 24 * 3600 * 1000;

type Cmd =
  | { k: 'reserve'; arm: 'wiki' | 'control'; run: 'r1' | 'r2'; n: number }
  | { k: 'settle'; pick: number; mode: 'exact' | 'unknown' | 'timeout'; frac: number }
  | { k: 'crash'; pick: number }
  | { k: 'restart' }
  | { k: 'replay'; pick: number }
  | { k: 'mainSettle'; pick: number }
  | { k: 'advance'; ms: number };

const cmdArb: fc.Arbitrary<Cmd> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      k: fc.constant('reserve' as const),
      arm: fc.constantFrom('wiki' as const, 'control' as const),
      run: fc.constantFrom('r1' as const, 'r2' as const),
      n: fc.integer({ min: 110, max: 560 }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      k: fc.constant('settle' as const),
      pick: fc.nat(1000),
      mode: fc.constantFrom('exact' as const, 'unknown' as const, 'timeout' as const),
      frac: fc.double({ min: 0, max: 1, noNaN: true }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('crash' as const), pick: fc.nat(1000) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('restart' as const) }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant('replay' as const), pick: fc.nat(1000) }) },
  {
    weight: 1,
    arbitrary: fc.record({ k: fc.constant('mainSettle' as const), pick: fc.nat(1000) }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      k: fc.constant('advance' as const),
      ms: fc.integer({ min: 1, max: 2 * DAY_MS }),
    }),
  },
);

/** 参考模型的字段(tokens / run / day)全部取自请求与测试时钟,不取闸返回值;返回值只被拿来与它们比对。 */
type MAnswer = {
  res: AnswerReservation;
  req: Parameters<AnswerEnv['gate']['reserve']>[0];
  tokens: number;
  run: string;
  day: string;
  charged: number;
  settled: boolean;
  crashed: boolean;
};
type MMain = { res: Reservation; tokens: number; day: string; charged: number; settled: boolean };

type Drive = {
  failures: string[];
  stats: { grants: number; denyCall: number; denyRun: number; denyDaily: number; replays: number };
};

async function drive(mainPre: number[], cmds: Cmd[]): Promise<Drive> {
  const mem = new MemFs();
  const clock = new ManualClock();
  let pid = 100;
  const mk = (): AnswerEnv =>
    makeAnswerEnv({ mem, clock, pid: (pid += 10), budget: CAPS, evalMax: EVAL_MAX });
  let env = mk();
  const failures: string[] = [];
  const stats = { grants: 0, denyCall: 0, denyRun: 0, denyDaily: 0, replays: 0 };
  const answers: MAnswer[] = [];
  const mains: MMain[] = [];
  let seq = 0;
  const today = (): string => clock.now().toISOString().slice(0, 10);
  const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);
  const combinedOn = (d: string): number =>
    sum(mains.filter((m) => m.day === d).map((m) => m.charged)) +
    sum(answers.filter((a) => a.day === d).map((a) => a.charged));

  let mainSum = 0;
  for (const [i, n] of mainPre.entries()) {
    const r = await env.mainGate.reserve({
      build_id: 'b1',
      call_id: `m${i}`,
      attempt: 1,
      purpose: 'extract',
      input_upper: n - 10,
      output_cap: 10,
    });
    // 前置主账本负载的预期结局独立推导(单笔上限 + 当日合计),不由实际放行结果反推
    const wantMain = n <= CAPS.call_max_tokens && mainSum + n <= CAPS.daily_max_tokens;
    if (wantMain !== (r.kind === 'reserved'))
      failures.push(`m${i}: main reserve ${r.kind}, expected ${wantMain ? 'reserved' : 'denied'}`);
    if (r.kind === 'reserved') {
      mainSum += n;
      if (r.tokens !== n) failures.push(`m${i}: main tokens ${r.tokens} != request ${n}`);
      mains.push({ res: r, tokens: n, day: today(), charged: n, settled: false });
    }
  }

  for (const c of cmds) {
    if (c.k === 'reserve') {
      const req = {
        run_id: c.run,
        arm: c.arm,
        call_id: `c${seq++}`,
        attempt: 1,
        input_upper: c.n - 10,
        output_cap: 10,
      };
      const d = today();
      const runUsed = sum(answers.filter((a) => a.run === c.run).map((a) => a.charged));
      const want =
        c.n > CAPS.call_max_tokens
          ? 'call'
          : runUsed + c.n > EVAL_MAX
            ? 'run'
            : combinedOn(d) + c.n > CAPS.daily_max_tokens
              ? 'daily'
              : null;
      const got = await env.gate.reserve(req);
      if (want === null) {
        if (got.kind !== 'reserved')
          failures.push(`${req.call_id}: wanted grant, got ${got.layer}`);
        else {
          if (got.day !== d) failures.push(`${req.call_id}: day ${got.day} != ${d}`);
          if (got.tokens !== c.n || got.run_id !== c.run || got.arm !== c.arm)
            failures.push(`${req.call_id}: reservation fields differ from the request`);
          answers.push({
            res: got,
            req,
            tokens: c.n,
            run: c.run,
            day: d,
            charged: c.n,
            settled: false,
            crashed: false,
          });
          stats.grants++;
        }
      } else if (got.kind !== 'denied' || got.layer !== want) {
        failures.push(`${req.call_id}: wanted deny ${want}, got ${JSON.stringify(got.kind)}`);
      } else if (want === 'call') stats.denyCall++;
      else if (want === 'run') stats.denyRun++;
      else stats.denyDaily++;
    } else if (c.k === 'settle') {
      const open = answers.filter((a) => !a.settled && !a.crashed);
      const a = open[c.pick % Math.max(open.length, 1)];
      if (!a) continue;
      const t = a.tokens;
      if (c.mode === 'exact') {
        const total = Math.floor(t * c.frac);
        const inTok = Math.floor(total / 2);
        await env.gate.settle(a.res, {
          kind: 'ok',
          text: '{}',
          usage: { kind: 'exact', input_tokens: inTok, output_tokens: total - inTok },
        });
        a.charged = total;
      } else if (c.mode === 'unknown') {
        await env.gate.settle(a.res, { kind: 'usage_unknown', cause: 'x' });
        a.charged = t;
      } else {
        await env.gate.settle(a.res, { kind: 'aborted' });
        a.charged = t;
      }
      a.settled = true;
    } else if (c.k === 'crash') {
      const open = answers.filter((a) => !a.settled && !a.crashed);
      const a = open[c.pick % Math.max(open.length, 1)];
      if (a) a.crashed = true; // 进程死亡:永不结算,全额留账
      env = mk(); // 死后由新进程重放账本接着跑
    } else if (c.k === 'restart') {
      env = mk();
    } else if (c.k === 'replay') {
      const a = answers[c.pick % Math.max(answers.length, 1)];
      if (!a) continue;
      const before = mem.readText(ANSWER_FILE);
      const again = await env.gate.reserve(a.req);
      if (again.kind !== 'reserved' || again.tokens !== a.tokens)
        failures.push(`${a.req.call_id}: replay changed the reservation`);
      if (mem.readText(ANSWER_FILE) !== before) failures.push(`${a.req.call_id}: replay wrote`);
      stats.replays++;
    } else if (c.k === 'mainSettle') {
      const open = mains.filter((m) => !m.settled);
      const m = open[c.pick % Math.max(open.length, 1)];
      if (!m) continue;
      // (pick % 11) / 10 <= 1:主账本结算不超过预留额(无 overrun),终态「合计不越线」才是成立的性质
      const total = Math.floor((m.tokens * (c.pick % 11)) / 10);
      const inTok = Math.floor(total / 2);
      await env.mainGate.settle(m.res, {
        kind: 'ok',
        text: '{}',
        usage: { kind: 'exact', input_tokens: inTok, output_tokens: total - inTok },
      });
      m.charged = total;
      m.settled = true;
    } else {
      clock.advance(c.ms);
    }
  }

  // 终态:每个出现过的日子,两本账本(实际重放出来的)合计不越线,且与参考模型逐日一致
  const days = new Set([...mains.map((m) => m.day), ...answers.map((a) => a.day), today()]);
  const mainState = mem.exists(MAIN_FILE) ? replayText(mem.readText(MAIN_FILE)).state : null;
  const ansState = mem.exists(ANSWER_FILE)
    ? replayAnswerText(mem.readText(ANSWER_FILE), QUOTA).state
    : null;
  for (const d of days) {
    const gotMain = mainState === null ? 0 : dailyCharged(mainState, d);
    const gotAnswer = ansState === null ? 0 : answerDailyCharged(ansState, d);
    const wantMain = sum(mains.filter((m) => m.day === d).map((m) => m.charged));
    const wantAnswer = sum(answers.filter((a) => a.day === d).map((a) => a.charged));
    if (gotMain !== wantMain)
      failures.push(`day ${d}: main ledger ${gotMain} != model ${wantMain}`);
    if (gotAnswer !== wantAnswer)
      failures.push(`day ${d}: answer ledger ${gotAnswer} != model ${wantAnswer}`);
    if (gotMain + gotAnswer > CAPS.daily_max_tokens)
      failures.push(`day ${d}: combined ${gotMain + gotAnswer} > ${CAPS.daily_max_tokens}`);
  }
  for (const run of ['r1', 'r2']) {
    const u = await env.gate.usage(run);
    const want = sum(answers.filter((a) => a.run === run).map((a) => a.charged));
    if (u.run_charged !== want)
      failures.push(`run ${run}: ledger ${u.run_charged} != model ${want}`);
    if (u.run_charged > EVAL_MAX) failures.push(`run ${run}: ${u.run_charged} > ${EVAL_MAX}`);
    const d = today();
    const wantAnswer = sum(answers.filter((a) => a.day === d).map((a) => a.charged));
    if (u.day_charged_answer !== wantAnswer)
      failures.push(`day ${d}: answer ${u.day_charged_answer} != model ${wantAnswer}`);
    if (u.day_charged_combined !== combinedOn(d))
      failures.push(`day ${d}: combined ${u.day_charged_combined} != model ${combinedOn(d)}`);
  }
  // 重放幂等:只读重放两次状态摘要相同;重启后读到的答题已计额与参考模型一致
  if (mem.exists(ANSWER_FILE)) {
    const a = replayAnswerText(mem.readText(ANSWER_FILE), QUOTA).state;
    const b = replayAnswerText(mem.readText(ANSWER_FILE), QUOTA).state;
    if (a.lastHash !== b.lastHash || a.lastSeq !== b.lastSeq) failures.push('replay not stable');
    if (a.res.size !== answers.length)
      failures.push(`rows ${a.res.size} != reservations ${answers.length}`);
  } else if (answers.length > 0) failures.push('answers granted but no ledger file');
  return { failures, stats };
}

describe('属性:两账本合计 / 重放幂等(随机交错的 预留 / 结算 / 崩溃 / 重启重放)', () => {
  it('每次决定与参考模型一致;终态合计不越线;重放不改字节', async () => {
    const r = await fc.check(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 110, max: 460 }), { maxLength: 4 }),
        fc.array(cmdArb, { minLength: 1, maxLength: 16 }),
        async (mainPre, cmds) => {
          const d = await drive(mainPre, cmds);
          if (d.failures.length > 0) throw new Error(d.failures.join(' ; '));
        },
      ),
      RUNS,
    );
    expect(
      r.failed,
      `seed=${r.seed} counterexample=${JSON.stringify(r.counterexample)} error=${String(r.errorInstance)}`,
    ).toBe(false);
  }, 240_000);

  it('非空证人:固定序列确实产生了放行 / 日额度拒绝 / 重放(属性不是空过)', async () => {
    const seq: Cmd[] = [
      { k: 'reserve', arm: 'wiki', run: 'r1', n: 200 }, // 主 1380 + 200 > 1500
      { k: 'reserve', arm: 'wiki', run: 'r1', n: 110 }, // 1490 放行
      { k: 'replay', pick: 0 },
      { k: 'restart' },
      { k: 'reserve', arm: 'control', run: 'r2', n: 110 }, // 1600 拒
      { k: 'settle', pick: 0, mode: 'exact', frac: 0 }, // 实际用量 0:释放全部余额
      { k: 'reserve', arm: 'control', run: 'r2', n: 110 }, // 放行
      { k: 'reserve', arm: 'control', run: 'r2', n: 600 }, // 单笔超限
      { k: 'crash', pick: 0 },
      { k: 'reserve', arm: 'wiki', run: 'r1', n: 100 }, // 崩溃遗留的 110 仍计入(1490 + 100)才会被拒
      { k: 'advance', ms: DAY_MS },
      { k: 'reserve', arm: 'wiki', run: 'r1', n: 400 }, // 新的一天重新计
    ];
    const d = await drive([460, 460, 460], seq);
    expect(d.failures).toEqual([]);
    expect(d.stats.denyDaily).toBe(3);
    expect(d.stats.denyCall).toBe(1);
    expect(d.stats.grants).toBeGreaterThanOrEqual(3);
    expect(d.stats.replays).toBe(1);
  });
});
