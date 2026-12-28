/**
 * KW6 6b3-5 Worker 生产发送端(`worker/fetch-send.ts`):只发 GET、只发往绑定的端点、`host` 头一致且不交给平台、
 * 不跟随重定向、整请求时限、应答体上限、错误不回显。平台 `fetch` 是注入的假件,不出进程。
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { HttpTimeout } from '../../src/object/s3.js';
import type { HttpRequest } from '../../src/object/s3.js';
import { KwError } from '../../src/ports/errors.js';
import { WorkerSendError, createFetchSend, originHost } from '../../worker/fetch-send.js';
import type { FetchLike } from '../../worker/fetch-send.js';
import { holds } from '../helpers/prop.js';

const SCHEME = ['https', ''].join(':');
const PLAIN = ['http', ''].join(':');
const HOST = 'a1a1.r2.example.invalid';
const ORIGIN = `${SCHEME}//${HOST}`;
const SIG = ['author', 'ization'].join('');

type Call = { url: string; init: Parameters<FetchLike>[1] };

/** 记录每次调用的假 `fetch`;`answer` 决定应答。 */
function fakeFetch(answer: (c: Call) => Promise<Response> | Response = () => new Response('ok')) {
  const calls: Call[] = [];
  const f: FetchLike = async (url, init) => {
    const c = { url, init };
    calls.push(c);
    return answer(c);
  };
  return { f, calls };
}

const getReq = (over: Partial<HttpRequest> = {}): HttpRequest => ({
  method: 'GET',
  origin: ORIGIN,
  path: '/kw-demo/owner',
  headers: { host: HOST, 'x-amz-date': '20260601T080000Z', [SIG]: 'AWS4-HMAC-SHA256 sig' },
  body: new Uint8Array(0),
  ...over,
});

/** 结局投影:成功 -> 状态;失败 -> 错误种类(只比封闭枚举)。 */
async function outcome(p: Promise<unknown>): Promise<string> {
  try {
    const r = (await p) as { status: number };
    return `ok:${r.status}`;
  } catch (e) {
    if (e instanceof KwError) return `${e.code}:${String(e.detail['reason'])}`;
    if (e instanceof HttpTimeout) return 'timeout';
    if (e instanceof WorkerSendError) return `send:${e.kind}`;
    return 'other';
  }
}

/** 在 `ms` 内收敛否(未收敛 -> 'still-pending',时限失效的变异由此判红)。 */
const within = <T>(p: Promise<T>, ms: number): Promise<T | 'still-pending'> =>
  Promise.race([p, new Promise<'still-pending'>((r) => setTimeout(() => r('still-pending'), ms))]);

/** 尊重中止信号、永不应答的 `fetch`。 */
const hanging: FetchLike = (_u, init) =>
  new Promise((_r, reject) => {
    init.signal.addEventListener('abort', () => reject(new Error(`aborted ${HOST}`)));
  });

describe('Worker 发送端(fetch-send,6b3-5)', () => {
  it('GET 发往绑定端点:URL = origin + 路径,host 头不交给平台,其余头原样,不跟随重定向', async () => {
    const { f, calls } = fakeFetch(
      () => new Response('body-bytes', { status: 200, headers: { ETag: '"e1"' } }),
    );
    const send = createFetchSend({ origin: ORIGIN, fetch: f });
    const r = await send(getReq({ path: '/kw-demo?list-type=2&prefix=releases%2F' }));
    expect(calls).toHaveLength(1);
    const c = calls[0] as Call;
    expect(c.url).toBe(`${ORIGIN}/kw-demo?list-type=2&prefix=releases%2F`);
    expect(c.init.method).toBe('GET');
    expect(Object.keys(c.init.headers).sort()).toEqual([SIG, 'x-amz-date'].sort());
    expect(c.init.redirect).toBe('manual');
    expect(c.init.signal).toBeInstanceOf(AbortSignal);
    expect([r.status, r.headers['etag'], new TextDecoder().decode(r.body)]).toEqual([
      200,
      '"e1"',
      'body-bytes',
    ]);
  });

  // MUTATION-ANCHOR(测试侧): M-WK-SEND-GET-ONLY
  it('M-WK-SEND-GET-ONLY:PUT 与带请求体的 GET 零请求即拒', async () => {
    const { f, calls } = fakeFetch();
    const send = createFetchSend({ origin: ORIGIN, fetch: f });
    expect(await outcome(send(getReq({ method: 'PUT', body: new Uint8Array([1]) })))).toBe(
      'E_INTERNAL:worker_send',
    );
    expect(await outcome(send(getReq({ method: 'PUT' })))).toBe('E_INTERNAL:worker_send');
    expect(await outcome(send(getReq({ body: new Uint8Array([1]) })))).toBe(
      'E_INTERNAL:worker_send',
    );
    expect(calls).toHaveLength(0);
  });

  it('M-WK-SEND-ORIGIN:别的 origin(端口、方案、带路径)与不合文法的路径零请求即拒', async () => {
    const { f, calls } = fakeFetch();
    const send = createFetchSend({ origin: ORIGIN, fetch: f });
    for (const origin of [
      `${ORIGIN}:8443`,
      `${PLAIN}//${HOST}`,
      `${ORIGIN}/`,
      `${SCHEME}//other.example.invalid`,
    ])
      expect(await outcome(send(getReq({ origin }))), origin).toBe('E_INTERNAL:worker_send');
    for (const path of ['kw-demo/owner', '/kw demo', '/kw-demo/\nx', ''])
      expect(await outcome(send(getReq({ path }))), JSON.stringify(path)).toBe(
        'E_INTERNAL:worker_send',
      );
    expect(calls).toHaveLength(0);
  });

  it('M-WK-SEND-HOST:host 头缺失或不等于端点主机、头名或值不合文法,零请求即拒', async () => {
    const { f, calls } = fakeFetch();
    const send = createFetchSend({ origin: ORIGIN, fetch: f });
    const base = getReq();
    const noHost = Object.fromEntries(Object.entries(base.headers).filter(([k]) => k !== 'host'));
    for (const headers of [
      noHost,
      { ...base.headers, host: 'other.example.invalid' },
      { ...base.headers, host: `${HOST}:443` },
      { ...base.headers, 'X-Upper': 'v' },
      { ...base.headers, 'x-bad': 'v\r\nx: y' },
    ])
      expect(await outcome(send(getReq({ headers }))), JSON.stringify(headers)).toBe(
        'E_INTERNAL:worker_send',
      );
    expect(calls).toHaveLength(0);
  });

  it('构造:端点不是 https origin -> E_CONFIG,不建发送端;选项越界 -> E_INTERNAL', () => {
    const { f } = fakeFetch();
    for (const origin of [
      `${PLAIN}//${HOST}`,
      `${ORIGIN}/x`,
      `${SCHEME}//u:p@${HOST}`,
      `${SCHEME}//${HOST}:0`,
      `${SCHEME}//[::1]`,
      'nonsense',
    ]) {
      expect(originHost(origin), origin).toBeNull();
      expect(() => createFetchSend({ origin, fetch: f }), origin).toThrow(KwError);
    }
    expect(originHost(ORIGIN)).toBe(HOST);
    expect(() => createFetchSend({ origin: ORIGIN, fetch: f, timeoutMs: 0 })).toThrow(KwError);
    expect(() => createFetchSend({ origin: ORIGIN, fetch: f, maxResponseBytes: -1 })).toThrow(
      KwError,
    );
  });

  it('M-WK-SEND-NO-REDIRECT:3xx 原样交回,只发一次', async () => {
    const { f, calls } = fakeFetch(
      () =>
        new Response('', { status: 307, headers: { location: `${SCHEME}//elsewhere.invalid/` } }),
    );
    const send = createFetchSend({ origin: ORIGIN, fetch: f });
    const r = await send(getReq());
    expect(r.status).toBe(307);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init.redirect).toBe('manual');
  });

  it('M-WK-SEND-TIMEOUT:应答头不来 / 应答体停住,到时 HttpTimeout 并中止', async () => {
    const send = createFetchSend({ origin: ORIGIN, fetch: hanging, timeoutMs: 40 });
    expect(await within(outcome(send(getReq())), 2000)).toBe('timeout');

    let aborted = false;
    const stalled: FetchLike = async (_u, init) => {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array([1, 2]));
          init.signal.addEventListener('abort', () => {
            aborted = true;
            c.error(new Error(`aborted ${HOST}`));
          });
        },
      });
      return new Response(body, { status: 200 });
    };
    const send2 = createFetchSend({ origin: ORIGIN, fetch: stalled, timeoutMs: 40 });
    expect(await within(outcome(send2(getReq())), 2000)).toBe('timeout');
    expect(aborted).toBe(true);
  });

  it('M-WK-SEND-BODY-CAP:声明长度超限、累计超限都拒,累计超限时取消读取', async () => {
    const declared: FetchLike = async () =>
      new Response('x'.repeat(10), { headers: { 'content-length': '10' } });
    expect(
      await outcome(
        createFetchSend({ origin: ORIGIN, fetch: declared, maxResponseBytes: 9 })(getReq()),
      ),
    ).toBe('send:body_too_large');

    let cancelled = false;
    let pulls = 0;
    const streamed: FetchLike = async () =>
      new Response(
        new ReadableStream<Uint8Array>(
          {
            pull(c) {
              pulls++;
              // 有限但远超上限:上限失效时这里得到一个成功应答(断言失败),而不是读到内存耗尽
              if (pulls > 1000) c.close();
              else c.enqueue(new Uint8Array(4));
            },
            cancel() {
              cancelled = true;
            },
          },
          { highWaterMark: 0 },
        ),
      );
    expect(
      await outcome(
        createFetchSend({ origin: ORIGIN, fetch: streamed, maxResponseBytes: 10 })(getReq()),
      ),
    ).toBe('send:body_too_large');
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(10);
    // 恰在上限:收下
    const exact: FetchLike = async () => new Response(new Uint8Array(10));
    expect(
      await outcome(
        createFetchSend({ origin: ORIGIN, fetch: exact, maxResponseBytes: 10 })(getReq()),
      ),
    ).toBe('ok:200');
  });

  // MUTATION-ANCHOR(测试侧): M-WK-SEND-BODY-CAP
  it('M-WK-SEND-BODY-CAP:分块、未声明长度、总长恰超上限 1 字节 -> 拒并取消读取', async () => {
    let cancelled = false;
    let at = 0;
    const sizes = [4, 4, 3];
    const justOver: FetchLike = async () =>
      new Response(
        new ReadableStream<Uint8Array>(
          {
            pull(c) {
              const n = sizes[at++];
              if (n === undefined) c.close();
              else c.enqueue(new Uint8Array(n));
            },
            cancel() {
              cancelled = true;
            },
          },
          { highWaterMark: 0 },
        ),
      );
    expect(
      await outcome(
        createFetchSend({ origin: ORIGIN, fetch: justOver, maxResponseBytes: 10 })(getReq()),
      ),
    ).toBe('send:body_too_large');
    expect(cancelled).toBe(true);
  });

  it('M-WK-SEND-NOECHO:平台错误文本(含主机与签名头)不转述,只抛固定消息', async () => {
    const leak = `connect failed ${HOST} ${SIG}=planted-value`;
    const boom: FetchLike = async () => {
      throw new Error(leak);
    };
    let caught: unknown;
    try {
      await createFetchSend({ origin: ORIGIN, fetch: boom })(getReq());
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(WorkerSendError);
    expect((caught as WorkerSendError).kind).toBe('network');
    const text = `${String(caught)} ${(caught as Error).stack ?? ''} ${JSON.stringify(caught)}`;
    expect(text).not.toContain(HOST);
    expect(text).not.toContain('planted-value');
    expect((caught as { cause?: unknown }).cause).toBeUndefined();

    const badBody: FetchLike = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.error(new Error(leak));
          },
        }),
      );
    const r = await outcome(createFetchSend({ origin: ORIGIN, fetch: badBody })(getReq()));
    expect(r).toBe('send:network');
  });

  it('属性:任意请求,平台 fetch 被调用当且仅当 GET、无体、origin 相同、路径与头合文法、host 一致;调用时不带 host 头', async () => {
    const methods = fc.constantFrom('GET', 'PUT');
    const origins = fc.constantFrom(ORIGIN, `${ORIGIN}:444`, `${PLAIN}//${HOST}`);
    const paths = fc.constantFrom('/kw-demo/owner', '/kw-demo?list-type=2', 'kw-demo', '/a b');
    const hosts = fc.constantFrom<string | undefined>(HOST, 'evil.example.invalid', undefined);
    const bodies = fc.constantFrom(0, 1);
    await holds(
      fc.asyncProperty(methods, origins, paths, hosts, bodies, async (m, o, p, h, b) => {
        const { f, calls } = fakeFetch();
        const send = createFetchSend({ origin: ORIGIN, fetch: f });
        const headers: Record<string, string> = { 'x-amz-date': '20260601T080000Z' };
        if (h !== undefined) headers['host'] = h;
        const req = {
          method: m,
          origin: o,
          path: p,
          headers,
          body: new Uint8Array(b),
        } as HttpRequest;
        const r = await outcome(send(req));
        const valid =
          m === 'GET' &&
          b === 0 &&
          o === ORIGIN &&
          p.startsWith('/') &&
          !p.includes(' ') &&
          h === HOST;
        expect(calls.length).toBe(valid ? 1 : 0);
        expect(r).toBe(valid ? 'ok:200' : 'E_INTERNAL:worker_send');
        for (const c of calls) expect(Object.keys(c.init.headers)).not.toContain('host');
      }),
    );
  });
});
