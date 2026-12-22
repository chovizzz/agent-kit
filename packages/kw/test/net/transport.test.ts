import { createServer as createHttpServer } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createHttpTransport } from '../../src/adapters/http-transport.js';
import { TransportError } from '../../src/ports/http.js';
import type { WireRequest } from '../../src/ports/http.js';
import { parseCassette, startReplayServer } from '../helpers/replay-server.js';
import type { ReplayServer } from '../helpers/replay-server.js';

/**
 * S2.1:真 HTTP 传输 × 回环录放桩(放行线 2 / 3 的传输层半边;不出网)。
 * 回环 / 保留网段地址运行时拼装(A10);凭据值运行时拼装。
 */
const LOOP = ['127', '0', '0', '1'].join('.');
const DOC = ['192', '0', '2', '1'].join('.');
const CRED = { name: 'x-test-cred', value: ['cred', 'for', 'test', 'only'].join('-') };
const REQ: WireRequest = {
  path: '/chat',
  headers: { 'content-type': 'application/json', 'x-kw-call-id': 'call-1' },
  body: '{"max_tokens":64,"msg":"payload-marker"}',
};
const CAP = 64 * 1024;
const live: ReplayServer[] = [];
const start = async (cassette: unknown): Promise<ReplayServer> => {
  const s = await startReplayServer(parseCassette(cassette), { expectCred: CRED });
  live.push(s);
  return s;
};
afterEach(async () => {
  const all = live.splice(0);
  for (const s of all) await s.close({ allowMismatch: true }).catch(() => undefined);
});
const transport = (allowLoopbackHttp = true) => createHttpTransport({ allowLoopbackHttp });
const post = (
  t: ReturnType<typeof transport>,
  endpoint: string,
  signal = new AbortController().signal,
  req = REQ,
  cap = CAP,
) => t.post(endpoint, req, CRED, signal, { maxResponseBytes: cap });
const kindOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof TransportError) return e.kind;
    throw e;
  }
  return 'NO_ERROR';
};
const until = (f: () => boolean): Promise<void> =>
  new Promise((resolve) => {
    const t = setInterval(() => {
      if (f()) {
        clearInterval(t);
        resolve();
      }
    }, 5);
  });

describe('传输:一次 POST,读回有界响应', () => {
  it('正常往返:状态 / 小写头 / 体字节;路径 = base_path + 相对路径;凭据头在、体里没有凭据', async () => {
    const A = await start({
      steps: [{ respond: { status: 200, headers: { 'X-Mixed': 'v' }, body: '{"ok":true}' } }],
    });
    const r = await post(transport(), `${A.origin}/v1/`);
    expect(r.status).toBe(200);
    expect(r.headers['x-mixed']).toBe('v');
    expect(new TextDecoder().decode(r.body)).toBe('{"ok":true}');
    expect(A.requests).toHaveLength(1);
    expect(A.requests[0]).toMatchObject({ method: 'POST', path: '/v1/chat', credOk: true });
    expect(A.requests[0]?.headerNames).toEqual(
      expect.arrayContaining(['x-kw-call-id', 'content-type', CRED.name]),
    );
    expect(JSON.stringify(A.requests)).not.toContain(CRED.value);
  });
  it('无 base_path 时路径就是相对路径;keepAlive:false:两次调用 = 两条连接', async () => {
    const A = await start({ steps: [{ respond: { status: 200 } }] });
    await post(transport(), A.origin);
    await post(transport(), A.origin);
    expect(A.requests.map((x) => x.path)).toEqual(['/chat', '/chat']);
    expect(A.connections).toBe(2);
  });
  it('非 2xx 原样交回(状态解释不是传输层的事):429 / 503 / 401', async () => {
    const A = await start({
      steps: [
        { respond: { status: 429, headers: { 'retry-after': '2' } } },
        { respond: { status: 503 } },
        { respond: { status: 401, body: 'no' } },
      ],
    });
    expect((await post(transport(), A.origin)).headers['retry-after']).toBe('2');
    expect((await post(transport(), A.origin)).status).toBe(503);
    expect((await post(transport(), A.origin)).status).toBe(401);
  });
});

describe('C2.3 / C2.6 超时销毁连接、响应体有界、reset', () => {
  it('飞行中 abort -> aborted,桩侧 closedEarly = 1(连接确被销毁)', async () => {
    const A = await start({ steps: [{ respond: { status: 200, hang: true } }] });
    const ac = new AbortController();
    const p = post(transport(), A.origin, ac.signal);
    await until(() => A.requests.length >= 1);
    ac.abort();
    expect(await kindOf(p)).toBe('aborted');
    await until(() => A.closedEarly >= 1);
    expect(A.closedEarly).toBe(1);
  });
  it('预先 aborted:零连接(不碰网络)', async () => {
    const A = await start({ steps: [{ respond: { status: 200 } }] });
    const ac = new AbortController();
    ac.abort();
    expect(await kindOf(post(transport(), A.origin, ac.signal))).toBe('aborted');
    expect(A.connections).toBe(0);
    expect(A.bytesIn).toBe(0);
  });
  it('分块无限流:超过上限即 body_too_large 并销毁连接(closedEarly)', async () => {
    const A = await start({
      steps: [{ respond: { status: 200, chunks: { size: 512, interval_ms: 0 } } }],
    });
    expect(await kindOf(post(transport(), A.origin, undefined, REQ, 2048))).toBe('body_too_large');
    await until(() => A.closedEarly >= 1);
    expect(A.closedEarly).toBe(1);
  });
  it('content-length 超限:不读体直接 body_too_large', async () => {
    const A = await start({ steps: [{ respond: { status: 200, body: 'x'.repeat(5000) } }] });
    expect(await kindOf(post(transport(), A.origin, undefined, REQ, 1000))).toBe('body_too_large');
  });
  it('恰好等于上限 -> 通过;多一字节 -> 超限(边界)', async () => {
    const A = await start({ steps: [{ respond: { status: 200, body: 'y'.repeat(100) } }] });
    expect((await post(transport(), A.origin, undefined, REQ, 100)).body.length).toBe(100);
    expect(await kindOf(post(transport(), A.origin, undefined, REQ, 99))).toBe('body_too_large');
  });
  it('连接被 reset -> network;错误对象 / 消息 / 序列化里没有凭据', async () => {
    const A = await start({ steps: [{ respond: { status: 200, reset: true } }] });
    let err: unknown;
    try {
      await post(transport(), A.origin);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(TransportError);
    expect((err as TransportError).kind).toBe('network');
    expect(String(err) + JSON.stringify(err) + ((err as Error).stack ?? '')).not.toContain(
      CRED.value,
    );
  });
  it('连接被拒(端口无人监听)-> network', async () => {
    const A = await start({ steps: [{ respond: { status: 200 } }] });
    const origin = A.origin;
    await A.close({ allowMismatch: true });
    expect(await kindOf(post(transport(), origin))).toBe('network');
  });
  it('凭据值含换行(头注入)-> 抛错且不含凭据值,桩零连接', async () => {
    const A = await start({ steps: [{ respond: { status: 200 } }] });
    const bad = { name: CRED.name, value: `${CRED.value}\r\nx-evil: 1` };
    let err: unknown;
    try {
      await transport().post(A.origin, REQ, bad, new AbortController().signal, {
        maxResponseBytes: CAP,
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(TransportError);
    expect(String(err) + JSON.stringify(err)).not.toContain(CRED.value);
    expect(A.connections).toBe(0);
  });
});

describe('C3.4 不跟随重定向(A 恰收 1 次,B 零连接零字节)', () => {
  for (const status of [301, 302, 303, 307, 308]) {
    it(`${status} 指向 B:交回 3xx,B 零连接零字节`, async () => {
      const B = await start({ steps: [{ respond: { status: 200, body: 'B-was-reached' } }] });
      const A = await start({
        steps: [{ respond: { status, headers: { location: `${B.origin}/stolen` } } }],
      });
      const r = await post(transport(), A.origin);
      expect(r.status).toBe(status);
      expect(A.requests).toHaveLength(1);
      expect(B.connections).toBe(0);
      expect(B.bytesIn).toBe(0);
    });
  }
  it('Location 为相对路径 / 同 origin 不同路径:同样不跟随(A 仍 1 次)', async () => {
    for (const location of ['/elsewhere', './x', '//other.test/y']) {
      const A = await start({ steps: [{ respond: { status: 307, headers: { location } } }] });
      expect((await post(transport(), A.origin)).status).toBe(307);
      expect(A.requests).toHaveLength(1);
    }
  });
});

describe('C3.5 / C3.6 origin 约束', () => {
  it('非回环 http:insecure_origin,零连接(连 OFFLINE 桩都没碰到)', async () => {
    expect(await kindOf(post(transport(true), 'http:' + `//${DOC}:81`))).toBe('insecure_origin');
    expect(await kindOf(post(transport(true), 'http://gw.example.test'))).toBe('insecure_origin');
  });
  it('回环 http 未被允许(默认)-> insecure_origin,桩零连接', async () => {
    const A = await start({ steps: [{ respond: { status: 200 } }] });
    expect(await kindOf(post(transport(false), A.origin))).toBe('insecure_origin');
    expect(A.connections).toBe(0);
  });
  it('https 到非回环字面量也不放行时由 OFFLINE 桩兜底(network),不是跟随或降级', async () => {
    expect(await kindOf(post(transport(true), 'https:' + `//${DOC}:444`))).toBe('network');
  });
  it('端点不可规范化 / none: / 含 userinfo / 歧义路径 -> bad_request,零连接', async () => {
    const A = await start({ steps: [{ respond: { status: 200 } }] });
    const withUser = 'http:' + `//${['u', `${LOOP}:${A.port}`].join('@')}`;
    for (const ep of [
      'none:',
      'file:',
      withUser,
      `${A.origin}/a/../b`,
      `${A.origin}/a?x=1`,
      '',
      'not a url',
    ])
      expect(await kindOf(post(transport(), ep)), ep).toBe('bad_request');
    expect(A.connections).toBe(0);
  });
  it('相对路径必须是规范绝对路径(codec 产出非法路径 -> bad_request)', async () => {
    const A = await start({ steps: [{ respond: { status: 200 } }] });
    for (const path of ['chat', '/a/../b', '/a b', '//x', '/a?x=1', ''])
      expect(await kindOf(post(transport(), A.origin, undefined, { ...REQ, path })), path).toBe(
        'bad_request',
      );
    expect(A.connections).toBe(0);
  });
  it('连接目标 === endpoint 的 origin(桩端口):给 A 的 endpoint 绝不会连到 B', async () => {
    const A = await start({ steps: [{ respond: { status: 200 } }] });
    const B = await start({ steps: [{ respond: { status: 200 } }] });
    await post(transport(), A.origin);
    expect(A.requests).toHaveLength(1);
    expect(B.connections).toBe(0);
  });
});

describe('M-HTTP-NO-PROXY:不读代理环境变量', () => {
  it('HTTP_PROXY / http_proxy / NODE_USE_ENV_PROXY 指向桩 C:C 零连接,A 恰 1 次', async () => {
    const A = await start({ steps: [{ respond: { status: 200 } }] });
    const C = await start({ steps: [{ respond: { status: 200 } }] });
    const keys = [
      'HTTP_PROXY',
      'http_proxy',
      'HTTPS_PROXY',
      'https_proxy',
      'ALL_PROXY',
      'NODE_USE_ENV_PROXY',
      'NO_PROXY',
      'no_proxy',
    ];
    const saved = keys.map((k) => [k, process.env[k]] as const);
    try {
      for (const k of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY'])
        process.env[k] = C.origin;
      process.env['NODE_USE_ENV_PROXY'] = '1';
      delete process.env['NO_PROXY'];
      delete process.env['no_proxy'];
      expect((await post(transport(), A.origin)).status).toBe(200);
    } finally {
      for (const [k, v] of saved)
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    expect(A.requests).toHaveLength(1);
    expect(C.connections).toBe(0);
    expect(C.bytesIn).toBe(0);
  });
});

describe('不依赖 DNS', () => {
  it('回环字面量连接不触发任何 dns 调用(dns.* 在 net project 里仍是抛错桩,触发即失败)', async () => {
    const A = await start({ steps: [{ respond: { status: 200 } }] });
    expect((await post(transport(), A.origin)).status).toBe(200);
  });
  it('自带的最小服务器也能被连接(传输层不依赖桩的特定行为)', async () => {
    const srv = createHttpServer((_q, s) => s.end('plain'));
    await new Promise<void>((r) => srv.listen(0, LOOP, r));
    const port = (srv.address() as { port: number }).port;
    try {
      const r = await post(transport(), 'http:' + `//${LOOP}:${port}`);
      expect(new TextDecoder().decode(r.body)).toBe('plain');
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});

describe('传输:只读 GET(KW6 6c 连通检查)', () => {
  it('GET 无请求体、带凭据头;传输安全规则与 post 同一套', async () => {
    const A = await start({ steps: [{ respond: { status: 200, body: '{"data":[]}' } }] });
    const req = { path: '/models', headers: { accept: 'application/json' } };
    const signal = new AbortController().signal;
    const r = await transport().get(`${A.origin}/v1`, req, CRED, signal, {
      maxResponseBytes: CAP,
    });
    expect(r.status).toBe(200);
    expect(A.requests[0]).toMatchObject({ method: 'GET', path: '/v1/models', credOk: true });
    expect(A.requests[0]?.headerNames).not.toContain('content-length');
    expect(
      await kindOf(
        transport(false).get(`${A.origin}/v1`, req, CRED, signal, { maxResponseBytes: CAP }),
      ),
    ).toBe('insecure_origin');
    expect(A.requests).toHaveLength(1);
  });
});
