import http from 'node:http';
import { describe, expect, it } from 'vitest';
import { parseCassette, startReplayServer } from '../helpers/replay-server.js';

/**
 * 录放桩自身的测试(桩是证据来源:桩错了,放行线 2 / 3 的「零外发」就不可信)。
 * 桩只监听回环字面量;cassette 是手写文件输入 -> 载入时严格校验。
 */
const LOOP = ['127', '0', '0', '1'].join('.');

function get(
  origin: string,
  path: string,
  headers: Record<string, string> = {},
  body = '',
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(origin);
    const r = http.request(
      { host: LOOP, port: Number(u.port), method: 'POST', path, headers, agent: false },
      (res) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(parts).toString('utf8') }),
        );
      },
    );
    r.on('error', reject);
    r.end(body);
  });
}

describe('cassette 严格校验(文件输入,未知键 / 形状错误一律抛)', () => {
  const ok = { steps: [{ respond: { status: 200, body: '{}' } }] };
  it('合法 cassette 通过', () => {
    expect(parseCassette(ok).steps).toHaveLength(1);
  });
  it.each([
    ['非对象', 5],
    ['缺 steps', {}],
    ['steps 为空', { steps: [] }],
    ['顶层未知键', { steps: ok.steps, extra: 1 }],
    ['step 未知键', { steps: [{ respond: { status: 200 }, extra: 1 }] }],
    ['respond 未知键', { steps: [{ respond: { status: 200, nope: 1 } }] }],
    ['expect 未知键', { steps: [{ expect: { nope: 1 }, respond: { status: 200 } }] }],
    ['status 非整数', { steps: [{ respond: { status: '200' } }] }],
    ['status 越界', { steps: [{ respond: { status: 99 } }] }],
    [
      'body 与 body_b64 并存',
      { steps: [{ respond: { status: 200, body: 'x', body_b64: 'eA==' } }] },
    ],
    ['hang 与 body 并存', { steps: [{ respond: { status: 200, hang: true, body: 'x' } }] }],
    ['body_b64 非法', { steps: [{ respond: { status: 200, body_b64: '***' } }] }],
    ['headers 值非字符串', { steps: [{ respond: { status: 200, headers: { a: 1 } } }] }],
    ['chunks 形状错误', { steps: [{ respond: { status: 200, chunks: { size: 0 } } }] }],
  ])('拒绝:%s', (_n, raw) => {
    expect(() => parseCassette(raw)).toThrow();
  });
});

describe('回放与观测', () => {
  it('按到达顺序消耗步骤,用尽后重复最后一步;只监听回环', async () => {
    const srv = await startReplayServer(
      parseCassette({
        steps: [
          { respond: { status: 200, body: 'one' } },
          { respond: { status: 429, headers: { 'retry-after': '2' }, body: 'two' } },
        ],
      }),
    );
    try {
      expect(srv.origin).toBe('http:' + `//${LOOP}:${srv.port}`);
      expect((await get(srv.origin, '/a')).text).toBe('one');
      expect((await get(srv.origin, '/a')).status).toBe(429);
      expect((await get(srv.origin, '/a')).status).toBe(429);
      expect(srv.requests).toHaveLength(3);
      expect(srv.connections).toBe(3);
    } finally {
      await srv.close();
    }
  });
  it('观测只存方法 / 路径 / 头名 / 体摘要与长度 / 凭据布尔值:不存头值与体原文', async () => {
    const secret = ['s3', 'cret', 'value'].join('-');
    const srv = await startReplayServer(parseCassette({ steps: [{ respond: { status: 200 } }] }), {
      expectCred: { name: 'x-test-cred', value: secret },
    });
    try {
      await get(
        srv.origin,
        '/p',
        { 'x-test-cred': secret, 'content-type': 'application/json' },
        '{"a":"hello-body"}',
      );
      await get(srv.origin, '/p', { 'x-test-cred': 'wrong' }, '{}');
      const [a, b] = srv.requests;
      expect(a).toMatchObject({ method: 'POST', path: '/p', bodyLength: 18, credOk: true });
      expect(a?.headerNames).toEqual(expect.arrayContaining(['x-test-cred', 'content-type']));
      expect(b?.credOk).toBe(false);
      expect(a?.bodySha256).toMatch(/^[0-9a-f]{64}$/);
      const dump = JSON.stringify(srv.requests);
      expect(dump).not.toContain(secret);
      expect(dump).not.toContain('hello-body');
      expect(srv.bytesIn).toBeGreaterThan(36);
    } finally {
      await srv.close();
    }
  });
  it('expect 不符 -> 回 599 并记 mismatch;close() 默认断言 mismatch === 0(M-MOCK-MISMATCH-GUARD)', async () => {
    const mk = () =>
      startReplayServer(
        parseCassette({
          steps: [
            { expect: { path: '/want', json_eq: { max_tokens: 5 } }, respond: { status: 200 } },
          ],
        }),
      );
    const a = await mk();
    expect((await get(a.origin, '/other', {}, '{"max_tokens":5}')).status).toBe(599);
    expect((await get(a.origin, '/want', {}, '{"max_tokens":6}')).status).toBe(599);
    expect(a.mismatch).toBe(2);
    await expect(a.close()).rejects.toThrow(/mismatch/);
    const b = await mk();
    expect((await get(b.origin, '/want', {}, '{"max_tokens":5}')).status).toBe(200);
    await b.close();
    const c = await mk();
    await get(c.origin, '/other');
    await c.close({ allowMismatch: true });
  });
  it('3xx / reset / 二进制体 / hang 步骤可表达;hang + 客户端断开 -> closedEarly', async () => {
    const srv = await startReplayServer(
      parseCassette({
        steps: [
          { respond: { status: 302, headers: { location: 'http://elsewhere.test/x' } } },
          { respond: { status: 200, body_b64: '/w==' } },
          { respond: { status: 200, hang: true } },
        ],
      }),
    );
    try {
      expect((await get(srv.origin, '/')).status).toBe(302);
      expect((await get(srv.origin, '/')).status).toBe(200);
      const ac = new AbortController();
      const done = new Promise<void>((resolve) => {
        const r = http.request({
          host: LOOP,
          port: srv.port,
          method: 'POST',
          path: '/',
          agent: false,
          signal: ac.signal,
        });
        r.on('error', () => resolve());
        r.end('x');
      });
      await new Promise<void>((r) => {
        const t = setInterval(() => {
          if (srv.requests.length >= 3) {
            clearInterval(t);
            r();
          }
        }, 5);
      });
      ac.abort();
      await done;
      await new Promise<void>((r) => {
        const t = setInterval(() => {
          if (srv.closedEarly >= 1) {
            clearInterval(t);
            r();
          }
        }, 5);
      });
      expect(srv.closedEarly).toBe(1);
    } finally {
      await srv.close();
    }
  });
  it('close():残留连接 -> 抛(用例不得泄漏连接)', async () => {
    const srv = await startReplayServer(
      parseCassette({ steps: [{ respond: { status: 200, hang: true } }] }),
    );
    const r = http.request({ host: LOOP, port: srv.port, method: 'POST', path: '/', agent: false });
    r.on('error', () => undefined);
    r.end('x');
    await new Promise<void>((res) => {
      const t = setInterval(() => {
        if (srv.requests.length >= 1) {
          clearInterval(t);
          res();
        }
      }, 5);
    });
    await expect(srv.close()).rejects.toThrow(/leaked/);
    r.destroy();
  });
});
