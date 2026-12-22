import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createHttpTransport } from '../../src/adapters/http-transport.js';
import { TransportError } from '../../src/ports/http.js';
import type { HttpTransport, WireRequest } from '../../src/ports/http.js';
import { makeHttpEnv } from '../helpers/http-adapter-env.js';
import type { HttpEnv } from '../helpers/http-adapter-env.js';
import { parseCassette, startReplayServer } from '../helpers/replay-server.js';
import type { ReplayServer } from '../helpers/replay-server.js';

/**
 * KW5 网络护栏(CONTRACT §19.26-ng):传输层「未发出」判定。分界 = https 的 `secureConnect` / http 的 `connect`;
 * 界前失败带 `notSent:true`,界后一律 false。只连回环(地址运行时拼装,A10);凭据值运行时拼装。
 */
const LOOP = ['127', '0', '0', '1'].join('.');
const CRED = { name: 'x-test-cred', value: ['cred', 'for', 'netguard', 'only'].join('-') };
const MARKER = 'netguard-payload-marker';
const REQ: WireRequest = {
  path: '/chat',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ msg: MARKER }),
};
const CAP = 64 * 1024;
const sig = (): AbortSignal => new AbortController().signal;

const replays: ReplayServer[] = [];
const raws: net.Server[] = [];
const rawSocks = new Set<net.Socket>();
const envs: HttpEnv[] = [];
afterEach(async () => {
  for (const s of replays.splice(0)) await s.close({ allowMismatch: true }).catch(() => undefined);
  for (const s of rawSocks) s.destroy();
  rawSocks.clear();
  for (const s of raws.splice(0)) await new Promise<void>((r) => s.close(() => r()));
  for (const e of envs.splice(0))
    await e.server.close({ allowMismatch: true }).catch(() => undefined);
});

/** 原始 TCP 桩:接受连接后按 `onConn` 处理;记录收到的全部字节。 */
async function rawServer(
  onConn: (s: net.Socket) => void,
): Promise<{ origin: (scheme: string) => string; bytes: () => Buffer; conns: () => number }> {
  const got: Buffer[] = [];
  let conns = 0;
  const srv = net.createServer((s) => {
    conns++;
    rawSocks.add(s);
    s.on('data', (c: Buffer) => got.push(c));
    s.on('error', () => undefined);
    onConn(s);
  });
  raws.push(srv);
  await new Promise<void>((r) => srv.listen(0, LOOP, () => r()));
  const port = (srv.address() as net.AddressInfo).port;
  return {
    origin: (scheme) => `${scheme}://${LOOP}:${port}`,
    bytes: () => Buffer.concat(got),
    conns: () => conns,
  };
}
const errOf = async (p: Promise<unknown>): Promise<TransportError> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof TransportError) return e;
    throw e;
  }
  throw new Error('expected TransportError');
};
const post = (endpoint: string, signal = sig()): Promise<unknown> =>
  createHttpTransport({ allowLoopbackHttp: true }).post(endpoint, REQ, CRED, signal, {
    maxResponseBytes: CAP,
  });

describe('传输层:界前失败 = 未发出(M-NETGUARD-TRANSPORT-BOUNDARY)', () => {
  it('连接被拒(端口无人监听):network + notSent', async () => {
    const s = await rawServer(() => undefined);
    const origin = s.origin('http');
    await new Promise<void>((r) => (raws.pop() as net.Server).close(() => r()));
    const e = await errOf(post(origin));
    expect(e.kind).toBe('network');
    expect(e.notSent).toBe(true);
  });
  it('https 握手被对端掐断(TCP 已连上,TLS 未完成):network + notSent;对端从未收到请求体', async () => {
    const s = await rawServer((sock) => sock.once('data', () => sock.destroy()));
    const e = await errOf(post(s.origin('https')));
    expect(e.kind).toBe('network');
    expect(e.notSent).toBe(true);
    expect(s.conns()).toBe(1);
    expect(s.bytes().length).toBeGreaterThan(0); // 只有握手字节
    expect(s.bytes().toString('latin1')).not.toContain(MARKER);
    expect(s.bytes().toString('latin1')).not.toContain(CRED.value);
  });
  it('https 对端接受后立即关闭(未读任何字节):network + notSent', async () => {
    const s = await rawServer((sock) => sock.end());
    const e = await errOf(post(s.origin('https')));
    expect(e.kind).toBe('network');
    expect(e.notSent).toBe(true);
  });
  it('零连接的本地拒绝:bad_request / insecure_origin 带 notSent;预先 aborted 不带', async () => {
    const t = createHttpTransport({ allowLoopbackHttp: false });
    const s = await rawServer(() => undefined);
    const insecure = await errOf(
      t.post(s.origin('http'), REQ, CRED, sig(), { maxResponseBytes: CAP }),
    );
    expect([insecure.kind, insecure.notSent]).toEqual(['insecure_origin', true]);
    const badPath = await errOf(
      t.post(s.origin('https'), { ...REQ, path: 'no-slash' }, CRED, sig(), {
        maxResponseBytes: CAP,
      }),
    );
    expect([badPath.kind, badPath.notSent]).toEqual(['bad_request', true]);
    const ac = new AbortController();
    ac.abort();
    const pre = await errOf(
      t.post(s.origin('https'), REQ, CRED, ac.signal, { maxResponseBytes: CAP }),
    );
    expect([pre.kind, pre.notSent]).toEqual(['aborted', false]);
    expect(s.conns()).toBe(0);
  });
});

describe('传输层:界后失败 = 可能已写出(fail-closed)', () => {
  it('http 已连上、对端读完请求后 reset:network,notSent = false', async () => {
    const A = await startReplayServer(
      parseCassette({ steps: [{ respond: { status: 200, reset: true } }] }),
      {
        expectCred: CRED,
      },
    );
    replays.push(A);
    const e = await errOf(post(A.origin));
    expect(e.kind).toBe('network');
    expect(e.notSent).toBe(false);
    expect(A.requests).toHaveLength(1);
  });
  it('http 已连上、对端收到首批字节即断开(请求体可能只写出一部分):notSent = false', async () => {
    const s = await rawServer((sock) => sock.once('data', () => sock.destroy()));
    const e = await errOf(post(s.origin('http')));
    expect(e.kind).toBe('network');
    expect(e.notSent).toBe(false);
  });
  it('飞行中 abort(已连上):aborted,notSent = false(M-NETGUARD-TRANSPORT-NETWORK-ONLY)', async () => {
    const s = await rawServer(() => undefined); // 收下请求,永不回应
    const ac = new AbortController();
    const p = post(s.origin('http'), ac.signal);
    const t0 = Date.now();
    while (s.bytes().length === 0 && Date.now() - t0 < 3000)
      await new Promise((r) => setTimeout(r, 5));
    ac.abort();
    const e = await errOf(p);
    expect([e.kind, e.notSent]).toEqual(['aborted', false]);
  });
  it('响应体超限:body_too_large,notSent = false', async () => {
    const A = await startReplayServer(
      parseCassette({ steps: [{ respond: { status: 200, body: 'x'.repeat(500) } }] }),
      {
        expectCred: CRED,
      },
    );
    replays.push(A);
    const e = await errOf(
      createHttpTransport({ allowLoopbackHttp: true }).post(A.origin, REQ, CRED, sig(), {
        maxResponseBytes: 10,
      }),
    );
    expect([e.kind, e.notSent]).toEqual(['body_too_large', false]);
  });
});

describe('适配器映射(M-NETGUARD-ADAPTER-MAP):只有 notSent === true 才带 usage not_sent', () => {
  const NS = { kind: 'not_sent' } as const;
  const UNK = { kind: 'unknown' } as const;
  const mkT = (e: TransportError): HttpTransport => ({ post: () => Promise.reject(e) });
  const cases: Array<[string, TransportError, unknown]> = [
    [
      'network + notSent',
      new TransportError('network', { notSent: true }),
      { kind: 'retryable', cause: 'network', usage: NS },
    ],
    [
      'network 不带 notSent',
      new TransportError('network'),
      { kind: 'retryable', cause: 'network', usage: UNK },
    ],
    [
      'bad_request + notSent',
      new TransportError('bad_request', { notSent: true }),
      { kind: 'protocol_error', code: 'bad_request', usage: NS },
    ],
    [
      'insecure_origin + notSent',
      new TransportError('insecure_origin', { notSent: true }),
      { kind: 'protocol_error', code: 'insecure_origin', usage: NS },
    ],
    [
      'body_too_large 即便误带 notSent',
      new TransportError('body_too_large', { notSent: true }),
      { kind: 'protocol_error', code: 'body_too_large', usage: UNK },
    ],
    [
      'aborted 即便误带 notSent -> 超时',
      new TransportError('aborted', { notSent: true }),
      { kind: 'retryable', cause: 'timeout', usage: UNK },
    ],
  ];
  it.each(cases)('%s', async (_n, err, want) => {
    const e = await makeHttpEnv(
      'gateway',
      { steps: [{ respond: { status: 200 } }] },
      { transport: mkT(err) },
    );
    envs.push(e);
    expect(await e.adapter.call(e.req(), sig())).toEqual(want);
  });
  it('notSent 字段只认布尔真值:构造参数给非布尔 -> false', () => {
    expect(new TransportError('network', { notSent: 'yes' as unknown as boolean }).notSent).toBe(
      false,
    );
    expect(new TransportError('network').notSent).toBe(false);
  });
});
