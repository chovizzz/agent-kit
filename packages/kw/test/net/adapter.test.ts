import { afterEach, describe, expect, it } from 'vitest';
import { createHttpTransport } from '../../src/adapters/http-transport.js';
import { TransportError } from '../../src/ports/http.js';
import type { HttpTransport } from '../../src/ports/http.js';
import { KEY, VENDORS, makeHttpEnv } from '../helpers/http-adapter-env.js';
import type { HttpEnv, Kind } from '../helpers/http-adapter-env.js';

/** S2.2:HTTP 适配器 × 回环录放桩(放行线 2 的适配器半边;C2.1 / C2.2 / C2.4 / C2.5 / C2.6 / C2.7)。 */
const KINDS: Kind[] = ['gateway', 'claude-api'];
const live: HttpEnv[] = [];
const mk = async (...a: Parameters<typeof makeHttpEnv>): Promise<HttpEnv> => {
  const e = await makeHttpEnv(...a);
  live.push(e);
  return e;
};
afterEach(async () => {
  for (const e of live.splice(0))
    await e.server.close({ allowMismatch: true }).catch(() => undefined);
});
const sig = (): AbortSignal => new AbortController().signal;
const UNK = { kind: 'unknown' } as const;

describe.each(KINDS)('%s 适配器 × 桩', (kind) => {
  const v = VENDORS[kind];
  const okStep = (t = 'T', u = v.usage(3, 4)) => ({
    respond: { status: 200, body: JSON.stringify(v.ok(t, u)) },
  });

  it('C2.7 线上 max_tokens === req.max_output_tokens(桩 expect 断言);凭据头正确;体里无凭据;x-kw-call-id', async () => {
    const e = await mk(kind, {
      steps: [
        {
          expect: {
            path: v.path,
            json_eq: { [v.maxTokensKey]: 77 },
            headers_present: ['x-kw-call-id'],
          },
          ...okStep(),
        },
      ],
    });
    const r = await e.adapter.call(e.req({ max_output_tokens: 77, call_id: 'cid-9' }), sig());
    expect(r).toEqual({
      kind: 'ok',
      text: 'T',
      usage: { kind: 'exact', input_tokens: 3, output_tokens: 4 },
    });
    expect(e.server.requests[0]).toMatchObject({
      method: 'POST',
      credOk: true,
      captured: { 'x-kw-call-id': 'cid-9' },
    });
    expect(JSON.stringify(e.server.requests)).not.toContain(KEY);
    await e.server.close();
  });

  it('M-CRED-SPLIT / S2:凭据在发送瞬间才取(无授权 / 无 voucher 的拒绝路径一次都不取)', async () => {
    const e = await mk(kind, { steps: [okStep()] });
    await e.adapter.call({ ...e.req(), voucher: undefined } as never, sig());
    await e.adapter.call({ ...e.req(), auth: undefined } as never, sig());
    expect(e.secretCalls()).toBe(0);
    await e.adapter.call(e.req(), sig());
    await e.adapter.call(e.req(), sig());
    expect(e.secretCalls()).toBe(2);
  });

  it('S2:凭据缺失(secret 返回空 / 抛错)-> protocol_error,零外发,错误里不含凭据', async () => {
    for (const secret of [
      () => '',
      () => {
        throw new Error(`boom ${KEY}`);
      },
    ]) {
      const e = await mk(kind, { steps: [okStep()] }, { secret });
      const r = await e.adapter.call(e.req(), sig());
      expect(r.kind).toBe('protocol_error');
      expect(JSON.stringify(r)).not.toContain(KEY);
      expect(e.server.connections).toBe(0);
    }
  });

  it('M-HTTP-ORIGIN-FROM-AUTH:连接目标只取授权里的 endpoint;base_path 并在相对路径前', async () => {
    const A = await mk(kind, { steps: [okStep()] }, { basePath: '/gw/v9' });
    const B = await mk(kind, { steps: [okStep()] });
    await A.adapter.call(A.req(), sig());
    expect(A.server.requests.map((r) => r.path)).toEqual(['/gw/v9' + v.path]);
    expect(B.server.connections).toBe(0);
  });

  it('C2.1 429 + Retry-After:2 -> rate_limit{2000};桩只收 1 次请求', async () => {
    const e = await mk(kind, {
      steps: [{ respond: { status: 429, headers: { 'retry-after': '2' }, body: '{}' } }],
    });
    expect(await e.adapter.call(e.req(), sig())).toEqual({
      kind: 'retryable',
      cause: 'rate_limit',
      retry_after_ms: 2000,
      usage: UNK,
    });
    expect(e.server.requests).toHaveLength(1);
  });

  it('C2.2 5xx -> server_error;401/403/400 -> http_<n>,不重试(请求数 1)', async () => {
    for (const s of [500, 503, 529]) {
      const e = await mk(kind, { steps: [{ respond: { status: s, body: '{}' } }] });
      expect(await e.adapter.call(e.req(), sig())).toMatchObject({
        kind: 'retryable',
        cause: 'server_error',
      });
    }
    for (const s of [400, 401, 403]) {
      const e = await mk(kind, { steps: [{ respond: { status: s, body: '{"error":"policy"}' } }] });
      expect(await e.adapter.call(e.req(), sig())).toMatchObject({
        kind: 'protocol_error',
        code: `http_${s}`,
      });
      expect(e.server.requests).toHaveLength(1);
    }
  });

  it('C2.4 结构化拒绝 -> policy_refusal;未知 4xx 体里含 policy 字样不误判', async () => {
    const e = await mk(kind, {
      steps: [{ respond: { status: 200, body: JSON.stringify(v.refusal(v.usage(5, 0))) } }],
    });
    expect(await e.adapter.call(e.req(), sig())).toMatchObject({
      kind: 'policy_refusal',
      usage: { kind: 'exact', input_tokens: 5 },
    });
    // 未知 4xx(体里含 policy 字样)只是 protocol_error,不误判为策略拒绝
    for (const s of [404, 409, 422]) {
      const u = await mk(kind, { steps: [{ respond: { status: s, body: '{"error":"policy"}' } }] });
      expect(await u.adapter.call(u.req(), sig())).toMatchObject({
        kind: 'protocol_error',
        code: `http_${s}`,
      });
    }
  });

  it('C2.5 用量缺失 / 非法 -> ok + unknown(文本照常);超额用量仍是 exact(账本层判 overrun)', async () => {
    const bad = await mk(kind, {
      steps: [
        {
          respond: {
            status: 200,
            body: JSON.stringify(v.ok('T', { ...v.usage(1, 1), [v.inKey]: -1 })),
          },
        },
      ],
    });
    expect(await bad.adapter.call(bad.req(), sig())).toEqual({ kind: 'ok', text: 'T', usage: UNK });
    const over = await mk(kind, { steps: [okStep('T', v.usage(10 ** 7, 10 ** 7))] });
    expect(await over.adapter.call(over.req(), sig())).toMatchObject({
      usage: { kind: 'exact', input_tokens: 10 ** 7 },
    });
  });

  it('C2.6 响应体超限(分块无限流)-> body_too_large 且桩 closedEarly;上限 = min(4MiB, 8×max_output+64KiB)', async () => {
    const e = await mk(kind, {
      steps: [{ respond: { status: 200, chunks: { size: 8192, interval_ms: 1 } } }],
    });
    const r = await e.adapter.call(e.req({ max_output_tokens: 10 }), sig());
    expect(r).toEqual({ kind: 'protocol_error', code: 'body_too_large', usage: UNK });
    const t0 = Date.now();
    while (e.server.closedEarly < 1 && Date.now() - t0 < 2000)
      await new Promise((x) => setTimeout(x, 10));
    expect(e.server.closedEarly).toBe(1);
  });

  it('响应上限按 max_output_tokens 取:传给传输层的 maxResponseBytes = min(4MiB, 8×max+64KiB)', async () => {
    const seen: number[] = [];
    const inner = createHttpTransport({ allowLoopbackHttp: true });
    const spy: HttpTransport = {
      post: (ep, rq, c, s, l) => (seen.push(l.maxResponseBytes), inner.post(ep, rq, c, s, l)),
    };
    const e = await mk(kind, { steps: [okStep()] }, { transport: spy });
    await e.adapter.call(e.req({ max_output_tokens: 100 }), sig());
    await e.adapter.call(e.req({ max_output_tokens: 10 ** 9 }), sig());
    expect(seen).toEqual([8 * 100 + 64 * 1024, 4 * 1024 * 1024]);
  });

  it('3xx 指向 B:A 恰收 1 次、结果 redirect_blocked、B 零连接', async () => {
    const B = await mk(kind, { steps: [okStep()] });
    for (const s of [301, 302, 307, 308]) {
      const A = await mk(kind, {
        steps: [{ respond: { status: s, headers: { location: B.server.origin + v.path } } }],
      });
      expect(await A.adapter.call(A.req(), sig())).toEqual({
        kind: 'protocol_error',
        code: 'redirect_blocked',
        usage: UNK,
      });
      expect(A.server.requests).toHaveLength(1);
    }
    expect(B.server.connections).toBe(0);
    expect(B.server.bytesIn).toBe(0);
  });

  it('传输层异常映射:network / aborted / insecure_origin / bad_request -> 固定结果,不泄漏消息', async () => {
    const mkT = (kindE: ConstructorParameters<typeof TransportError>[0]): HttpTransport => ({
      post: () => Promise.reject(new TransportError(kindE)),
    });
    const expectMap: Array<[ConstructorParameters<typeof TransportError>[0], unknown]> = [
      ['network', { kind: 'retryable', cause: 'network', usage: UNK }],
      ['aborted', { kind: 'retryable', cause: 'timeout', usage: UNK }],
      ['body_too_large', { kind: 'protocol_error', code: 'body_too_large', usage: UNK }],
      ['insecure_origin', { kind: 'protocol_error', code: 'insecure_origin', usage: UNK }],
      ['bad_request', { kind: 'protocol_error', code: 'bad_request', usage: UNK }],
    ];
    for (const [k, want] of expectMap) {
      const e = await mk(kind, { steps: [okStep()] }, { transport: mkT(k) });
      expect(await e.adapter.call(e.req(), sig())).toEqual(want);
    }
    const weird = await mk(
      kind,
      { steps: [okStep()] },
      { transport: { post: () => Promise.reject(new Error(`leak ${KEY}`)) } },
    );
    const r = await weird.adapter.call(weird.req(), sig());
    expect(r.kind).toBe('protocol_error');
    expect(JSON.stringify(r)).not.toContain(KEY);
  });

  it('M-ADAPTER-OVERHEAD:inputUpperBound ≥ 线上请求体字节(含转义膨胀 / 非 ASCII / 控制字符 / 长模型名)', async () => {
    const longModel = 'm'.repeat(300);
    const e = await mk(
      kind,
      { steps: [okStep()] },
      { models: { extract: longModel, verify: longModel, curate: longModel } },
    );
    const inputs = [
      { system: '', user: 'x' },
      { system: 'sys', user: '"\\\n\t\u0001'.repeat(400) },
      { system: '中'.repeat(500), user: '\u{1F600}'.repeat(300) },
      { system: 'a'.repeat(5000), user: '\ud800 lone' },
    ];
    for (const i of inputs) {
      const before = e.server.requests.length;
      await e.adapter.call(e.req({ ...i, max_output_tokens: 4096 }), sig());
      const wire = e.server.requests[before]?.bodyLength ?? Infinity;
      expect(e.adapter.inputUpperBound(i), JSON.stringify(i).slice(0, 30)).toBeGreaterThanOrEqual(
        wire,
      );
    }
  });
});
