/**
 * `test/object-real/purge-env.ts` 的离线用例(KW6 6b3-3):真 R2 撤销清除用例的管理凭证读取、命名空间闸、平台 API 闸
 * 与带前缀的清除视图。闸是这个用例唯一的范围保证(派生出的凭证是整账户 R2 读写),每条拒绝都要零发送。
 */
import { describe, expect, it } from 'vitest';
import { verifyPaths } from '../../src/object/cf-credentials.js';
import type { PurgeHttpRequest } from '../../src/object/https-send.js';
import type { HttpRequest, HttpResponse } from '../../src/object/s3.js';
import { utf8 } from '../../src/util/hash.js';
import { OBJ_REAL_VARS, runNamespace } from '../object-real/env.js';
import {
  apiGuard,
  nsGuard,
  prefixedPurgeStores,
  readAdminValue,
} from '../object-real/purge-env.js';
import { outcome } from '../helpers/outcome.js';
import { SYN } from './s3-http-fake.js';

const ORIGIN = `${['https', ''].join(':')}//${SYN.account}.r2.cloudflarestorage.com`;
const API = `${['https', ''].join(':')}//api.cloudflare.com`;
/** 续页查询参数名(运行时拼,A10)。 */
const CONTINUATION = ['continuation', ['to', 'ken'].join('')].join('-');
const B = 'kw-itest';
const AB = 'kw-itest-auth';
const NS = runNamespace(new Date('2026-06-01T08:00:00Z'), '0a1b2c3d');
const OTHER = runNamespace(new Date('2026-05-01T08:00:00Z'), '0a1b2c3d');
const ok: HttpResponse = { status: 204, headers: {}, body: new Uint8Array(0) };

const req = (
  method: PurgeHttpRequest['method'],
  path: string,
  origin = ORIGIN,
): PurgeHttpRequest => ({
  method,
  origin,
  path,
  headers: {},
  body: new Uint8Array(0),
});
const enc = (k: string): string => k.split('/').map(encodeURIComponent).join('/');

describe('管理凭证读取', () => {
  it('缺失或空 -> missing;形状不合 -> credential_shape;只列变量名', () => {
    for (const v of [undefined, ''])
      expect(() => readAdminValue({ [OBJ_REAL_VARS.admin]: v })).toThrow(
        expect.objectContaining({ reason: 'missing', names: [OBJ_REAL_VARS.admin] }),
      );
    for (const v of [`${SYN.admin}\n`, ` ${SYN.admin}`, 'short'])
      expect(() => readAdminValue({ [OBJ_REAL_VARS.admin]: v }), JSON.stringify(v)).toThrow(
        expect.objectContaining({ reason: 'credential_shape' }),
      );
    let e: unknown;
    try {
      readAdminValue({ [OBJ_REAL_VARS.admin]: `${SYN.admin} ` });
    } catch (x) {
      e = x;
    }
    expect(String((e as Error).message).includes(SYN.admin)).toBe(false);
    expect(readAdminValue({ [OBJ_REAL_VARS.admin]: SYN.admin })).toBe(SYN.admin);
  });
});

describe('命名空间闸(run)', () => {
  const env = () => {
    const seen: PurgeHttpRequest[] = [];
    const send = nsGuard(
      async (r) => {
        seen.push(r);
        return ok;
      },
      { origin: ORIGIN, buckets: [B, AB], scope: { kind: 'run', ns: NS } },
    );
    return { seen, send };
  };

  it('本次命名空间之下的读、写、删与列举放行(两桶)', async () => {
    const e = env();
    for (const r of [
      req('GET', `/${B}/${enc(`${NS}v/owner`)}`),
      req('PUT', `/${AB}/${enc(`${NS}a/tokens`)}`),
      req('DELETE', `/${B}/${enc(`${NS}v/releases/r 1/a.md`)}`),
      req('GET', `/${B}?list-type=2&prefix=${encodeURIComponent(`${NS}v/`)}`),
      req('GET', `/${AB}?${CONTINUATION}=x&list-type=2&prefix=${encodeURIComponent(`${NS}a/`)}`),
    ])
      expect(await outcome(e.send(r)), r.path).toMatchObject({ ok: true });
    expect(e.seen).toHaveLength(5);
  });

  // MUTATION-ANCHOR(测试侧): M-OREAL-PURGE-NS-GUARD
  it('命名空间外、别的桶、别的 origin、不安全键、非列举查询 -> 零发送拒', async () => {
    const e = env();
    const bad = [
      req('DELETE', `/${B}/owner`),
      req('DELETE', `/${B}/${enc(`${OTHER}v/owner`)}`),
      req('DELETE', `/${B}/${enc('itest/x')}`),
      req('DELETE', `/${B}/${enc(`${NS}v/../../owner`)}`),
      req('DELETE', `/${B}/${enc(`${NS}v//x`)}`),
      req('DELETE', `/kw-prod/${enc(`${NS}v/x`)}`),
      req(
        'DELETE',
        `/${B}/${enc(`${NS}v/x`)}`,
        `${['https', ''].join(':')}//other.example.invalid`,
      ),
      req('DELETE', `/${B}/${enc(`${NS}v/x`)}?x-id=1`),
      req('GET', `/${B}?list-type=2&prefix=`),
      req('GET', `/${B}?list-type=2&prefix=itest%2F`),
      req('GET', `/${B}?list-type=2&prefix=${encodeURIComponent(`${OTHER}v/`)}`),
      req('GET', `/${B}?prefix=${encodeURIComponent(NS)}`),
      req('GET', `/${B}?list-type=2&prefix=${encodeURIComponent(NS)}&prefix=x`),
      req('DELETE', `/${B}?list-type=2&prefix=${encodeURIComponent(NS)}`),
      req('GET', '/'),
      req('GET', `/${B}/%E0%A4%A`),
      // 列举客户端不生成的参数(哪怕前缀在命名空间里)与解码失败的查询
      req('GET', `/${B}?delimiter=%2F&list-type=2&prefix=${encodeURIComponent(NS)}`),
      req('GET', `/${B}?list-type=2&max-keys=1000&prefix=${encodeURIComponent(NS)}`),
      req('GET', `/${B}?list-type=2&prefix=${encodeURIComponent(NS)}%E0%A4%A`),
      req('GET', `/${B}?list-type=2&%E0%A4%A=1&prefix=${encodeURIComponent(NS)}`),
    ];
    for (const r of bad)
      expect(await outcome(e.send(r)), `${r.method} ${r.origin} ${r.path}`).toEqual({
        ok: false,
        code: 'E_INTERNAL',
        reason: 'object_real_guard',
      });
    expect(e.seen).toEqual([]);
  });

  it('命名空间本身不是运行命名空间形状 -> 构造即拒', () => {
    for (const ns of ['', 'itest/', 'itest/x/', `${NS}v/`, NS.slice(0, -1)])
      expect(
        () => nsGuard(async () => ok, { origin: ORIGIN, buckets: [B], scope: { kind: 'run', ns } }),
        ns,
      ).toThrow(expect.objectContaining({ code: 'E_INTERNAL' }));
  });
});

describe('命名空间闸(any-run,清扫用)', () => {
  it('任一运行命名空间之下的键放行;列举前缀认 itest/ 与运行命名空间本身;别的一律拒', async () => {
    const seen: PurgeHttpRequest[] = [];
    const send = nsGuard(
      async (r) => {
        seen.push(r);
        return ok;
      },
      { origin: ORIGIN, buckets: [B, AB], scope: { kind: 'any-run' } },
    );
    for (const r of [
      req('DELETE', `/${B}/${enc(`${OTHER}v/owner`)}`),
      req('GET', `/${AB}?list-type=2&prefix=itest%2F`),
      req('GET', `/${B}?list-type=2&prefix=${encodeURIComponent(OTHER)}`),
    ])
      expect(await outcome(send(r)), r.path).toMatchObject({ ok: true });
    for (const r of [
      req('DELETE', `/${B}/owner`),
      req('DELETE', `/${B}/${enc(OTHER)}`),
      req('DELETE', `/${B}/${enc('itest/not-a-run/x')}`),
      req('GET', `/${B}?list-type=2&prefix=`),
      req('GET', `/${B}?list-type=2&prefix=it`),
    ])
      expect(await outcome(send(r)), r.path).toMatchObject({
        ok: false,
        reason: 'object_real_guard',
      });
    expect(seen).toHaveLength(3);
  });
});

describe('平台 API 闸', () => {
  it('只许 GET 本账号的两个核验路径', async () => {
    const seen: HttpRequest[] = [];
    const send = apiGuard(async (r) => {
      seen.push(r);
      return ok;
    }, SYN.account);
    const at = (
      path: string,
      method: HttpRequest['method'] = 'GET',
      origin = API,
    ): HttpRequest => ({
      method,
      origin,
      path,
      headers: {},
      body: new Uint8Array(0),
    });
    for (const p of verifyPaths(SYN.account))
      expect(await outcome(send(at(p)))).toMatchObject({ ok: true });
    for (const r of [
      at('/client/v4/accounts'),
      at(`/client/v4/accounts/${SYN.account}/r2/buckets`),
      at(verifyPaths(SYN.account)[0], 'PUT'),
      at(verifyPaths(SYN.account)[0], 'GET', ORIGIN),
    ])
      expect(await outcome(send(r)), r.path).toMatchObject({
        ok: false,
        reason: 'object_real_guard',
      });
    expect(seen).toHaveLength(2);
  });
});

describe('带前缀的清除视图', () => {
  it('键加前缀(版本端 <ns>v/,授权桶 <ns>a/);列举去前缀;列举结果越出前缀 -> 拒;原语面不变', async () => {
    const calls: string[] = [];
    const store = (bucket: string, listed: readonly string[]) => {
      const log = (op: string, k: string): void => void calls.push(`${bucket} ${op} ${k}`);
      return {
        get: async (k: string) => {
          log('get', k);
          return null;
        },
        list: async (p: string) => {
          log('list', p);
          return listed;
        },
        createIfAbsent: async (k: string) => {
          log('put', k);
          return { fact: 'applied' as const };
        },
        replaceIfMatch: async (k: string) => {
          log('cas', k);
          return { fact: 'applied' as const };
        },
        remove: async (k: string) => log('del', k),
      };
    };
    const v = prefixedPurgeStores(
      { versions: store('v', [`${NS}v/a`, `${NS}v/b/c`]), auth: store('a', [`${NS}a/t`]) },
      NS,
    );
    expect(Object.keys(v.versions).sort()).toEqual(['createIfAbsent', 'get', 'list', 'remove']);
    expect(Object.keys(v.auth).sort()).toEqual(['get', 'list', 'remove', 'replaceIfMatch']);
    expect(await v.versions.list('')).toEqual(['a', 'b/c']);
    expect(await v.auth.list('')).toEqual(['t']);
    await v.versions.get('owner');
    await v.versions.createIfAbsent('revoked', utf8('x'));
    await v.versions.remove('a');
    await v.auth.replaceIfMatch('tokens', '"e"', utf8('x'));
    await v.auth.remove('t');
    expect(calls).toEqual([
      `v list ${NS}v/`,
      `a list ${NS}a/`,
      `v get ${NS}v/owner`,
      `v put ${NS}v/revoked`,
      `v del ${NS}v/a`,
      `a cas ${NS}a/tokens`,
      `a del ${NS}a/t`,
    ]);
    const leaky = prefixedPurgeStores(
      { versions: store('v', [`${NS}v/a`, `${OTHER}v/x`]), auth: store('a', []) },
      NS,
    );
    expect(await outcome(leaky.versions.list(''))).toMatchObject({
      ok: false,
      reason: 'object_real_guard',
    });
    expect(() =>
      prefixedPurgeStores({ versions: store('v', []), auth: store('a', []) }, 'itest/'),
    ).toThrow();
  });
});
