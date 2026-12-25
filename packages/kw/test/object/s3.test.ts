/** `object/s3.ts`:条件头、错误可区分(P5)、不确定结果、列举分页。发送端是假的,不出进程。 */
import { describe, expect, it } from 'vitest';
import { HttpTimeout, createS3ObjectStore } from '../../src/object/s3.js';
import type { HttpRequest, HttpResponse, HttpSend } from '../../src/object/s3.js';
import { utf8 } from '../../src/util/hash.js';
import { outcome } from '../helpers/outcome.js';

const clock = { now: () => new Date('2026-06-01T08:00:00Z') };
const cfg = {
  origin: 'https://store.example.invalid',
  bucket: 'kw-demo',
  region: 'auto',
  accessKeyId: 'ID1',
  secretAccessKey: 'value-1',
};
const reply = (status: number, body = '', headers: Record<string, string> = {}): HttpResponse => ({
  status,
  body: utf8(body),
  headers,
});
const err = (status: number, code: string): HttpResponse =>
  reply(status, `<Error><Code>${code}</Code></Error>`);

function env(answer: (r: HttpRequest) => HttpResponse | Promise<HttpResponse>, c = cfg) {
  const seen: HttpRequest[] = [];
  const send: HttpSend = async (r) => {
    seen.push(r);
    return answer(r);
  };
  return { seen, store: createS3ObjectStore(c, { send, clock }) };
}

describe('条件写请求', () => {
  it('M-OBJ-IF-NONE-MATCH:创建带 if-none-match: * 且在签名头里', async () => {
    const e = env(() => reply(200));
    expect(await e.store.createIfAbsent('a/b c', utf8('x'))).toEqual({ fact: 'applied' });
    const r = e.seen[0]!;
    expect(r.method).toBe('PUT');
    expect(r.path).toBe('/kw-demo/a/b%20c');
    expect(r.headers['if-none-match']).toBe('*');
    expect(r.headers['authorization']).toMatch(/SignedHeaders=[^,]*if-none-match/);
    expect(r.headers['host']).toBe('store.example.invalid');
  });
  it('M-OBJ-IF-MATCH:替换带读到的标签', async () => {
    const e = env(() => reply(200));
    await e.store.replaceIfMatch('current', '"t1"', utf8('x'));
    const r = e.seen[0]!;
    expect(r.headers['if-match']).toBe('"t1"');
    expect(r.headers['if-none-match']).toBeUndefined();
    expect(r.headers['authorization']).toMatch(/SignedHeaders=[^,]*if-match/);
  });
  it('非法键:零请求', async () => {
    const e = env(() => reply(200));
    for (const k of ['', 'a//b', 'a/../b', './a'])
      expect(await outcome(e.store.createIfAbsent(k, utf8('x')))).toMatchObject({
        code: 'E_INTERNAL',
      });
    expect(e.seen).toEqual([]);
  });
  it('凭证缺失:零请求', async () => {
    const e = env(() => reply(200), { ...cfg, secretAccessKey: '' });
    expect(await outcome(e.store.get('k'))).toMatchObject({ code: 'E_BACKEND_CREDENTIAL' });
    expect(await outcome(e.store.createIfAbsent('k', utf8('x')))).toMatchObject({
      code: 'E_BACKEND_CREDENTIAL',
    });
    expect(e.seen).toEqual([]);
  });
});

describe('P5:结果可区分', () => {
  const write = (a: () => HttpResponse | Promise<HttpResponse>) =>
    env(a).store.replaceIfMatch('k', '"t"', utf8('x'));
  it('412 与替换时的 NoSuchKey = 前置条件失败', async () => {
    expect(await write(() => err(412, 'PreconditionFailed'))).toEqual({
      fact: 'precondition_failed',
    });
    expect(await write(() => err(404, 'NoSuchKey'))).toEqual({ fact: 'precondition_failed' });
  });
  it('超时、断连、409、5xx = 不确定', async () => {
    for (const a of [
      () => Promise.reject(new HttpTimeout()),
      () => Promise.reject(new Error('reset')),
      () => err(409, 'ConditionalRequestConflict'),
      () => err(500, 'InternalError'),
    ])
      expect(await write(a)).toEqual({ fact: 'unknown' });
  });
  it('鉴权 / 限流 / 桶不存在:抛可区分的原因', async () => {
    for (const [a, reason] of [
      [() => err(403, 'AccessDenied'), 'auth'],
      [() => err(429, 'TooManyRequests'), 'throttled'],
      [() => err(503, 'SlowDown'), 'throttled'],
      [() => err(404, 'NoSuchBucket'), 'no_bucket'],
      [() => err(400, 'InvalidRequest'), 'http'],
    ] as const)
      expect(await outcome(write(a))).toMatchObject({ code: 'E_BACKEND_IO', reason });
  });
  it('读:超时与网络错误可区分;不存在为 null,缺桶不当成不存在', async () => {
    expect(
      await outcome(env(() => Promise.reject(new HttpTimeout())).store.get('k')),
    ).toMatchObject({ reason: 'timeout' });
    expect(await outcome(env(() => Promise.reject(new Error('x'))).store.get('k'))).toMatchObject({
      reason: 'network',
    });
    expect(await env(() => err(404, 'NoSuchKey')).store.get('k')).toBeNull();
    expect(await outcome(env(() => err(404, 'NoSuchBucket')).store.get('k'))).toMatchObject({
      reason: 'no_bucket',
    });
    expect(await outcome(env(() => reply(200, 'x')).store.get('k'))).toMatchObject({
      reason: 'no_etag',
    });
  });
});

describe('应答体是对象内容', () => {
  it('M-OBJ-ERROR-BODY:200 的对象正文里写着错误码,照样原样读回', async () => {
    const text = '<Error><Code>SlowDown</Code></Error>';
    const got = await env(() => reply(200, text, { etag: '"e"' }))
      .store.get('k')
      .then(
        (v) => new TextDecoder().decode(v!.bytes),
        (e: unknown) => String(e),
      );
    expect(got).toBe(text);
  });
});

describe('列举', () => {
  const page = (keys: string[], next?: string) =>
    reply(
      200,
      `<ListBucketResult>${keys.map((k) => `<Contents><Key>${k}</Key></Contents>`).join('')}` +
        `<IsTruncated>${next !== undefined}</IsTruncated>` +
        `${next === undefined ? '' : `<NextContinuationToken>${next}</NextContinuationToken>`}</ListBucketResult>`,
    );
  it('跟随续页并反转义', async () => {
    const e = env((r) =>
      r.path.includes('continuation-token') ? page(['p/c']) : page(['p/a&amp;b'], 'n='),
    );
    expect(await e.store.list('p/')).toEqual(['p/a&b', 'p/c']);
    expect(e.seen[1]!.path).toContain('continuation-token=n%3D');
  });
  it('续页标记重复、前缀之外的键、形状不对:拒', async () => {
    for (const a of [
      () => page(['p/a'], 'same'),
      () => page(['other']),
      () => reply(200, '<html></html>'),
      // 截断的一页:已有 IsTruncated=false,根元素没闭合
      () =>
        reply(200, '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>p/a</Key>'),
    ])
      expect(await outcome(env(a).store.list('p/'))).toMatchObject({ reason: 'list_shape' });
  });
});
