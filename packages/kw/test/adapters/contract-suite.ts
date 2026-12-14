import { afterEach, describe, expect, it } from 'vitest';
import type { ModelAdapter, ModelRequest, ModelResult } from '../../src/ports/model.js';

/**
 * 适配器契约套件(放行线 1):同一份断言跑 fake、gateway@stub、claude-api@stub。
 * 套件只经 `ModelAdapter` 与下面的 Session 观测口;后端怎么摆(脚本 / cassette)由 Harness 负责。
 */
export type Arrange =
  | 'ok'
  | 'policy_refusal'
  | 'rate_limit'
  | 'server_error'
  | 'network'
  | 'protocol_error'
  | 'garbage'
  | 'hang';

export type Session = {
  adapter: ModelAdapter;
  request(over?: Partial<ModelRequest>): ModelRequest;
  /** 后端被触达的次数(fake:脚本步进;真适配器:桩连接数)。零 = 没有任何外发。 */
  reached(): number;
  /** 后端看到的 call_id 序列;fake 没有线,undefined。 */
  seenCallIds?(): string[];
  /** 客户端在响应完成前断开的次数;fake 没有线,undefined。 */
  closedEarly?(): number;
  /** 凭据来源被取用的次数;fake 没有凭据,undefined。 */
  secretCalls?(): number;
  close(): Promise<void>;
};
export type Harness = {
  name: string;
  /** fake 的 `bound` 也是 enforced;真适配器同。 */
  open(arrange: Arrange): Promise<Session>;
  /** 真适配器按 16.3 不产出 usage_unknown 种类,套件据此改断言(差异原因见用例)。 */
  emitsUsageUnknownKind: boolean;
  /** 真适配器的 inputUpperBound 比 fake 多出 WIRE_OVERHEAD。 */
  overhead: number;
  /** 预先 aborted 时后端是否保证零触达:真适配器 true;fake 先步进脚本再看 signal(§6.5 既有语义),为 false。 */
  preAbortZeroReach: boolean;
};

const bytes = (s: string): number => new TextEncoder().encode(s).length;
const never = (): AbortSignal => new AbortController().signal;
const UNK = { kind: 'unknown' } as const;

export function runAdapterContract(h: Harness): void {
  describe(`适配器契约套件:${h.name}`, () => {
    const live: Session[] = [];
    const open = async (a: Arrange): Promise<Session> => {
      const s = await h.open(a);
      live.push(s);
      return s;
    };
    afterEach(async () => {
      for (const s of live.splice(0)) await s.close();
    });

    it('C1.1 五种结果形状:ok / policy_refusal / retryable(三个 cause)/ protocol_error 都可达,且形状合法', async () => {
      const shapes: Array<[Arrange, (r: ModelResult) => void]> = [
        ['ok', (r) => expect(r.kind).toBe('ok')],
        ['policy_refusal', (r) => expect(r.kind).toBe('policy_refusal')],
        ['rate_limit', (r) => expect(r).toMatchObject({ kind: 'retryable', cause: 'rate_limit' })],
        [
          'server_error',
          (r) => expect(r).toMatchObject({ kind: 'retryable', cause: 'server_error' }),
        ],
        ['network', (r) => expect(r).toMatchObject({ kind: 'retryable', cause: 'network' })],
        ['protocol_error', (r) => expect(r.kind).toBe('protocol_error')],
      ];
      for (const [a, check] of shapes) {
        const s = await open(a);
        const r = await s.adapter.call(s.request(), never());
        check(r);
        if (r.kind !== 'usage_unknown') expect(['exact', 'unknown']).toContain(r.usage.kind);
      }
    });

    it('C1.1 usage_unknown 种类:fake 可达;真适配器按 16.3 改走 ok{usage:unknown}(结算同为全额),不产出该种类', async () => {
      const s = await open('garbage');
      const r = await s.adapter.call(s.request(), never());
      expect(
        h.emitsUsageUnknownKind
          ? ['usage_unknown', 'ok', 'protocol_error']
          : ['ok', 'protocol_error'],
      ).toContain(r.kind);
      if (!h.emitsUsageUnknownKind) expect(r.kind).not.toBe('usage_unknown');
    });

    it('C1.2 bound=enforced;inputUpperBound ≥ utf8 字节 + overhead,且对输入单调不减', async () => {
      const s = await open('ok');
      const a = s.adapter;
      expect(a.bound).toBe('enforced');
      const r = { system: 'S é', user: 'u中'.repeat(10) };
      expect(a.inputUpperBound(r)).toBeGreaterThanOrEqual(
        bytes(r.system) + bytes(r.user) + h.overhead,
      );
      let prev = -1;
      for (const n of [0, 1, 2, 10, 1000]) {
        const v = a.inputUpperBound({ system: 's', user: 'x'.repeat(n) });
        expect(v).toBeGreaterThanOrEqual(prev);
        prev = v;
      }
    });

    it('C1.3 call_id 无幂等:同 call_id 两次 call = 两次执行;真适配器线上头 x-kw-call-id 等于它(M-ADAPTER-CALLID)', async () => {
      const s = await open('ok');
      const r1 = await s.adapter.call(s.request({ call_id: 'same' }), never());
      const r2 = await s.adapter.call(s.request({ call_id: 'same' }), never());
      expect(r1.kind).toBe('ok');
      expect(r2.kind).toBe('ok');
      expect(s.reached()).toBe(2);
      if (s.seenCallIds) expect(s.seenCallIds()).toEqual(['same', 'same']);
    });

    it('C1.4 预先 aborted:零外发,返回 retryable{timeout}(M-ADAPTER-ABORT)', async () => {
      const s = await open('ok');
      const ac = new AbortController();
      ac.abort();
      const r = await s.adapter.call(s.request(), ac.signal);
      expect(r).toMatchObject({ kind: 'retryable', cause: 'timeout' });
      if (h.preAbortZeroReach) expect(s.reached()).toBe(0);
      // 适配器自己的预先 aborted 短路:凭据来源零调用(传输层同样会拒绝已中止信号,只靠这条才能把两层分开)
      if (s.secretCalls) expect(s.secretCalls()).toBe(0);
    });

    it('C1.4 飞行中 abort:返回 retryable{timeout},真适配器的连接被销毁(桩 closedEarly=1)', async () => {
      const s = await open('hang');
      const ac = new AbortController();
      const p = s.adapter.call(s.request(), ac.signal);
      await new Promise((r) => setTimeout(r, 50));
      ac.abort();
      expect(await p).toMatchObject({ kind: 'retryable', cause: 'timeout' });
      if (s.closedEarly) {
        const t0 = Date.now();
        while (s.closedEarly() < 1 && Date.now() - t0 < 2000)
          await new Promise((r) => setTimeout(r, 10));
        expect(s.closedEarly()).toBe(1);
      }
    });

    it('C1.5 畸形响应 / 连接 reset:只返回结果联合,不抛(M-ADAPTER-NOTHROW)', async () => {
      for (const a of ['garbage', 'network'] as const) {
        const s = await open(a);
        await expect(s.adapter.call(s.request(), never())).resolves.toBeDefined();
      }
    });

    it('C1.6 无 voucher / 无授权 / purpose 不符:不发送(零外发),返回 protocol_error', async () => {
      const s = await open('ok');
      const good = s.request();
      const noVoucher = { ...good, voucher: undefined } as unknown as ModelRequest;
      const noAuth = { ...good, auth: undefined } as unknown as ModelRequest;
      const wrongPurpose = {
        ...s.request({ purpose: 'extract' }),
        purpose: 'verify',
      } as ModelRequest;
      for (const r of [noVoucher, noAuth, wrongPurpose]) {
        const out = await s.adapter.call(r, never());
        expect(out).toMatchObject({ kind: 'protocol_error', usage: UNK });
      }
      expect(s.reached()).toBe(0);
    });

    it('同一 voucher 第二次 call:拒绝(voucher_reused),只发送一次', async () => {
      const s = await open('ok');
      const r = s.request();
      expect((await s.adapter.call(r, never())).kind).toBe('ok');
      expect(await s.adapter.call(r, never())).toMatchObject({
        kind: 'protocol_error',
        code: 'voucher_reused',
      });
      expect(s.reached()).toBe(1);
    });
  });
}
