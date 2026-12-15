import { afterEach, describe, expect, it } from 'vitest';
import { startReplayServer, parseCassette } from '../helpers/replay-server.js';
import type { ReplayServer } from '../helpers/replay-server.js';
import { KEY, VENDORS } from '../helpers/http-adapter-env.js';
import type { Variant as Kind } from '../helpers/http-adapter-env.js';
import { callOf, composeReal } from '../helpers/real-compose-env.js';
import type { RealCompose } from '../helpers/real-compose-env.js';

/**
 * T7 在桩上复跑(CONTRACT §13.1;S1 方案):T7.1 / .2 / .3 / .4 / .8 / .9 对真适配器 + 回环桩。
 * T7.11a/b 由 approval-e2e 的 C3.1 / C3.2 / C3.3 经同一组合根覆盖。
 * 不复跑 T7.5 / .6 / .7 / .10 / .12:账本 / 管线层语义,与适配器种类无关(理由见方案 §6)。
 */
const live: ReplayServer[] = [];
const stub = async (kind: Kind, steps: unknown[]): Promise<ReplayServer> => {
  const s = await startReplayServer(parseCassette({ steps }), {
    expectCred: VENDORS[kind].auth(KEY),
  });
  live.push(s);
  return s;
};
afterEach(async () => {
  for (const s of live.splice(0)) await s.close({ allowMismatch: true }).catch(() => undefined);
});
const ok = (kind: Kind, i = 1, o = 1, extra: Record<string, unknown> = {}): unknown => ({
  respond: {
    status: 200,
    body: JSON.stringify(VENDORS[kind].ok('T', VENDORS[kind].usage(i, o))),
    ...extra,
  },
});
const BIG = { call_max_tokens: 10 ** 6, build_max_tokens: 10 ** 7, daily_max_tokens: 10 ** 8 };
const reasons = (c: RealCompose): string[] =>
  c.ledger().flatMap((r) => (r.t === 'settle' ? [String((r as { reason: string }).reason)] : []));
const reserveOf = (c: RealCompose, out = 100): number =>
  c.approved.adapter.inputUpperBound({ system: '', user: 'u' }) + out;

describe.each(['gateway', 'claude-api', 'gateway-responses'] as const)(
  'T7 在桩上复跑:%s',
  (kind) => {
    it('T7.1 并发预留:预算只够一次预留,两个并发调用 -> 一个 denied,桩只收 1 次请求', async () => {
      const A = await stub(kind, [ok(kind, 1, 1, { delay_ms: 80 })]);
      const probe = await composeReal(kind, A.origin);
      const R = reserveOf(probe);
      const c = await composeReal(kind, A.origin, {
        budget: { budget: { ...BIG, call_max_tokens: R + 10, build_max_tokens: R + 10 } },
      });
      const [x, y] = await Promise.all([callOf(c, { id: 'a' }), callOf(c, { id: 'b' })]);
      const kinds = [x.kind, y.kind].sort();
      expect(kinds).toEqual(['denied', 'ok']);
      expect(A.requests).toHaveLength(1);
    });

    it('T7.2 超时(桩 hang):预留按 timeout_full 全额结算,连接被销毁(closedEarly)', async () => {
      const A = await stub(kind, [{ respond: { status: 200, hang: true } }]);
      const c = await composeReal(kind, A.origin, {
        budget: { budget: BIG },
        timeoutMs: 1000,
        maxAttempts: 1,
      });
      const p = callOf(c);
      const t0 = Date.now();
      while (A.requests.length < 1 && Date.now() - t0 < 3000)
        await new Promise((r) => setTimeout(r, 5));
      await c.budget.sched.advance(1000);
      expect(await p).toMatchObject({ kind: 'retryable', cause: 'timeout' });
      expect(reasons(c)).toEqual(['timeout_full']);
      const t1 = Date.now();
      while (A.closedEarly < 1 && Date.now() - t1 < 2000)
        await new Promise((r) => setTimeout(r, 5));
      expect(A.closedEarly).toBe(1);
    });

    it('T7.3 三次 429,预算只够两次 -> 第三次 denied,桩请求数 = 2', async () => {
      const A = await stub(kind, [
        { respond: { status: 429, headers: { 'retry-after': '0' }, body: '{}' } },
      ]);
      const probe = await composeReal(kind, A.origin);
      const R = reserveOf(probe);
      const c = await composeReal(kind, A.origin, {
        budget: {
          budget: {
            ...BIG,
            call_max_tokens: R + 5,
            build_max_tokens: 2 * R + 5,
            daily_max_tokens: 10 ** 8,
          },
        },
      });
      const r = await callOf(c);
      expect(r).toMatchObject({ kind: 'denied' });
      expect(A.requests).toHaveLength(2);
    });

    it('T7.4 超额用量(usage > 预留):按实际计,账本 overrun', async () => {
      const A = await stub(kind, [ok(kind, 10 ** 6, 10 ** 6)]);
      const c = await composeReal(kind, A.origin, { budget: { budget: BIG } });
      expect(await callOf(c)).toMatchObject({ kind: 'ok' });
      expect(reasons(c)).toEqual(['overrun']);
    });

    it('T7.8 用量缺失 / 非法 -> 全额(unknown_full);bound=none 的适配器 + 真语料被拒仍由 BudgetGate 保证(既有 T7.8)', async () => {
      const bad = { respond: { status: 200, body: JSON.stringify(VENDORS[kind].ok('T')) } };
      const A = await stub(kind, [bad]);
      const c = await composeReal(kind, A.origin, { budget: { budget: BIG } });
      expect(await callOf(c)).toMatchObject({ kind: 'ok', text: 'T', usage: { kind: 'unknown' } });
      expect(reasons(c)).toEqual(['unknown_full']);
    });

    it('T7.9 无 voucher 零连接(同 voucher 二次消费见契约套件)', async () => {
      const A = await stub(kind, [ok(kind)]);
      const c = await composeReal(kind, A.origin, { budget: { budget: BIG } });
      const sig = new AbortController().signal;
      const req = {
        purpose: 'extract',
        system: '',
        user: 'u',
        max_output_tokens: 10,
        call_id: 'raw',
      } as never;
      expect(await c.approved.adapter.call(req, sig)).toMatchObject({ kind: 'protocol_error' });
      expect(A.connections).toBe(0);
    });
  },
);
