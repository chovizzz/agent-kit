/**
 * KW6 6b3-3 `object/s3-purge.ts`:撤销清除的 S3 原语(版本桶 `ObjectPurgeStore`、授权桶 `ObjectAuthPurgeStore`)。
 * 签名 DELETE 的形状、结局分类、不安全键与保留键零请求拒、惰性取凭证、错误不回显。发送端是假的,不出进程。
 */
import { describe, expect, it } from 'vitest';
import type { S3Pair } from '../../src/object/cf-credentials.js';
import { HttpSendError } from '../../src/object/https-send.js';
import type { PurgeHttpRequest } from '../../src/object/https-send.js';
import { createS3PurgeStores, deletableKey } from '../../src/object/s3-purge.js';
import { HttpTimeout } from '../../src/object/s3.js';
import type { HttpResponse } from '../../src/object/s3.js';
import { KwError } from '../../src/ports/errors.js';
import { sha256Hex, utf8 } from '../../src/util/hash.js';
import { outcome } from '../helpers/outcome.js';
import { R2_HOST, S3HttpFake, SYN } from './s3-http-fake.js';

const ORIGIN = `${['https', ''].join(':')}//${R2_HOST}`;
const clock = { now: () => new Date('2026-06-01T08:00:00Z') };
const SIG = ['author', 'ization'].join('');
/** 签名头里的两个字段名(运行时拼,A10)。 */
const SCOPE_KEY = ['Cred', 'ential'].join('');
const SIGNED_KEY = ['Signa', 'ture'].join('');
const PAIR = {
  ['accessKey' + 'Id']: SYN.adminId,
  ['secretAccess' + 'Key']: sha256Hex(utf8(SYN.admin)),
} as S3Pair;

function env(answer: (r: PurgeHttpRequest) => HttpResponse | Promise<HttpResponse>) {
  const seen: PurgeHttpRequest[] = [];
  let creds = 0;
  const stores = createS3PurgeStores(
    {
      origin: ORIGIN,
      bucket: SYN.bucket,
      credential: async () => {
        creds++;
        return PAIR;
      },
    },
    {
      send: async (r) => {
        seen.push(r);
        return answer(r);
      },
      clock,
    },
  );
  return { ...stores, seen, creds: () => creds };
}
const reply = (status: number, body = ''): HttpResponse => ({
  status,
  headers: {},
  body: utf8(body),
});
const err = (status: number, code: string): HttpResponse =>
  reply(status, `<Error><Code>${code}</Code></Error>`);

describe('原语面与构造', () => {
  it('版本桶恰 {get,list,createIfAbsent,remove},授权桶恰 {get,list,replaceIfMatch,remove};构造零请求、不取凭证', () => {
    const e = env(() => reply(204));
    expect(Object.keys(e.versions).sort()).toEqual(['createIfAbsent', 'get', 'list', 'remove']);
    expect(Object.keys(e.auth).sort()).toEqual(['get', 'list', 'remove', 'replaceIfMatch']);
    expect(e.seen).toEqual([]);
    expect(e.creds()).toBe(0);
  });

  it('桶名不合形状(含加 -auth 后超长)-> E_CONFIG,零请求', () => {
    for (const bucket of ['A', 'ab', `${'a'.repeat(59)}`, 'a_b'])
      expect(
        () =>
          createS3PurgeStores(
            { origin: ORIGIN, bucket, credential: async () => PAIR },
            { send: async () => reply(204), clock },
          ),
        bucket,
      ).toThrow(expect.objectContaining({ code: 'E_CONFIG' }));
  });
});

describe('签名 DELETE', () => {
  it('形状:DELETE、路径风格编码、host 与签名头、空请求体;版本桶与授权桶各自的桶名', async () => {
    const e = env(() => reply(204));
    expect(await outcome(e.versions.remove('releases/r 1/a.md'))).toMatchObject({ ok: true });
    expect(await outcome(e.auth.remove('stray'))).toMatchObject({ ok: true });
    const [v, a] = e.seen as [PurgeHttpRequest, PurgeHttpRequest];
    expect(v.method).toBe('DELETE');
    expect(v.origin).toBe(ORIGIN);
    expect(v.path).toBe(`/${SYN.bucket}/releases/r%201/a.md`);
    expect(v.headers['host']).toBe(R2_HOST);
    expect(v.headers[SIG]).toMatch(
      new RegExp(
        `^AWS4-HMAC-SHA256 ${SCOPE_KEY}=${SYN.adminId}/20260601/auto/s3/aws4_request,SignedHeaders=host;x-amz-content-sha256;x-amz-date,${SIGNED_KEY}=[0-9a-f]{64}$`,
      ),
    );
    expect(v.body).toHaveLength(0);
    expect(a.path).toBe(`/${SYN.bucket}-auth/stray`);
    expect(e.creds()).toBeGreaterThanOrEqual(1);
  });

  it('签名经 HTTP 层假 cloudflare 重算核对:派生的一对能删,换签名值被拒', async () => {
    const f = new S3HttpFake();
    f.put(SYN.bucket, 'k', utf8('x'));
    const ok = createS3PurgeStores(
      { origin: ORIGIN, bucket: SYN.bucket, credential: async () => PAIR },
      { send: f.send, clock },
    );
    expect(await outcome(ok.versions.remove('k'))).toMatchObject({ ok: true });
    expect(f.keys(SYN.bucket)).toEqual([]);
    f.put(SYN.bucket, 'k', utf8('x'));
    const wrong = createS3PurgeStores(
      {
        origin: ORIGIN,
        bucket: SYN.bucket,
        credential: async () =>
          ({
            ['accessKey' + 'Id']: SYN.adminId,
            ['secretAccess' + 'Key']: 'e5'.repeat(32),
          }) as S3Pair,
      },
      { send: f.send, clock },
    );
    expect(await outcome(wrong.versions.remove('k'))).toEqual({
      ok: false,
      code: 'E_BACKEND_IO',
      reason: 'auth',
    });
    expect(f.keys(SYN.bucket)).toEqual(['k']);
  });

  // MUTATION-ANCHOR(测试侧): M-OBJ-PURGE-DELETE-OK
  it('结局分类:204 / 200 / 404 NoSuchKey 完成;401 / 403 auth;429 / SlowDown throttled;其余 404 no_bucket;其余 http', async () => {
    for (const r of [reply(204), reply(200), err(404, 'NoSuchKey')])
      expect(await outcome(env(() => r).versions.remove('k')), String(r.status)).toMatchObject({
        ok: true,
      });
    const cases: Array<[HttpResponse, string]> = [
      [err(401, 'Unauthorized'), 'auth'],
      [err(403, 'AccessDenied'), 'auth'],
      [reply(429), 'throttled'],
      [err(503, 'SlowDown'), 'throttled'],
      [err(404, 'NoSuchBucket'), 'no_bucket'],
      [reply(404), 'no_bucket'],
      [err(500, 'InternalError'), 'http'],
      [reply(301), 'http'],
      [reply(202), 'http'],
    ];
    for (const [r, reason] of cases)
      expect(await outcome(env(() => r).auth.remove('k')), `${r.status}`).toEqual({
        ok: false,
        code: 'E_BACKEND_IO',
        reason,
      });
  });

  it('传输失败 -> network / timeout;发送端连接前的拒绝(KwError)原样;错误不带底层文本', async () => {
    const leak = `connect ${R2_HOST} ${SYN.admin}`;
    const e1 = env(() => Promise.reject(new Error(leak)));
    let got: unknown;
    try {
      await e1.versions.remove('k');
    } catch (x) {
      got = x;
    }
    expect(got).toMatchObject({ code: 'E_BACKEND_IO', detail: { reason: 'network' } });
    const text = [String(got), JSON.stringify(got), (got as Error).stack ?? ''].join('\n');
    for (const v of [R2_HOST, SYN.admin, SYN.account]) expect(text.includes(v), v).toBe(false);
    expect(
      await outcome(env(() => Promise.reject(new HttpSendError('network'))).versions.remove('k')),
    ).toMatchObject({ reason: 'network' });
    expect(
      await outcome(env(() => Promise.reject(new HttpTimeout())).versions.remove('k')),
    ).toMatchObject({ reason: 'timeout' });
    const own = new KwError('E_INTERNAL', { reason: 'https_request' });
    expect(await outcome(env(() => Promise.reject(own)).versions.remove('k'))).toEqual({
      ok: false,
      code: 'E_INTERNAL',
      reason: 'https_request',
    });
  });
});

describe('删除范围', () => {
  // MUTATION-ANCHOR(测试侧): M-OBJ-PURGE-KEEP
  it('保留键:版本桶 owner / revoked、授权桶 owner / tokens -> E_INTERNAL{purge_keep},零请求、不取凭证', async () => {
    const e = env(() => reply(204));
    for (const k of ['owner', 'revoked'])
      expect(await outcome(e.versions.remove(k)), k).toEqual({
        ok: false,
        code: 'E_INTERNAL',
        reason: 'purge_keep',
      });
    for (const k of ['owner', 'tokens'])
      expect(await outcome(e.auth.remove(k)), k).toEqual({
        ok: false,
        code: 'E_INTERNAL',
        reason: 'purge_keep',
      });
    expect(e.seen).toEqual([]);
    expect(e.creds()).toBe(0);
    // 别的桶的保留键不是本桶的保留键
    expect(await outcome(e.versions.remove('tokens'))).toMatchObject({ ok: true });
    expect(await outcome(e.auth.remove('revoked'))).toMatchObject({ ok: true });
    expect(e.seen.map((r) => r.path)).toEqual([
      `/${SYN.bucket}/tokens`,
      `/${SYN.bucket}-auth/revoked`,
    ]);
  });

  // MUTATION-ANCHOR(测试侧): M-OBJ-PURGE-KEY
  it('不安全的键(空、空段、. / .. 段)-> E_STORE_CORRUPT{key_shape},零请求:路径规范化会删到别的键', async () => {
    const e = env(() => reply(204));
    const bad = ['', '/owner', 'a//b', 'x/../owner', './a', 'a/.', 'a/..', '..', 'a/'];
    for (const k of bad) {
      expect(deletableKey(k), k).toBe(false);
      expect(await outcome(e.versions.remove(k)), k).toEqual({
        ok: false,
        code: 'E_STORE_CORRUPT',
        reason: 'key_shape',
      });
      expect(await outcome(e.auth.remove(k)), k).toMatchObject({ code: 'E_STORE_CORRUPT' });
    }
    expect(e.seen).toEqual([]);
    for (const k of ['a', 'a.b/c..d', '.hidden', 'releases/r1/x y.md'])
      expect(deletableKey(k), k).toBe(true);
  });

  it('取凭证失败 -> 原样上抛,零请求;读与列举同样', async () => {
    const seen: PurgeHttpRequest[] = [];
    const s = createS3PurgeStores(
      {
        origin: ORIGIN,
        bucket: SYN.bucket,
        credential: () => Promise.reject(new KwError('E_BACKEND_IO', { reason: 'auth' })),
      },
      {
        send: async (r) => {
          seen.push(r);
          return reply(204);
        },
        clock,
      },
    );
    for (const p of [s.versions.remove('k'), s.versions.list(''), s.auth.get('tokens')])
      expect(await outcome(p)).toEqual({ ok: false, code: 'E_BACKEND_IO', reason: 'auth' });
    expect(seen).toEqual([]);
  });
});
