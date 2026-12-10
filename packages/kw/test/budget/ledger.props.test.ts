import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Reservation } from '../../src/budget/types.js';
import { BUDGET, makeBudgetEnv } from '../helpers/budget-env.js';
import type { BudgetEnv } from '../helpers/budget-env.js';
import { ManualClock } from '../helpers/budget-env.js';
import { MemFs } from '../helpers/mem-fs.js';

/** 固定种子:回归集靠它复现;变更种子须走评审。 */
const RUNS = { numRuns: 30, seed: 20261210 } as const;

const CAPS = {
  call_max_tokens: 400,
  build_max_tokens: 900,
  daily_max_tokens: 1500,
  max_concurrency: 64,
} as const;
const BUILDS = ['b1', 'b2', 'b3'] as const;
const MODES = ['exact', 'unknown', 'timeout', 'overrun'] as const;

type Cmd =
  | { k: 'reserve'; n: number[]; build: (typeof BUILDS)[number] }
  | { k: 'settle'; pick: number; mode: (typeof MODES)[number]; frac: number }
  | { k: 'crash'; pick: number }
  | { k: 'restart' }
  | { k: 'advance'; ms: number };

const cmdArb: fc.Arbitrary<Cmd> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({
      k: fc.constant('reserve' as const),
      n: fc.array(fc.integer({ min: 120, max: 460 }), { minLength: 1, maxLength: 3 }),
      build: fc.constantFrom(...BUILDS),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      k: fc.constant('settle' as const),
      pick: fc.nat(1000),
      mode: fc.constantFrom(...MODES),
      frac: fc.double({ min: 0, max: 1, noNaN: true }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('crash' as const), pick: fc.nat(1000) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('restart' as const) }) },
  {
    weight: 1,
    arbitrary: fc.record({
      k: fc.constant('advance' as const),
      ms: fc.integer({ min: 1, max: 30 * 3600 * 1000 }),
    }),
  },
);

type Live = { res: Reservation; settled: boolean; crashed: boolean; charged: number };

describe('账本随机序列属性(并发 reserve / settle / 崩溃 / 重启 / 跨日)', () => {
  it('charged 与参考模型逐项相等;无 overrun 时各层 charged <= 上限;overrun 恒落成 violation', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(cmdArb, { minLength: 1, maxLength: 16 }), async (cmds) => {
        const mem = new MemFs();
        const clock = new ManualClock();
        const mk = (): BudgetEnv => makeBudgetEnv({ mem, clock, budget: { ...BUDGET, ...CAPS } });
        let env = mk();
        const live: Live[] = [];
        let seq = 0;
        let overrunBuilds = new Set<string>();
        const failures: string[] = [];

        for (const c of cmds) {
          if (c.k === 'reserve') {
            const got = await Promise.all(
              c.n.map((n) =>
                env.gate.reserve({
                  build_id: c.build,
                  call_id: `c${seq++}`,
                  attempt: 1,
                  purpose: 'extract',
                  input_upper: n - 100,
                  output_cap: 100,
                }),
              ),
            );
            for (const r of got) {
              if (r.kind !== 'reserved') continue;
              if (r.tokens > CAPS.call_max_tokens) failures.push('granted over call_max');
              live.push({ res: r, settled: false, crashed: false, charged: r.tokens });
            }
          } else if (c.k === 'settle') {
            const open = live.filter((l) => !l.settled && !l.crashed);
            const l = open[c.pick % Math.max(open.length, 1)];
            if (!l) continue;
            const t = l.res.tokens;
            if (c.mode === 'exact') {
              const sum = Math.floor(t * c.frac);
              const inTok = Math.floor(sum / 2);
              await env.gate.settle(l.res, {
                kind: 'ok',
                text: '{}',
                usage: { kind: 'exact', input_tokens: inTok, output_tokens: sum - inTok },
              });
              l.charged = sum;
            } else if (c.mode === 'overrun') {
              const sum = t + 1 + Math.floor(t * c.frac);
              await env.gate.settle(l.res, {
                kind: 'ok',
                text: '{}',
                usage: { kind: 'exact', input_tokens: sum, output_tokens: 0 },
              });
              l.charged = sum;
              overrunBuilds = new Set([...overrunBuilds, l.res.build_id]);
            } else if (c.mode === 'unknown') {
              await env.gate.settle(l.res, { kind: 'usage_unknown', cause: 'x' });
              l.charged = t;
            } else {
              await env.gate.settle(l.res, { kind: 'aborted' });
              l.charged = t;
            }
            l.settled = true;
          } else if (c.k === 'crash') {
            const open = live.filter((l) => !l.settled && !l.crashed);
            const l = open[c.pick % Math.max(open.length, 1)];
            if (l) l.crashed = true; // 进程死亡:永不结算,全额留账
          } else if (c.k === 'restart') {
            env = mk();
          } else {
            clock.advance(c.ms);
          }
        }

        // 参考模型:每个预留的 charged(已结算=结算额,否则=预留全额)按 build / 预留所属日汇总
        const byBuild = new Map<string, number>();
        const byDay = new Map<string, number>();
        for (const l of live) {
          byBuild.set(l.res.build_id, (byBuild.get(l.res.build_id) ?? 0) + l.charged);
          byDay.set(l.res.day, (byDay.get(l.res.day) ?? 0) + l.charged);
        }
        for (const b of BUILDS) {
          const u = await env.gate.usage(b);
          if (u.build_charged !== (byBuild.get(b) ?? 0))
            failures.push(`build ${b}: ledger ${u.build_charged} != model ${byBuild.get(b) ?? 0}`);
          if (u.day_charged !== (byDay.get(u.day) ?? 0))
            failures.push(
              `day ${u.day}: ledger ${u.day_charged} != model ${byDay.get(u.day) ?? 0}`,
            );
          const v = await env.gate.verdict(b);
          const hasOverrun = v.violations.some((x) => x.code === 'overrun');
          if (overrunBuilds.has(b) && !hasOverrun) failures.push(`overrun lost in ${b}`);
          if (!overrunBuilds.has(b) && hasOverrun) failures.push(`spurious overrun in ${b}`);
        }
        if (overrunBuilds.size === 0) {
          for (const [b, n] of byBuild)
            if (n > CAPS.build_max_tokens) failures.push(`build ${b} charged ${n} > cap`);
          for (const [d, n] of byDay)
            if (n > CAPS.daily_max_tokens) failures.push(`day ${d} charged ${n} > cap`);
        }
        expect(failures.join(' ; ')).toBe('');
      }),
      RUNS,
    );
  }, 180_000);

  it('负例见证:模型把超时按 0 计(M-BUDGET-TIMEOUT 同类错误)时,与账本不再相等', async () => {
    const mem = new MemFs();
    const env = makeBudgetEnv({ mem, budget: { ...BUDGET, ...CAPS } });
    const r = await env.gate.reserve({
      build_id: 'b1',
      call_id: 'w1',
      attempt: 1,
      purpose: 'extract',
      input_upper: 200,
      output_cap: 100,
    });
    if (r.kind !== 'reserved') throw new Error('expected reserved');
    await env.gate.settle(r, { kind: 'aborted' });
    expect((await env.gate.usage('b1')).build_charged).toBe(300);
    expect((await env.gate.usage('b1')).build_charged).not.toBe(0);
  });
});
