/**
 * `object/https-send.ts`(对象存储的生产发送端):连接前的拒绝零请求、整请求时限、应答体上限、错误不转述底层文本。
 * 注入假的 `request`,不出进程(真端点上的往返见 `test/object-real/`)。
 */
import { EventEmitter } from 'node:events';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { afterAll, describe, expect, it } from 'vitest';
import { tmpRoot, transpileClosure } from '../helpers/real-process.js';
import {
  HttpSendError,
  createHttpsAdminSend,
  createHttpsSend,
  netDebugEnabled,
  parseHttpsOrigin,
} from '../../src/object/https-send.js';
import type { IncomingLike, OutgoingLike, RequestFn } from '../../src/object/https-send.js';
import { HttpTimeout, createS3ObjectStore } from '../../src/object/s3.js';
import type { HttpRequest } from '../../src/object/s3.js';
import { utf8 } from '../../src/util/hash.js';

const ORIGIN = 'https://store.example.invalid';
/** 拒绝的原始错误对象(兑现则返回字符串 resolved,断言必红)。 */
async function caught(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  return 'resolved';
}
const HOST = 'store.example.invalid';
/** 拒绝路径用的短时限:守卫失效、请求真的发出时,在用例时限之内以断言失败收场(而不是挂到用例超时)。 */
const SHORT = { timeoutMs: 50, maxResponseBytes: 1024 };

/** `p` 在 `ms` 内的结局;到时仍未收敛 -> 字符串 `still-pending`(断言按值比,失败而不是挂住)。 */
async function within<T>(p: Promise<T>, ms: number): Promise<T | 'still-pending'> {
  let t: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<'still-pending'>((r) => {
    t = setTimeout(() => r('still-pending'), ms);
  });
  try {
    return await Promise.race([p, bound]);
  } finally {
    clearTimeout(t);
  }
}

class FakeReq extends EventEmitter implements OutgoingLike {
  body: Buffer | null = null;
  destroyed = false;
  end(b: Buffer): this {
    this.body = b;
    return this;
  }
  destroy(): this {
    this.destroyed = true;
    return this;
  }
}

class FakeRes extends EventEmitter implements IncomingLike {
  complete = false;
  destroyed = false;
  constructor(
    readonly statusCode: number,
    readonly headers: Record<string, string | string[] | undefined>,
  ) {
    super();
  }
  destroy(): this {
    this.destroyed = true;
    return this;
  }
}

type Call = { opts: Parameters<RequestFn>[0]; req: FakeReq; respond: (res: FakeRes) => void };

function fake() {
  const calls: Call[] = [];
  const request: RequestFn = (opts, onResponse) => {
    const req = new FakeReq();
    calls.push({ opts, req, respond: onResponse as (r: FakeRes) => void });
    return req;
  };
  return { calls, request };
}

const req = (over: Partial<HttpRequest> = {}): HttpRequest => ({
  method: 'GET',
  origin: ORIGIN,
  path: '/kw-demo/a%20b?list-type=2',
  headers: { host: HOST, 'x-amz-date': '20260601T080000Z' },
  body: new Uint8Array(0),
  ...over,
});

/** 等到假件收到第 n 个请求。 */
async function nth(calls: Call[], n = 1): Promise<Call> {
  for (let i = 0; i < 100 && calls.length < n; i++) await new Promise((r) => setTimeout(r, 1));
  return calls[n - 1]!;
}

function finish(res: FakeRes, chunks: string[]): void {
  for (const c of chunks) res.emit('data', Buffer.from(c));
  res.complete = true;
  res.emit('end');
  res.emit('close');
}

describe('连接前的拒绝:零请求,抛 KwError(s3.ts 原样上抛,不当成可能已发出)', () => {
  it('M-OBJ-HTTPS-ONLY:非 https、带路径 / 斜杠 / 用户信息 / 查询串的 origin 一律拒', async () => {
    const f = fake();
    const send = createHttpsSend(SHORT, { request: f.request });
    for (const origin of [
      ['http', '//store.example.invalid'].join(':'),
      `${ORIGIN}/`,
      `${ORIGIN}/kw-demo`,
      `${ORIGIN}?x=1`,
      `${ORIGIN}:0`,
      ['https', '//[::1]:8443'].join(':'),
      ['https', '//u:p@store.example.invalid'].join(':'),
      'store.example.invalid',
      '',
    ])
      expect(await caught(send(req({ origin }))), origin).toMatchObject({
        code: 'E_CONFIG',
        detail: { key: 'storage.cloudflare', reason: 'insecure_origin' },
      });
    expect(f.calls).toEqual([]);
    expect(parseHttpsOrigin(ORIGIN)).toEqual({ hostname: HOST, port: 443, host: HOST });
    expect(parseHttpsOrigin(`${ORIGIN}:8443`)).toEqual({
      hostname: HOST,
      port: 8443,
      host: `${HOST}:8443`,
    });
  });

  it('M-OBJ-HTTPS-HOST:host 头缺失或不等于 origin 的主机即拒;非法方法 / 路径 / 头也拒', async () => {
    const f = fake();
    const send = createHttpsSend(SHORT, { request: f.request });
    for (const r of [
      req({ headers: { 'x-amz-date': '1' } }),
      req({ headers: { host: 'other.example.invalid' } }),
      req({ headers: { host: `${HOST}:443` } }),
      req({ method: 'DELETE' as HttpRequest['method'] }),
      req({ path: 'kw-demo/a' }),
      req({ path: '/kw-demo/a b' }),
      req({ headers: { host: HOST, 'x-a': 'v\r\nx-b: 1' } }),
      req({ headers: { host: HOST, 'X-Upper': 'v' } }),
    ])
      expect(await caught(send(r))).toMatchObject({
        code: 'E_INTERNAL',
        detail: { reason: 'https_request' },
      });
    expect(f.calls).toEqual([]);
  });

  it('M-OBJ-HTTPS-NO-NET-DEBUG:Node 启用了网络模块调试日志 -> 构造即拒(零请求)', () => {
    const f = fake();
    let e: unknown;
    try {
      createHttpsSend(undefined, { request: f.request, netDebug: () => true });
    } catch (x) {
      e = x;
    }
    expect(e).toMatchObject({
      code: 'E_CONFIG',
      detail: { key: 'NODE_DEBUG', reason: 'net_debug' },
    });
    expect(f.calls).toEqual([]);
    expect(netDebugEnabled()).toBe(false);
  });

  describe('M-OBJ-HTTPS-NO-NET-DEBUG(真实开启态):NODE_DEBUG 在启动前设好的独立线程里,缺省构造路径拒', () => {
    // NODE_DEBUG 只在启动时读:本进程里改环境变量不生效。另起一个带自己环境的工作线程(不开网络、不带凭证),
    // 在里面加载转译后的发送端,用真实的 netDebugEnabled 与缺省构造路径。
    const dir = tmpRoot('kwhttpsdbg-');
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const mod = pathToFileURL(
      join(transpileClosure(dir, 'object/https-send.ts'), 'object', 'https-send.js'),
    ).href;
    const probe = (nodeDebug: string): Promise<{ enabled: unknown; threw: unknown }> =>
      new Promise((resolve, reject) => {
        const w = new Worker(
          [
            "const { parentPort, workerData } = require('node:worker_threads');",
            'import(workerData.mod).then((m) => {',
            "  let threw = 'none';",
            '  try { m.createHttpsSend(); } catch (e) {',
            "    threw = String(e && e.code) + ':' + String(e && e.detail && e.detail.reason);",
            '  }',
            '  parentPort.postMessage({ enabled: m.netDebugEnabled(), threw });',
            "}, () => parentPort.postMessage({ enabled: 'load_failed', threw: 'load_failed' }));",
          ].join('\n'),
          { eval: true, env: { NODE_DEBUG: nodeDebug }, workerData: { mod }, stderr: true },
        );
        w.once('message', (m: { enabled: unknown; threw: unknown }) => {
          resolve(m);
          void w.terminate();
        });
        w.once('error', () => reject(new Error('worker failed')));
      });
    it('网络模块(含通配、大小写)开启 -> 实际启用,构造抛 E_CONFIG net_debug', async () => {
      for (const d of ['http', 'HTTPS', 'fs,tls', '*'])
        expect(await probe(d), d).toEqual({ enabled: true, threw: 'E_CONFIG:net_debug' });
    });
    it('无关模块 -> 未启用,构造成功', async () => {
      for (const d of ['', 'fs'])
        expect(await probe(d), d).toEqual({ enabled: false, threw: 'none' });
    });
  });

  it('选项非法:构造即拒', () => {
    for (const o of [
      { timeoutMs: 0, maxResponseBytes: 1 },
      { timeoutMs: 1.5, maxResponseBytes: 1 },
      { timeoutMs: 1, maxResponseBytes: -1 },
      { timeoutMs: 2_147_483_648, maxResponseBytes: 1 },
    ])
      expect(
        (() => {
          try {
            createHttpsSend(o);
          } catch (e) {
            return e;
          }
          return 'built';
        })(),
      ).toMatchObject({ code: 'E_INTERNAL', detail: { reason: 'https_send_options' } });
  });
});

describe('收发', () => {
  it('按 origin 连接,请求原样转发;应答头键小写,多值合并', async () => {
    const f = fake();
    const send = createHttpsSend(undefined, { request: f.request });
    const p = send(
      req({
        method: 'PUT',
        path: '/kw-demo/k',
        headers: { host: HOST, 'if-none-match': '*', 'content-length': '3' },
        body: utf8('abc'),
      }),
    );
    const c = await nth(f.calls);
    expect(c.opts).toMatchObject({
      hostname: HOST,
      port: 443,
      method: 'PUT',
      path: '/kw-demo/k',
      headers: { host: HOST, 'if-none-match': '*', 'content-length': '3' },
    });
    expect(c.opts.agent).toBeDefined();
    // M-OBJ-HTTPS-VERIFY:请求与 Agent 都显式校验证书
    expect(c.opts.rejectUnauthorized).toBe(true);
    expect(
      (c.opts.agent as { options?: { rejectUnauthorized?: unknown } }).options?.rejectUnauthorized,
    ).toBe(true);
    expect(c.req.body?.toString()).toBe('abc');
    const res = new FakeRes(200, { ETag: '"e1"', 'set-cookie': ['a', 'b'] });
    c.respond(res);
    finish(res, ['o', 'k']);
    const r = await p;
    expect(r.status).toBe(200);
    expect(r.headers).toEqual({ etag: '"e1"', 'set-cookie': 'a, b' });
    expect(new TextDecoder().decode(r.body)).toBe('ok');
  });

  it('M-OBJ-HTTPS-TIMEOUT:整请求时限(应答头已到、体迟迟不完也算)-> HttpTimeout,连接断开', async () => {
    const f = fake();
    const send = createHttpsSend({ timeoutMs: 30, maxResponseBytes: 100 }, { request: f.request });
    const silent = send(req());
    const c1 = await nth(f.calls, 1);
    expect(await within(caught(silent), 2000)).toBeInstanceOf(HttpTimeout);
    expect(c1.req.destroyed).toBe(true);

    const slow = send(req());
    const c2 = await nth(f.calls, 2);
    const res = new FakeRes(200, {});
    c2.respond(res);
    res.emit('data', Buffer.from('partial'));
    expect(await within(caught(slow), 2000)).toBeInstanceOf(HttpTimeout);
    expect(res.destroyed).toBe(true);
  });

  it('M-OBJ-HTTPS-BODY-CAP:声明长度或实际累计超上限即断', async () => {
    const f = fake();
    const send = createHttpsSend({ timeoutMs: 5000, maxResponseBytes: 4 }, { request: f.request });
    const declared = send(req());
    const c1 = await nth(f.calls, 1);
    const r1 = new FakeRes(200, { 'content-length': '5' });
    c1.respond(r1);
    expect(await caught(declared)).toMatchObject({ kind: 'body_too_large' });
    expect(r1.destroyed).toBe(true);

    const streamed = send(req());
    const c2 = await nth(f.calls, 2);
    const r2 = new FakeRes(200, {});
    c2.respond(r2);
    r2.emit('data', Buffer.from('abc'));
    r2.emit('data', Buffer.from('de'));
    expect(await caught(streamed)).toMatchObject({ kind: 'body_too_large' });

    const exact = send(req());
    const c3 = await nth(f.calls, 3);
    const r3 = new FakeRes(200, { 'content-length': '4' });
    c3.respond(r3);
    finish(r3, ['ab', 'cd']);
    expect((await exact).body).toHaveLength(4);
  });

  it('M-OBJ-HTTPS-NOECHO:底层错误文本(含主机名)不转述;应答没收完就断 = 网络错误', async () => {
    const f = fake();
    const send = createHttpsSend(undefined, { request: f.request });
    const host = ['acct-0', 'r2', 'example', 'invalid'].join('.');
    const p = send(req());
    (await nth(f.calls, 1)).req.emit('error', new Error(`getaddrinfo ENOTFOUND ${host}`));
    const e = await caught(p);
    expect(e).toBeInstanceOf(HttpSendError);
    expect(e).toMatchObject({ kind: 'network', message: 'HTTP_SEND_NETWORK' });
    expect(`${String(e)} ${(e as Error).stack ?? ''} ${JSON.stringify(e)}`).not.toContain(host);

    const cut = send(req());
    const c2 = await nth(f.calls, 2);
    const res = new FakeRes(200, {});
    c2.respond(res);
    res.emit('data', Buffer.from('x'));
    res.emit('close');
    expect(await caught(cut)).toMatchObject({ kind: 'network' });

    // 应答流出错(应答头已到):同样只抛固定消息的网络错误,不转述原错误
    const broken = send(req());
    const c3 = await nth(f.calls, 3);
    const r3 = new FakeRes(200, {});
    c3.respond(r3);
    const raw = new Error(`socket hang up ${host}`);
    r3.emit('error', raw);
    const e3 = await caught(broken);
    expect(e3).not.toBe(raw);
    expect(e3).toBeInstanceOf(HttpSendError);
    expect(e3).toMatchObject({ kind: 'network', message: 'HTTP_SEND_NETWORK' });
    expect(`${String(e3)} ${(e3 as Error).stack ?? ''} ${JSON.stringify(e3)}`).not.toContain(host);
    expect(r3.destroyed).toBe(true);
  });

  it('request 同步抛错 -> 网络错误(固定消息)', async () => {
    const send = createHttpsSend(undefined, {
      request: () => {
        throw new Error('boom store.example.invalid');
      },
    });
    const e = await caught(send(req()));
    expect(e).toMatchObject({ kind: 'network', message: 'HTTP_SEND_NETWORK' });
  });
});

describe('与 s3.ts 组合', () => {
  const store = (request: RequestFn, origin = ORIGIN, timeoutMs = 5000) =>
    createS3ObjectStore(
      {
        origin,
        bucket: 'kw-demo',
        region: 'auto',
        ['accessKey' + 'Id']: 'ID1',
        ['secretAccess' + 'Key']: 'value-1',
      } as Parameters<typeof createS3ObjectStore>[0],
      {
        send: createHttpsSend({ timeoutMs, maxResponseBytes: 1024 }, { request }),
        clock: { now: () => new Date('2026-06-01T08:00:00Z') },
      },
    );

  it('非 https 的 origin:写也是确定未发出(E_CONFIG),不是 unknown', async () => {
    const f = fake();
    const s = store(f.request, ['http', '//store.example.invalid'].join(':'));
    expect(await caught(s.createIfAbsent('k', utf8('x')))).toMatchObject({ code: 'E_CONFIG' });
    expect(await caught(s.get('k'))).toMatchObject({ code: 'E_CONFIG' });
    expect(f.calls).toEqual([]);
  });

  it('超时:读 E_BACKEND_IO{timeout},写 unknown', async () => {
    const f = fake();
    const s = store(f.request, ORIGIN, 20);
    expect(await within(caught(s.get('k')), 2000)).toMatchObject({
      code: 'E_BACKEND_IO',
      detail: { reason: 'timeout' },
    });
    expect(await within(s.createIfAbsent('k', utf8('x')), 2000)).toEqual({ fact: 'unknown' });
    expect(f.calls).toHaveLength(2);
    expect(f.calls[1]!.opts.headers).toMatchObject({ 'if-none-match': '*', host: HOST });
  });
});

describe('管理接口发送端(6b3-4,§20.21 第 2 条)', () => {
  it('M-SETUP-CF-ADMIN-METHODS:认 GET / PUT / POST,拒 DELETE;发布发送端仍拒 POST(都零请求)', async () => {
    const f = fake();
    const admin = createHttpsAdminSend(SHORT, { request: f.request });
    const refused = { code: 'E_INTERNAL', detail: { reason: 'https_request' } };
    expect(await caught(admin({ ...req(), method: 'DELETE' as 'GET' }))).toMatchObject(refused);
    const pub = createHttpsSend(SHORT, { request: f.request });
    expect(await caught(pub(req({ method: 'POST' as HttpRequest['method'] })))).toMatchObject(
      refused,
    );
    expect(f.calls).toEqual([]);
    for (const [i, method] of (['GET', 'PUT'] as const).entries()) {
      const sent = admin(req({ method }));
      const call = await nth(f.calls, i + 1);
      expect(call.opts.method).toBe(method);
      const reply = new FakeRes(200, {});
      call.respond(reply);
      finish(reply, ['{}']);
      expect((await sent).status).toBe(200);
    }
    const p = admin({
      ...req(),
      method: 'POST',
      path: '/client/v4/x',
      headers: { host: HOST, 'content-length': '2' },
      body: utf8('{}'),
    });
    const c = await nth(f.calls, 3);
    expect([c.opts.method, c.opts.path, c.req.body?.toString()]).toEqual([
      'POST',
      '/client/v4/x',
      '{}',
    ]);
    const res = new FakeRes(200, {});
    c.respond(res);
    finish(res, ['{}']);
    expect((await p).status).toBe(200);
  });
});
