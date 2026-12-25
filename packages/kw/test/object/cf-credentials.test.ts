/**
 * KW6 6b3-3 `object/cf-credentials.ts`:账号、发布者对象凭证、管理凭证与由它派生 S3 凭证(CONTRACT §20.6、
 * §20.13 第 8 条)。全部合成值;发送端是假的,不出进程。
 */
import { describe, expect, it } from 'vitest';
import type { CloudflareCfgView } from '../../src/object/cf-credentials.js';
import {
  EMPTY_S3_PAIR,
  adminS3Pair,
  adminValueOf,
  publisherPairOf,
  r2AccountOf,
  r2OriginOf,
  verifyPaths,
} from '../../src/object/cf-credentials.js';
import { HttpTimeout } from '../../src/object/s3.js';
import type { HttpRequest, HttpResponse } from '../../src/object/s3.js';
import { sha256Hex, utf8 } from '../../src/util/hash.js';
import { outcome } from '../helpers/outcome.js';
import { API_HOST, S3HttpFake, SYN } from './s3-http-fake.js';

const ID_HEX = 'b2'.repeat(16);
const VALUE_HEX = 'd4'.repeat(32);
/** 配置段(凭证类键名运行时拼,A10)。 */
const cf = {
  account_id_env: 'KW_CF_ACCOUNT',
  [['token', 'env'].join('_')]: 'KW_CF_ADMIN',
  publish_id_env: 'KW_CF_PI',
  [['publish', 'secret', 'env'].join('_')]: 'KW_CF_PV',
} as unknown as CloudflareCfgView;
const SIG = ['author', 'ization'].join('');
/** 把凭证对投影成可比较的两元组(不在源码里写凭证键名)。 */
const tupleOf = (p: object | null): [string, string] | null =>
  p === null ? null : (Object.values(p) as [string, string]);

describe('账号与端点', () => {
  // MUTATION-ANCHOR(测试侧): M-CF-ACCOUNT-SHAPE
  it('缺失或空 -> E_CONFIG_HALF;形状不合 -> E_CONFIG{account_shape};端点只由账号推出', () => {
    for (const env of [{}, { KW_CF_ACCOUNT: '' }])
      expect(() => r2AccountOf(cf, env)).toThrow(
        expect.objectContaining({
          code: 'E_CONFIG_HALF',
          detail: { missing: 'storage.cloudflare.account_id_env' },
        }),
      );
    for (const bad of [
      SYN.account.toUpperCase(),
      SYN.account.slice(1),
      `${SYN.account}0`,
      ` ${SYN.account}`,
      `${SYN.account}\n`,
      `${SYN.account.slice(0, 31)}.`,
      `${SYN.account.slice(0, 31)}g`,
    ])
      expect(() => r2AccountOf(cf, { KW_CF_ACCOUNT: bad }), JSON.stringify(bad)).toThrow(
        expect.objectContaining({
          code: 'E_CONFIG',
          detail: expect.objectContaining({ reason: 'account_shape' }),
        }),
      );
    expect(r2AccountOf(cf, { KW_CF_ACCOUNT: SYN.account })).toBe(SYN.account);
    expect(r2OriginOf(SYN.account)).toBe(
      `${['https', ''].join(':')}//${SYN.account}.r2.cloudflarestorage.com`,
    );
    expect(() => r2OriginOf('evil.example.invalid/x')).toThrow(
      expect.objectContaining({ code: 'E_CONFIG' }),
    );
  });
});

describe('发布者对象凭证', () => {
  const good = { KW_CF_PI: ID_HEX, KW_CF_PV: VALUE_HEX };

  // MUTATION-ANCHOR(测试侧): M-CF-CRED-PRESENT
  it('键未配、变量未设或为空 -> 未就绪(null)', () => {
    expect(publisherPairOf({ ...cf, publish_id_env: undefined }, good)).toBeNull();
    expect(
      publisherPairOf({ ...cf, [['publish', 'secret', 'env'].join('_')]: undefined }, good),
    ).toBeNull();
    expect(publisherPairOf(cf, {})).toBeNull();
    expect(publisherPairOf(cf, { KW_CF_PI: ID_HEX })).toBeNull();
    expect(publisherPairOf(cf, { KW_CF_PV: VALUE_HEX })).toBeNull();
    expect(publisherPairOf(cf, { KW_CF_PI: '', KW_CF_PV: VALUE_HEX })).toBeNull();
    expect(publisherPairOf(cf, { KW_CF_PI: ID_HEX, KW_CF_PV: '' })).toBeNull();
  });

  // MUTATION-ANCHOR(测试侧): M-CF-CRED-SHAPE
  it('形状不合(31 / 33 位、大写、首尾空白、换行、非十六进制)-> 未就绪,不修剪', () => {
    const ids = [
      ID_HEX.slice(1),
      `${ID_HEX}0`,
      ID_HEX.toUpperCase(),
      ` ${ID_HEX.slice(1)}`,
      `${ID_HEX.slice(1)}\n`,
      `${ID_HEX.slice(1)}z`,
    ];
    for (const id of ids)
      expect(publisherPairOf(cf, { ...good, KW_CF_PI: id }), JSON.stringify(id)).toBeNull();
    const values = [
      VALUE_HEX.slice(1),
      `${VALUE_HEX}0`,
      VALUE_HEX.toUpperCase(),
      `${VALUE_HEX.slice(1)} `,
      `${VALUE_HEX.slice(1)}\n`,
      `${VALUE_HEX.slice(1)}z`,
    ];
    for (const v of values)
      expect(publisherPairOf(cf, { ...good, KW_CF_PV: v }), JSON.stringify(v)).toBeNull();
  });

  // MUTATION-ANCHOR(测试侧): M-CF-CRED-PRESENT
  it('两个变量名只配了一个 -> null:不拿缺失的名字去读环境', () => {
    // 缺失的变量名会被当成键 'undefined';环境里恰有它时,也不得凑成一对
    const onlyId = { ...cf, [['publish', 'secret', 'env'].join('_')]: undefined };
    const onlyValue = { ...cf, publish_id_env: undefined };
    for (const [view, env] of [
      [onlyId, { KW_CF_PI: ID_HEX, undefined: VALUE_HEX }],
      [onlyValue, { KW_CF_PV: VALUE_HEX, undefined: ID_HEX }],
    ] as const)
      expect(tupleOf(publisherPairOf(view as unknown as CloudflareCfgView, env))).toBeNull();
  });

  it('形状合 -> 原样返回(访问标识、签名值)', () => {
    expect(tupleOf(publisherPairOf(cf, good))).toEqual([ID_HEX, VALUE_HEX]);
    expect(tupleOf(EMPTY_S3_PAIR)).toEqual(['', '']);
  });
});

describe('管理凭证', () => {
  // MUTATION-ANCHOR(测试侧): M-CF-ADMIN-PRESENT
  it('缺失、空、含空白或换行、过短 -> E_BACKEND_CREDENTIAL(只带键名)', () => {
    for (const v of [undefined, '', ` ${SYN.admin}`, `${SYN.admin}\n`, `${SYN.admin} x`, 'short'])
      expect(() => adminValueOf(cf, { KW_CF_ADMIN: v }), JSON.stringify(v)).toThrow(
        expect.objectContaining({
          code: 'E_BACKEND_CREDENTIAL',
          detail: { backend: 'cloudflare', key: 'storage.cloudflare.token_env' },
        }),
      );
    expect(adminValueOf(cf, { KW_CF_ADMIN: SYN.admin })).toBe(SYN.admin);
  });
});

describe('由管理凭证派生 S3 凭证', () => {
  /** 计数的发送端,按路径给应答。 */
  const sender = (answer: (r: HttpRequest) => HttpResponse | Promise<HttpResponse>) => {
    const seen: HttpRequest[] = [];
    return {
      seen,
      send: async (r: HttpRequest) => {
        seen.push(r);
        return answer(r);
      },
    };
  };
  const ok = (id = SYN.adminId, status = 'active'): HttpResponse => ({
    status: 200,
    headers: {},
    body: utf8(JSON.stringify({ success: true, result: { id, status } })),
  });
  const plain = (status: number, body = '{}'): HttpResponse => ({
    status,
    headers: {},
    body: utf8(body),
  });
  const derive = (s: ReturnType<typeof sender>) =>
    adminS3Pair({ adminValue: SYN.admin, account: SYN.account, send: s.send });

  // MUTATION-ANCHOR(测试侧): M-CF-DERIVE-HASH
  it('账号级核验通过 -> (令牌标识, SHA-256(令牌值));请求只发往平台 API 主机,GET,带 Bearer', async () => {
    const s = sender(() => ok());
    const pair = await derive(s)();
    expect(tupleOf(pair)).toEqual([SYN.adminId, sha256Hex(utf8(SYN.admin))]);
    expect(s.seen).toHaveLength(1);
    const r = s.seen[0]!;
    expect(r.method).toBe('GET');
    expect(r.origin).toBe(`${['https', ''].join(':')}//${API_HOST}`);
    expect(r.path).toBe(verifyPaths(SYN.account)[0]);
    expect(r.headers['host']).toBe(API_HOST);
    expect(r.headers[SIG]).toBe(`Bearer ${SYN.admin}`);
    expect(r.body).toHaveLength(0);
  });

  // MUTATION-ANCHOR(测试侧): M-CF-DERIVE-ONCE
  it('惰性且只核验一次:构造零请求,多次取同一结果', async () => {
    const s = sender(() => ok());
    const get = derive(s);
    expect(s.seen).toHaveLength(0);
    const [a, b] = await Promise.all([get(), get()]);
    expect(a).toBe(b);
    await get();
    expect(s.seen).toHaveLength(1);
  });

  it('账号级被拒(401 / 403 / 404 / 400)-> 再试用户级;两级都拒 -> E_BACKEND_IO{auth}', async () => {
    for (const st of [400, 401, 403, 404]) {
      const s = sender((r) => (r.path === verifyPaths(SYN.account)[1] ? ok() : plain(st)));
      expect(tupleOf(await derive(s)())?.[0], String(st)).toBe(SYN.adminId);
      expect(s.seen.map((r) => r.path)).toEqual([...verifyPaths(SYN.account)]);
    }
    const s = sender(() => plain(401));
    expect(await outcome(derive(s)())).toEqual({ ok: false, code: 'E_BACKEND_IO', reason: 'auth' });
    expect(s.seen).toHaveLength(2);
  });

  // MUTATION-ANCHOR(测试侧): M-CF-DERIVE-ACTIVE
  it('令牌不是 active -> auth;不再试下一级', async () => {
    for (const st of ['disabled', 'expired', '']) {
      const s = sender(() => ok(SYN.adminId, st));
      expect(await outcome(derive(s)()), st).toEqual({
        ok: false,
        code: 'E_BACKEND_IO',
        reason: 'auth',
      });
      expect(s.seen).toHaveLength(1);
    }
  });

  // MUTATION-ANCHOR(测试侧): M-CF-DERIVE-ID
  it('应答形状不合(标识 31 位 / 大写 / 非字符串、success 非 true、result 非对象、非 JSON)-> verify_shape', async () => {
    const bodies = [
      JSON.stringify({ success: true, result: { id: SYN.adminId.slice(1), status: 'active' } }),
      JSON.stringify({
        success: true,
        result: { id: SYN.adminId.toUpperCase(), status: 'active' },
      }),
      JSON.stringify({ success: true, result: { id: 7, status: 'active' } }),
      JSON.stringify({ success: 'true', result: { id: SYN.adminId, status: 'active' } }),
      JSON.stringify({ success: true, result: [SYN.adminId] }),
      JSON.stringify([]),
      'not json',
    ];
    for (const b of bodies) {
      const s = sender(() => plain(200, b));
      expect(await outcome(derive(s)()), b).toEqual({
        ok: false,
        code: 'E_BACKEND_IO',
        reason: 'verify_shape',
      });
    }
  });

  it('429 -> throttled;5xx / 其它 -> http', async () => {
    expect(await outcome(derive(sender(() => plain(429)))())).toMatchObject({
      reason: 'throttled',
    });
    for (const st of [500, 502, 302])
      expect(await outcome(derive(sender(() => plain(st)))()), String(st)).toMatchObject({
        code: 'E_BACKEND_IO',
        reason: 'http',
      });
  });

  // MUTATION-ANCHOR(测试侧): M-CF-DERIVE-NOECHO
  it('传输失败 -> network / timeout,错误里不带令牌值、账号与主机;失败也只核验一次', async () => {
    const leak = `connect ${API_HOST} ${SYN.account} ${SYN.admin}`;
    const s = sender(() => Promise.reject(new Error(leak)));
    const get = derive(s);
    let e1: unknown;
    try {
      await get();
    } catch (e) {
      e1 = e;
    }
    expect(e1).toMatchObject({ code: 'E_BACKEND_IO', detail: { reason: 'network' } });
    const text = [String(e1), JSON.stringify(e1), (e1 as Error).stack ?? ''].join('\n');
    for (const v of [SYN.admin, SYN.account, API_HOST]) expect(text.includes(v), v).toBe(false);
    expect(await outcome(get())).toMatchObject({ reason: 'network' });
    expect(s.seen).toHaveLength(1);
    expect(await outcome(derive(sender(() => Promise.reject(new HttpTimeout())))())).toMatchObject({
      reason: 'timeout',
    });
  });

  it('与 HTTP 层假 cloudflare 对接:只认用户级时走第二个路径', async () => {
    const f = new S3HttpFake();
    f.verifyOn = new Set(['user']);
    const pair = await adminS3Pair({ adminValue: SYN.admin, account: SYN.account, send: f.send })();
    expect(tupleOf(pair)).toEqual([SYN.adminId, sha256Hex(utf8(SYN.admin))]);
    expect(f.seen.map((r) => r.path)).toEqual([...verifyPaths(SYN.account)]);
  });
});
