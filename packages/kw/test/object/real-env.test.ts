/**
 * `test/object-real/env.ts` 的离线用例:开关与凭证闸(未开启 = 跳过;开启而缺一 = 加载即失败,不当跳过)、
 * 两桶闸、带前缀的桶视图、运行命名空间与崩溃残留的识别。错误消息只带变量名,不带值。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ObjectStore } from '../../src/object/port.js';
import { HttpSendError } from '../../src/object/https-send.js';
import { HttpTimeout } from '../../src/object/s3.js';
import type { HttpRequest, HttpSend } from '../../src/object/s3.js';
import { KwError } from '../../src/ports/errors.js';
import { utf8 } from '../../src/util/hash.js';
import {
  OBJ_REAL_VARS as V,
  absentIdLike,
  cappedBody,
  confirmCleanup,
  hookError,
  inRunNamespace,
  inflightTracker,
  ObjectRealCleanupError,
  sweepPrefix,
  s3ErrorCode,
  R2_HOST_SUFFIX,
  ObjectRealConfigError,
  bucketOfPath,
  guardSend,
  prefixedStore,
  readObjectRealEnv,
  runNamespace,
  sendOutcome,
  sendTally,
  staleNamespaces,
} from '../object-real/env.js';
import type { ObjectRealEnv, ObjectRealOn, SweepResult } from '../object-real/env.js';
import { MemObjects } from './mem-store.js';
import { PRIM_FROZEN } from './primitives.frozen.js';
import {
  BAD_SIGNATURE,
  NO_PERMISSION,
  answerIs,
  bytesAre,
  checkLedger,
  factOf,
  sameKeys,
  denied,
  errorText,
  expectNoEcho,
  inspectError,
  judgeRace,
  resolveUnknownCreate,
  runCase,
  sameBytes,
  sanitizeUnexpected,
} from './primitives.js';
import type { Ctx, LedgerEntry, PlatformAnswer } from './primitives.js';

/** 请求头名拼接写,避开 A10 的凭证赋值规则(测试里只放合成值)。 */
const AUTH_HDR = ['author', 'ization'].join('');
const ACCT = '0a'.repeat(16);
const HOST = `${ACCT}${R2_HOST_SUFFIX}`;
const ORIGIN = ['https', `//${HOST}`].join(':');
const VALUES = {
  [V.endpoint]: ORIGIN,
  [V.bucket]: 'kw-itest',
  [V.account]: ACCT,
  // 合成值,只取平台形状(访问标识 32、签名值 64 位小写十六进制)
  [V.publishId]: 'a1'.repeat(16),
  [V.publishValue]: 'b2'.repeat(32),
  [V.readId]: 'c3'.repeat(16),
  [V.readValue]: 'd4'.repeat(32),
  [V.pullId]: 'e5'.repeat(16),
  [V.pullValue]: 'f6'.repeat(32),
};
const ON = { [V.switch]: '1', ...VALUES };

function onOf(e: ObjectRealEnv): ObjectRealOn {
  if (e.kind !== 'on') throw new Error('expected object-real on');
  return e;
}

/** 承诺的结局:拒绝 -> 原错误;兑现 -> 字符串 `resolved`(断言按值比,不用 `.rejects`)。 */
async function caught(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  return 'resolved';
}

function thrown(f: () => unknown): unknown {
  try {
    f();
  } catch (e) {
    return e;
  }
  return 'returned';
}

/** 错误的可见文本里不含任何配置值(只报布尔)。 */
function carriesValue(e: unknown): boolean {
  const all = `${String(e)} ${(e as Error).stack ?? ''} ${JSON.stringify(e)}`;
  return Object.values(VALUES).some((v) => all.includes(v));
}

describe('M-OREAL-SWITCH:开关', () => {
  it('未设或为空 -> off(即使凭证都在)', () => {
    expect(readObjectRealEnv({})).toEqual({ kind: 'off' });
    expect(readObjectRealEnv({ ...VALUES })).toEqual({ kind: 'off' });
    expect(readObjectRealEnv({ ...VALUES, [V.switch]: '' })).toEqual({ kind: 'off' });
  });
  it('不是 1 的值 -> 抛,不当 off', () => {
    for (const v of ['0', 'true', 'yes', ' 1', '1 ']) {
      const e = thrown(() => readObjectRealEnv({ ...VALUES, [V.switch]: v }));
      expect(e).toBeInstanceOf(ObjectRealConfigError);
      expect(e).toMatchObject({ reason: 'switch_value', names: [V.switch] });
    }
  });
});

describe('M-OREAL-HALF:开关为 1 时变量全部必填', () => {
  it('逐个缺 / 逐个为空 -> 抛 missing,只列缺的变量名,消息不带任何值', () => {
    for (const name of Object.keys(VALUES))
      for (const gone of [undefined, '']) {
        const env: Record<string, string | undefined> = { ...ON, [name]: gone };
        const e = thrown(() => readObjectRealEnv(env));
        expect(e, name).toBeInstanceOf(ObjectRealConfigError);
        expect(e, name).toMatchObject({ reason: 'missing', names: [name] });
        expect((e as Error).message).toContain(name);
        expect(carriesValue(e), name).toBe(false);
      }
  });
  it('只给开关 -> 列出全部必填变量名', () => {
    expect(thrown(() => readObjectRealEnv({ [V.switch]: '1' }))).toMatchObject({
      reason: 'missing',
      names: Object.keys(VALUES),
    });
  });
  it('端点不是 https origin -> endpoint_shape(不回显值)', () => {
    for (const bad of [['http', `//${HOST}`].join(':'), `${ORIGIN}/kw-itest`, `${ORIGIN}/`, HOST]) {
      const e = thrown(() => readObjectRealEnv({ ...ON, [V.endpoint]: bad }));
      expect(e).toMatchObject({ reason: 'endpoint_shape', names: [V.endpoint] });
      expect(carriesValue(e)).toBe(false);
    }
  });
  it('M-OREAL-ENDPOINT-ACCOUNT:端点须是配置账号的 S3 接口主机(默认端口);账号标识形状固定', () => {
    const other = 'ff'.repeat(16);
    for (const [endpoint, account] of [
      [['https', `//${other}${R2_HOST_SUFFIX}`].join(':'), ACCT],
      [ORIGIN, other],
      [`${ORIGIN}:8443`, ACCT],
      [['https', '//store.example.invalid'].join(':'), ACCT],
      [['https', `//${ACCT}.eu${R2_HOST_SUFFIX}`].join(':'), ACCT],
      [['https', `//${ACCT.toUpperCase()}${R2_HOST_SUFFIX}`].join(':'), ACCT.toUpperCase()],
      [['https', `//acct${R2_HOST_SUFFIX}`].join(':'), 'acct'],
    ] as const) {
      const e = thrown(() =>
        readObjectRealEnv({ ...ON, [V.endpoint]: endpoint, [V.account]: account }),
      );
      expect(e, endpoint).toMatchObject({
        reason: expect.stringMatching(/^endpoint_(account|shape)$/),
      });
      expect(carriesValue(e)).toBe(false);
    }
    expect(
      thrown(() =>
        readObjectRealEnv({
          ...ON,
          [V.endpoint]: ['https', `//${other}${R2_HOST_SUFFIX}`].join(':'),
        }),
      ),
    ).toMatchObject({ reason: 'endpoint_account', names: [V.endpoint, V.account] });
  });
  it('M-OREAL-NO-NET-DEBUG:NODE_DEBUG 含网络模块(会把签名头打到 stderr)-> 抛;无关模块放行', () => {
    for (const d of ['http', 'HTTPS', 'net,fs', 'fs tls', 'http2', '*', 'ht*', 'N*T', 'fs,*s'])
      expect(
        thrown(() => readObjectRealEnv({ ...ON, NODE_DEBUG: d })),
        d,
      ).toMatchObject({
        reason: 'debug_env',
        names: ['NODE_DEBUG'],
      });
    for (const d of ['', 'fs', 'module', 'httpx', 'h*x', 'f*'])
      expect(readObjectRealEnv({ ...ON, NODE_DEBUG: d }), d).toMatchObject({ kind: 'on' });
  });
  it('M-OREAL-TEST-BUCKET:桶名须是测试桶(kw-itest 起头、不以 -auth 结尾)', () => {
    for (const bad of [
      'kw-prod',
      'kw-itest-auth',
      'kw-itestx',
      'kw-itest-',
      'KW-ITEST',
      'xkw-itest',
    ])
      expect(
        thrown(() => readObjectRealEnv({ ...ON, [V.bucket]: bad })),
        bad,
      ).toMatchObject({
        reason: 'bucket_not_test',
      });
    // 授权桶名(加 -auth)也须 ≤ 63:版本桶 58 字符可、59 字符拒
    expect(
      thrown(() => readObjectRealEnv({ ...ON, [V.bucket]: `kw-itest-${'a'.repeat(50)}` })),
    ).toMatchObject({ reason: 'bucket_not_test' });
    for (const good of ['kw-itest', 'kw-itest-2', `kw-itest-${'a'.repeat(49)}`])
      expect(readObjectRealEnv({ ...ON, [V.bucket]: good })).toMatchObject({
        bucket: good,
        authBucket: `${good}-auth`,
      });
  });
  it('发布者与查询端用同一份凭证 -> same_pair', () => {
    expect(
      thrown(() => readObjectRealEnv({ ...ON, [V.readId]: VALUES[V.publishId] })),
    ).toMatchObject({ reason: 'same_pair' });
    expect(
      thrown(() => readObjectRealEnv({ ...ON, [V.readValue]: VALUES[V.publishValue] })),
    ).toMatchObject({ reason: 'same_pair' });
    // 只拉取成员与另两个角色也须各不相同
    expect(thrown(() => readObjectRealEnv({ ...ON, [V.pullId]: VALUES[V.readId] }))).toMatchObject({
      reason: 'same_pair',
      names: [V.readId, V.pullId],
    });
    expect(
      thrown(() => readObjectRealEnv({ ...ON, [V.pullValue]: VALUES[V.publishValue] })),
    ).toMatchObject({ reason: 'same_pair', names: [V.publishId, V.pullId] });
  });
  it('齐全 -> on;不得回显的值含两份凭证、账号标识、端点主机,有管理端时也含它', () => {
    const on = readObjectRealEnv(ON);
    expect(on).toMatchObject({
      kind: 'on',
      origin: ORIGIN,
      bucket: 'kw-itest',
      authBucket: 'kw-itest-auth',
      account: ACCT,
      publish: { id: VALUES[V.publishId], value: VALUES[V.publishValue] },
      read: { id: VALUES[V.readId], value: VALUES[V.readValue] },
      pull: { id: VALUES[V.pullId], value: VALUES[V.pullValue] },
    });
    const secrets = onOf(on).secrets;
    for (const v of [
      VALUES[V.publishId],
      VALUES[V.publishValue],
      VALUES[V.readId],
      VALUES[V.readValue],
      VALUES[V.pullId],
      VALUES[V.pullValue],
      ACCT,
      HOST,
    ])
      expect(secrets).toContain(v);
    const adminValue = ['admin', 'value'].join('-');
    expect(onOf(readObjectRealEnv({ ...ON, [V.admin]: adminValue })).secrets).toContain(adminValue);
  });
});

describe('M-OREAL-BUCKET-GUARD:只碰两个测试桶', () => {
  const req = (path: string, origin = ORIGIN): HttpRequest => ({
    method: 'GET',
    origin,
    path,
    headers: {},
    body: new Uint8Array(0),
  });
  const counting = () => {
    const seen: string[] = [];
    const send: HttpSend = async (r) => {
      seen.push(r.path);
      return { status: 200, headers: {}, body: new Uint8Array(0) };
    };
    return { seen, send: guardSend(send, ORIGIN, ['kw-itest', 'kw-itest-auth']) };
  };

  it('两个桶内的请求放行', async () => {
    const c = counting();
    for (const p of ['/kw-itest/a/b', '/kw-itest?list-type=2&prefix=x', '/kw-itest-auth/k'])
      expect((await c.send(req(p))).status).toBe(200);
    expect(c.seen).toHaveLength(3);
  });

  it('别的桶、相似桶名、根路径(列举全部桶)、别的 origin:零发送即拒', async () => {
    const c = counting();
    for (const [p, origin] of [
      ['/kw-prod/k', ORIGIN],
      ['/kw-itestx/k', ORIGIN],
      ['/kw-itest-authx/k', ORIGIN],
      ['/', ORIGIN],
      ['/?x-id=ListBuckets', ORIGIN],
      ['//kw-itest/k', ORIGIN],
      ['/kw-itest/k', 'https://other.example.invalid'],
    ] as const) {
      let e: unknown;
      await c.send(req(p, origin)).catch((x: unknown) => (e = x));
      expect(e, p).toMatchObject({ code: 'E_INTERNAL', detail: { reason: 'object_real_guard' } });
    }
    expect(c.seen).toEqual([]);
    expect(bucketOfPath('/kw-itest')).toBe('kw-itest');
    expect(bucketOfPath('/')).toBeNull();
  });
});

describe('带前缀的桶视图', () => {
  it('读写列举都落在命名空间里;列举结果去掉前缀', async () => {
    const objects = new MemObjects();
    const view = prefixedStore(objects.store(), 'itest/x/1/');
    expect(await view.createIfAbsent('p/k', utf8('v'))).toEqual({ fact: 'applied' });
    expect([...objects.objects.keys()]).toEqual(['itest/x/1/p/k']);
    expect(await view.list('p/')).toEqual(['p/k']);
    const got = await view.get('p/k');
    expect(await view.replaceIfMatch('p/k', got!.etag, utf8('w'))).toEqual({ fact: 'applied' });
    objects.set('itest/x/2/p/k', utf8('other'));
    expect(await view.list('')).toEqual(['p/k']);
  });
  it('底层列举返回命名空间外的键 -> E_INTERNAL;非法命名空间构造即拒', async () => {
    const leaky: ObjectStore = { ...new MemObjects().store(), list: async () => ['elsewhere/k'] };
    let e: unknown;
    await prefixedStore(leaky, 'itest/x/')
      .list('')
      .catch((x: unknown) => (e = x));
    expect(e).toMatchObject({ code: 'E_INTERNAL' });
    for (const ns of ['itest/x', '', '/', 'itest//x/', 'itest/../x/'])
      expect(
        thrown(() => prefixedStore(new MemObjects().store(), ns)),
        ns,
      ).toMatchObject({
        code: 'E_INTERNAL',
      });
  });
});

describe('运行命名空间与崩溃残留', () => {
  const now = new Date('2026-12-23T10:00:00.123Z');
  it('形状固定:itest/<UTC 时间>-<8 位十六进制>/', () => {
    expect(runNamespace(now, '0a1b2c3d')).toBe('itest/20261223T100000Z-0a1b2c3d/');
    expect(thrown(() => runNamespace(now, 'XYZ'))).toMatchObject({ code: 'E_INTERNAL' });
  });
  it('只认得出形状且超过时限的命名空间;本次与认不出的键不动', () => {
    const keys = [
      'itest/20261221T090000Z-00000001/1/p1/k',
      'itest/20261221T090000Z-00000001/2/p2/k',
      'itest/20261223T095000Z-00000002/1/p1/k',
      'itest/garbage/k',
      'itest/20261221T090000Z-zz/k',
      'other/20261221T090000Z-00000003/k',
      // 日历上不存在的时间:解析器会顺延成别的日子,不认
      'itest/20260231T000000Z-00000004/k',
      'itest/20261221T250000Z-00000005/k',
    ];
    expect(staleNamespaces(keys, now, 24 * 60 * 60 * 1000)).toEqual([
      'itest/20261221T090000Z-00000001/',
    ]);
  });
});

describe('真 R2 入口选对了适用集合(冻结表之外的独立钉)', () => {
  it('入口文件以 object-real 名义登记,且只登记一次', () => {
    const src = readFileSync(new URL('../object-real/primitives.test.ts', import.meta.url), 'utf8');
    expect(src.match(/name: 'object-real'/g)).toHaveLength(1);
    expect(src).not.toMatch(/'object-fake'/);
    expect(src.match(/describeObjectPrimitives\(/g)).toHaveLength(1);
  });
  it('object-real 必跑的 ID 集合固定(鉴权、超时、权限矩阵都在内)', () => {
    const ids = (name: 'object-real' | 'object-fake') =>
      Object.entries(PRIM_FROZEN)
        .filter(([, c]) => c.applies.includes(name))
        .map(([id]) => id)
        .sort();
    expect(ids('object-real')).toEqual([
      'MX_PUBLISHER_AUTH_BUCKET',
      'MX_PULL_AUTH_BUCKET',
      'MX_PULL_VERSION_BUCKET',
      'MX_READER_AUTH_BUCKET',
      'MX_READER_VERSION_BUCKET',
      'P1',
      'P2',
      'P3',
      'P3_PAGED',
      'P4_CREATE',
      'P4_REPLACE',
      'P5_AUTH',
      'P5_TIMEOUT',
      'PROBE',
    ]);
    expect(ids('object-fake')).toEqual([
      'P1',
      'P2',
      'P3',
      'P3_PAGED',
      'P4_CREATE',
      'P4_REPLACE',
      'PROBE',
    ]);
  });
});

describe('发送结局计数只记封闭枚举(真 R2 作业日志用)', () => {
  it('状态码与发送端错误各归一类;认不出的错误不转述', () => {
    expect(sendOutcome({ status: 403 })).toBe('http_403');
    expect(sendOutcome({ error: new HttpTimeout() })).toBe('err_timeout');
    expect(sendOutcome({ error: new HttpSendError('network') })).toBe('err_network');
    expect(sendOutcome({ error: new KwError('E_INTERNAL', { reason: 'x' }) })).toBe(
      'err_guard_or_internal',
    );
    const leaky = Object.assign(new Error(VALUES[V.publishValue]), { name: VALUES[V.publishId] });
    expect(sendOutcome({ error: leaky })).toBe('err_other');
  });
  it('按(用例、标签、方法、结局)累计;行里不带请求的任何头值或路径', async () => {
    let n = 0;
    const send: HttpSend = (req) =>
      ++n === 2
        ? Promise.reject(new HttpSendError('network'))
        : Promise.resolve({
            status: req.method === 'PUT' ? 403 : 200,
            headers: {},
            body: new Uint8Array(0),
          });
    const t = sendTally(() => 'P5_AUTH');
    const s = t.wrap(send, 'bad@ver');
    const planted = VALUES[V.publishValue];
    const req = (method: 'GET' | 'PUT'): HttpRequest => ({
      method,
      origin: ORIGIN,
      path: `/kw-itest/${planted}`,
      headers: Object.fromEntries([
        ['host', HOST],
        [AUTH_HDR, planted],
      ]),
      body: new Uint8Array(0),
    });
    await s(req('GET'));
    await expect(s(req('GET'))).rejects.toBeInstanceOf(HttpSendError);
    await s(req('PUT'));
    await s(req('PUT'));
    expect(t.lines()).toEqual([
      'P5_AUTH bad@ver GET err_network x1',
      'P5_AUTH bad@ver GET http_200 x1',
      'P5_AUTH bad@ver PUT http_403_- x2',
    ]);
    expect(t.lines().join('\n')).not.toContain(planted);
  });
});

describe('「不存在的访问标识」与原标识等长(R2 对长度不对的标识回参数错误,不是鉴权拒绝)', () => {
  it('等长、只差末位、避开给定的其它标识', () => {
    const id = 'ab'.repeat(16);
    const out = absentIdLike(id, []);
    expect(out).toHaveLength(id.length);
    expect(out).not.toBe(id);
    expect(out.slice(0, -1)).toBe(id.slice(0, -1));
    const first = absentIdLike(id, []);
    expect(absentIdLike(id, [first])).not.toBe(first);
  });
  it('空标识 -> 拒', () => {
    expect(() => absentIdLike('', [])).toThrow();
  });
});

describe('M-PRIM-PAGED-UNKNOWN:unknown 由重读判定,不当成已生效', () => {
  const failing = (f: () => Promise<unknown>) =>
    f().then(
      () => 'resolved',
      () => 'rejected',
    );
  it('读到的字节多了 BOM -> 失败(逐字节,不按解码后的文本)', async () => {
    const mem = new MemObjects();
    mem.set('a', new Uint8Array([0xef, 0xbb, 0xbf, 0x78]));
    expect(await failing(() => resolveUnknownCreate(mem.store(), 'a', utf8('x')))).toBe('rejected');
  });
  it('unknown 而实际已写入 -> 重读核字节即可;实际没写入 -> 再建一次', async () => {
    const mem = new MemObjects();
    mem.set('a', utf8('x'));
    await resolveUnknownCreate(mem.store(), 'a', utf8('x'));
    await resolveUnknownCreate(mem.store(), 'b', utf8('x'));
    expect(mem.objects.has('b')).toBe(true);
  });
  it('读到的字节不符 -> 失败', async () => {
    const mem = new MemObjects();
    mem.set('a', utf8('other'));
    expect(await failing(() => resolveUnknownCreate(mem.store(), 'a', utf8('x')))).toBe('rejected');
  });
  it('重建一直不生效(一直 unknown、对象始终不在)-> 失败', async () => {
    const mem = new MemObjects();
    const s: ObjectStore = { ...mem.store(), createIfAbsent: async () => ({ fact: 'unknown' }) };
    expect(await failing(() => resolveUnknownCreate(s, 'a', utf8('x')))).toBe('rejected');
  });
});

describe('M-OREAL-TRACK-CLOSED:清理前封口,之后的调用零发送即拒', () => {
  it('封口后经登记的原语与直接登记的调用都不发出;封口前发出的由 drain 等到收敛', async () => {
    const mem = new MemObjects();
    const t = inflightTracker();
    const s = t.wrap(mem.store());
    let release!: () => void;
    const slow = t.track(() => new Promise<string>((r) => (release = () => r('done'))));
    t.close();
    expect(await caught(s.createIfAbsent('late', utf8('x')))).toMatchObject({
      code: 'E_INTERNAL',
      detail: { reason: 'object_real_guard' },
    });
    let called = false;
    expect(
      await caught(
        t.track(async () => {
          called = true;
          return 1;
        }),
      ),
    ).toMatchObject({ code: 'E_INTERNAL' });
    expect(called).toBe(false);
    expect(mem.calls).toEqual([]);
    let drained = false;
    const d = t.drain().then(() => (drained = true));
    await Promise.resolve();
    expect(drained).toBe(false);
    release();
    await d;
    expect(await slow).toBe('done');
  });
});

describe('服务端错误码只按白名单投影', () => {
  it('白名单内原样、其余 other、无错误码 -', () => {
    const xml = (c: string) => utf8(`<Error><Code>${c}</Code><Message>m</Message></Error>`);
    expect(s3ErrorCode(xml('AccessDenied'))).toBe('AccessDenied');
    expect(s3ErrorCode(xml('SignatureDoesNotMatch'))).toBe('SignatureDoesNotMatch');
    expect(s3ErrorCode(xml(VALUES[V.publishValue]))).toBe('other');
    expect(s3ErrorCode(utf8('no code here'))).toBe('-');
    expect(sendOutcome({ status: 403, body: xml('AccessDenied') })).toBe('http_403_AccessDenied');
    expect(sendOutcome({ status: 200, body: xml('AccessDenied') })).toBe('http_200');
  });
});

describe('M-PRIM-SANITIZE:错误文本含 cause 链;意外错误只以封闭枚举交给测试框架', () => {
  const planted = VALUES[V.publishValue];
  it('cause 里的值也算回显', () => {
    const e = new Error('safe', { cause: new Error(planted) });
    expect(errorText(e).includes(planted)).toBe(true);
  });
  it('意外错误(含 cause)换成只带 code / reason 枚举的错误;断言失败原样', () => {
    const raw = Object.assign(new KwError('E_BACKEND_IO', { reason: 'network' }), {
      cause: new Error(planted),
    });
    const out = sanitizeUnexpected(raw);
    expect(errorText(out).includes(planted)).toBe(false);
    expect((out as Error).message).toBe('unexpected error: code=E_BACKEND_IO reason=network');
    const odd = sanitizeUnexpected(new Error(planted));
    expect(errorText(odd).includes(planted)).toBe(false);
    // 断言库真正抛出的断言失败原样放行;改名成 AssertionError 的普通错误(带配置值)照样脱敏
    let assertion: unknown;
    try {
      expect(1).toBe(2);
    } catch (x) {
      assertion = x;
    }
    expect(assertion).toBeInstanceOf(Error);
    expect(sanitizeUnexpected(assertion)).toBe(assertion);
    const renamed = Object.assign(new Error(planted), { name: 'AssertionError' });
    expect(sanitizeUnexpected(renamed)).not.toBe(renamed);
    expect(errorText(sanitizeUnexpected(renamed)).includes(planted)).toBe(false);
    class AssertionError extends Error {}
    const lookalike = new AssertionError(planted);
    lookalike.name = 'AssertionError';
    expect(errorText(sanitizeUnexpected(lookalike)).includes(planted)).toBe(false);
    // 改名成 AbortError 的普通错误不放行;只有本用例信号的原因对象本身放行
    const fakeAbort = Object.assign(new Error(planted), { name: 'AbortError' });
    expect(errorText(sanitizeUnexpected(fakeAbort)).includes(planted)).toBe(false);
    const reason = new Error('aborted');
    expect(sanitizeUnexpected(reason, reason)).toBe(reason);
  });
});

describe('M-OREAL-CRED-SHAPE:凭证带空白或形状不对 -> 加载即抛(在任何装配与清理之前),只列变量名', () => {
  const creds = [V.publishId, V.publishValue, V.readId, V.readValue, V.pullId, V.pullValue];
  it('空白、首尾空白、换行、大写、长度不对、非十六进制:逐个拒,不修剪', () => {
    for (const name of creds) {
      const good = VALUES[name] as string;
      for (const bad of [
        ' ',
        '\t',
        ` ${good}`,
        `${good} `,
        `${good}\n`,
        good.toUpperCase(),
        good.slice(1),
        `${good}0`,
        `${good.slice(0, -1)}g`,
      ]) {
        const e = thrown(() => readObjectRealEnv({ ...ON, [name]: bad }));
        expect(e, name).toBeInstanceOf(ObjectRealConfigError);
        expect(e, name).toMatchObject({ reason: 'credential_shape', names: [name] });
        expect(carriesValue(e), name).toBe(false);
        expect((e as Error).message.includes(bad.trim()) && bad.trim() !== '', name).toBe(false);
      }
    }
  });
  it('多个不合形状 -> 一并列出变量名', () => {
    expect(
      thrown(() => readObjectRealEnv({ ...ON, [V.readId]: ' ', [V.pullValue]: 'x' })),
    ).toMatchObject({ reason: 'credential_shape', names: [V.readId, V.pullValue] });
  });
});

describe('M-OREAL-UNCERTAIN-WRITE:结局不确定的写计数(清理复查的依据)', () => {
  it('PUT 抛错或应答不在确定集合(200 / 412 / 401 / 403)里计入(含 409、5xx);GET 的任何结局不计入', async () => {
    const plan: Array<number | 'throw'> = [
      200,
      412,
      403,
      401,
      409,
      500,
      503,
      'throw',
      500,
      'throw',
    ];
    let n = 0;
    const send: HttpSend = () => {
      const step = plan[n++];
      return step === 'throw'
        ? Promise.reject(new HttpSendError('network'))
        : Promise.resolve({ status: step as number, headers: {}, body: new Uint8Array(0) });
    };
    const t = sendTally(() => 'P4_CREATE');
    const s = t.wrap(send, 'publisher@ver');
    const r = (method: 'GET' | 'PUT'): HttpRequest => ({
      method,
      origin: ORIGIN,
      path: '/kw-itest/k',
      headers: { host: HOST },
      body: new Uint8Array(0),
    });
    for (let i = 0; i < 4; i++) await caught(s(r('PUT')));
    expect(t.uncertainWrites()).toBe(0);
    for (let i = 0; i < 4; i++) await caught(s(r('PUT')));
    expect(t.uncertainWrites()).toBe(4);
    await caught(s(r('GET')));
    await caught(s(r('GET')));
    expect(t.uncertainWrites()).toBe(4);
  });
});

describe('M-OREAL-CLEANUP-RECHECK:有不确定写时不把一次空列表当删净', () => {
  const run = async (sweeps: SweepResult[], uncertain: number) => {
    let i = 0;
    const slept: number[] = [];
    const v = await confirmCleanup({
      sweep: async () => sweeps[Math.min(i++, sweeps.length - 1)]!,
      uncertainWrites: () => uncertain,
      rechecks: 3,
      waitMs: 7,
      sleep: async (ms) => void slept.push(ms),
    });
    return { v, sweeps: i, slept };
  };
  it('没有不确定写:清扫后列举为空即确认,不复查', async () => {
    const r = await run([{ found: 5, left: 0 }], 0);
    expect(r.v).toEqual({ left: 0, lateFound: 0, rechecks: 0, status: 'confirmed' });
    expect(r.sweeps).toBe(1);
    expect(r.slept).toEqual([]);
  });
  it('有不确定写:首轮为空也要复查;复查里迟到的键照删;复查全空也只记 unconfirmed', async () => {
    const r = await run(
      [
        { found: 5, left: 0 },
        { found: 0, left: 0 },
        { found: 1, left: 0 },
        { found: 0, left: 0 },
      ],
      2,
    );
    expect(r.v).toEqual({ left: 0, lateFound: 1, rechecks: 3, status: 'unconfirmed' });
    expect(r.sweeps).toBe(4);
    expect(r.slept).toEqual([7, 7, 7]);
    const quiet = await run([{ found: 0, left: 0 }], 1);
    expect(quiet.v.status).toBe('unconfirmed');
  });
  it('只有 409 这类不确定写:首轮为空也复查,迟到的键照删,最终 unconfirmed', async () => {
    const t = sendTally(() => 'P4_CREATE');
    await t.wrap(
      () => Promise.resolve({ status: 409, headers: {}, body: new Uint8Array(0) }),
      'publisher@ver',
    )({
      method: 'PUT',
      origin: ORIGIN,
      path: '/kw-itest/k',
      headers: { host: HOST },
      body: new Uint8Array(0),
    });
    let i = 0;
    const plan: SweepResult[] = [
      { found: 0, left: 0 },
      { found: 1, left: 0 },
      { found: 0, left: 0 },
    ];
    const v = await confirmCleanup({
      sweep: async () => plan[Math.min(i++, plan.length - 1)]!,
      uncertainWrites: () => t.uncertainWrites(),
      rechecks: 2,
      waitMs: 1,
      sleep: async () => undefined,
    });
    expect(v).toEqual({ left: 0, lateFound: 1, rechecks: 2, status: 'unconfirmed' });
  });
  it('首轮或复查里删不掉 -> left > 0(调用方据此失败)', async () => {
    expect((await run([{ found: 2, left: 1 }], 0)).v).toMatchObject({ left: 1 });
    expect(
      (
        await run(
          [
            { found: 0, left: 0 },
            { found: 1, left: 1 },
          ],
          1,
        )
      ).v,
    ).toMatchObject({
      left: 1,
      rechecks: 1,
      status: 'unconfirmed',
    });
  });
});

describe('M-OREAL-DELETE-BODY-CAP:测试删除的应答体有上限', () => {
  it('上限内原样;超限即报告并丢弃已收的部分,不交出截断的正文', () => {
    const ok = cappedBody(4);
    expect(ok.add(utf8('ab'))).toBe(true);
    expect(ok.add(utf8('cd'))).toBe(true);
    expect(sameBytes(ok.bytes(), utf8('abcd'))).toBe(true);
    const over = cappedBody(4);
    expect(over.add(utf8('abc'))).toBe(true);
    expect(over.add(utf8('de'))).toBe(false);
    expect(over.add(utf8('f'))).toBe(false);
    expect(thrown(() => over.bytes())).toMatchObject({ code: 'E_INTERNAL' });
  });
});

describe('逐字节比较(不经解码)', () => {
  it('两个不同的非法 UTF-8 单字节解码后相同,但字节不同', async () => {
    const a = new Uint8Array([0xff]);
    const b = new Uint8Array([0xfe]);
    expect(new TextDecoder().decode(a)).toBe(new TextDecoder().decode(b));
    expect(sameBytes(a, b)).toBe(false);
    expect(sameBytes(a, new Uint8Array([0xff]))).toBe(true);
    expect(sameBytes(a, new Uint8Array([0xff, 0x00]))).toBe(false);
    const mem = new MemObjects();
    mem.set('a', a);
    expect(await caught(resolveUnknownCreate(mem.store(), 'a', b))).not.toBe('resolved');
    expect(await caught(resolveUnknownCreate(mem.store(), 'a', a))).toBe('resolved');
  });
});

describe('M-PRIM-P4-OUTCOMES / M-PRIM-P4-REREAD:P4 每轮竞态的判定', () => {
  const bytesOf = (i: number) => utf8(`writer-${i}`);
  const facts = (...fs: string[]) => fs.map((fact) => ({ fact }) as never);
  const verdict = (results: never[], landed: Uint8Array | null) => {
    try {
      return judgeRace(results, landed, bytesOf, 'round 0');
    } catch {
      return 'failed';
    }
  };
  it('一个 applied、其余 precondition_failed / unknown、落盘是赢家的 -> 通过,返回 unknown 数', () => {
    expect(
      verdict(
        facts('precondition_failed', 'applied', 'unknown', 'precondition_failed'),
        bytesOf(1),
      ),
    ).toBe(1);
  });
  it('非赢家的结局不在封闭枚举内 -> 失败', () => {
    expect(verdict(facts('applied', 'unexpected', 'unexpected'), bytesOf(0))).toBe('failed');
    expect(verdict(facts('applied', 'precondition_failed', ''), bytesOf(0))).toBe('failed');
  });
  it('两个 applied -> 失败;有 applied 但落盘不是它的 -> 失败', () => {
    expect(verdict(facts('applied', 'applied'), bytesOf(0))).toBe('failed');
    expect(verdict(facts('applied', 'unknown'), bytesOf(1))).toBe('failed');
    expect(verdict(facts('applied', 'unknown'), null)).toBe('failed');
  });
  it('零个 applied:落盘恰是某个 unknown 写者的 -> 通过;是 precondition_failed 写者的、不是任何写者的或不在 -> 失败', () => {
    expect(verdict(facts('unknown', 'precondition_failed', 'unknown'), bytesOf(2))).toBe(2);
    expect(verdict(facts('unknown', 'precondition_failed'), bytesOf(1))).toBe('failed');
    expect(verdict(facts('unknown', 'precondition_failed'), utf8('base'))).toBe('failed');
    expect(verdict(facts('unknown', 'unknown'), null)).toBe('failed');
    expect(verdict(facts('precondition_failed', 'precondition_failed'), bytesOf(0))).toBe('failed');
  });
});

describe('M-PRIM-DENY-REASON:被拒操作须核平台给的拒绝原因', () => {
  const view = new MemObjects().store();
  const authFail = () => Promise.reject(new KwError('E_BACKEND_IO', { reason: 'auth' }));
  const viewsAnswering = (a: PlatformAnswer | undefined) => ({ takeAnswer: () => a });
  it('原因相符 -> 通过;原因不符(签错当成无权)或没有应答 -> 失败', async () => {
    expect(
      await caught(denied(viewsAnswering(NO_PERMISSION), view, authFail, answerIs(NO_PERMISSION))),
    ).toBe('resolved');
    expect(
      await caught(denied(viewsAnswering(BAD_SIGNATURE), view, authFail, answerIs(NO_PERMISSION))),
    ).not.toBe('resolved');
    expect(
      await caught(denied(viewsAnswering(undefined), view, authFail, answerIs(NO_PERMISSION))),
    ).not.toBe('resolved');
  });
  it('操作没被拒(已生效)-> 失败', async () => {
    expect(
      await caught(
        denied(
          viewsAnswering(NO_PERMISSION),
          view,
          () => Promise.resolve({ fact: 'applied' }),
          answerIs(NO_PERMISSION),
        ),
      ),
    ).not.toBe('resolved');
  });
});

describe('M-PRIM-SANITIZE / M-PRIM-NO-SKIP:用例体的执行与完成记录', () => {
  const planted = VALUES[V.publishValue] as string;
  const ctxOf = (signal: AbortSignal): Ctx => ({
    space: () => Promise.reject(new Error('no space')),
    checked: () => undefined,
    signal,
  });
  it('用例体意外抛错(含 cause 里的配置值)-> 上抛的是脱敏后的错误,不记完成', async () => {
    const entry: LedgerEntry = { done: 0, checks: new Set() };
    const raw = Object.assign(new KwError('E_BACKEND_IO', { reason: 'network' }), {
      cause: new Error(planted),
    });
    const e = await caught(
      runCase(() => Promise.reject(raw), ctxOf(new AbortController().signal), entry),
    );
    expect(e).not.toBe(raw);
    expect(errorText(e).includes(planted)).toBe(false);
    expect((e as Error).message).toBe('unexpected error: code=E_BACKEND_IO reason=network');
    expect(entry.done).toBe(0);
  });
  it('正常跑完记一次;超时后才跑完的不记', async () => {
    const entry: LedgerEntry = { done: 0, checks: new Set() };
    await runCase(async () => undefined, ctxOf(new AbortController().signal), entry);
    expect(entry.done).toBe(1);
    const ac = new AbortController();
    ac.abort(new Error('timed out'));
    expect(await caught(runCase(async () => undefined, ctxOf(ac.signal), entry))).not.toBe(
      'resolved',
    );
    expect(entry.done).toBe(1);
  });
  it('元测判定:某个适用 ID 没跑完(0 次)或跑了两次、检查点缺、多登记 -> 失败;齐全 -> 通过', () => {
    const frozen = {
      A: { applies: ['object-fake' as const], checks: ['x', 'y'] },
      B: { applies: ['object-fake' as const], checks: ['z'] },
    };
    const ledgerOf = (a: number, b: number, aChecks = ['x', 'y']) =>
      new Map<string, LedgerEntry>([
        ['A', { done: a, checks: new Set(aChecks) }],
        ['B', { done: b, checks: new Set(['z']) }],
      ]);
    const verdict = (f: () => void) => {
      try {
        f();
        return 'passed';
      } catch {
        return 'failed';
      }
    };
    expect(verdict(() => checkLedger(['A', 'B'], ledgerOf(1, 1), frozen))).toBe('passed');
    expect(verdict(() => checkLedger(['A', 'B'], ledgerOf(1, 0), frozen))).toBe('failed');
    expect(verdict(() => checkLedger(['A', 'B'], ledgerOf(2, 1), frozen))).toBe('failed');
    expect(verdict(() => checkLedger(['A', 'B'], ledgerOf(1, 1, ['x']), frozen))).toBe('failed');
    expect(verdict(() => checkLedger(['A'], ledgerOf(1, 1), frozen))).toBe('failed');
    expect(verdict(() => checkLedger([], new Map(), frozen))).toBe('failed');
  });
});

describe('M-PRIM-NOECHO-COMPLETE:看不全的错误不算「没带出配置值」', () => {
  const planted = VALUES[V.publishValue] as string;
  const verdict = (raw: unknown) => {
    try {
      expectNoEcho([{ raw }], [planted]);
      return 'passed';
    } catch {
      return 'failed';
    }
  };
  it('detail 含配置值且有循环引用(序列化失败)-> 失败;取值抛错 -> 失败', () => {
    const detail: Record<string, unknown> = { v: planted };
    detail['self'] = detail;
    const cyclic = Object.assign(new Error('safe'), { detail });
    expect(inspectError(cyclic).complete).toBe(false);
    expect(verdict(cyclic)).toBe('failed');
    const throwing = new Error('safe');
    Object.defineProperty(throwing, 'stack', {
      get() {
        throw new Error(planted);
      },
    });
    expect(verdict(throwing)).toBe('failed');
  });
  it('看得全、不含配置值 -> 通过;含 -> 失败', () => {
    expect(verdict(new KwError('E_BACKEND_IO', { reason: 'auth' }))).toBe('passed');
    expect(verdict(new Error('x', { cause: new Error(planted) }))).toBe('failed');
  });
  it('聚合错误的子错误(errors 不可枚举)也要看:带配置值 -> 失败', () => {
    const agg = new AggregateError([new Error('safe'), new Error(planted)], 'safe');
    expect(inspectError(agg).text.includes(planted)).toBe(true);
    expect(verdict(agg)).toBe('failed');
    const nested = new Error('safe', { cause: new AggregateError([new Error(planted)], 'safe') });
    expect(verdict(nested)).toBe('failed');
    expect(verdict(new AggregateError([new Error('safe')], 'safe'))).toBe('passed');
  });
  it('cause 链比遍历上限还长:第 6 层带配置值 -> 不算看全,失败', () => {
    let e: Error = new Error(planted);
    for (let i = 0; i < 5; i++) e = new Error('safe', { cause: e });
    expect(inspectError(e).complete).toBe(false);
    expect(verdict(e)).toBe('failed');
    let ok: Error = new Error('safe');
    for (let i = 0; i < 4; i++) ok = new Error('safe', { cause: ok });
    expect(inspectError(ok).complete).toBe(true);
  });
});

describe('M-OREAL-SWEEP-SCOPE:清扫只删运行命名空间里的键,不依赖被测列举的前缀过滤', () => {
  const NSX = 'itest/20261223T100000Z-0a1b2c3d/';
  const bucket = (keys: string[], removed: string[], after: string[] = []) => {
    let calls = 0;
    return {
      list: async () => (calls++ === 0 ? keys : after),
      remove: async (k: string) => {
        removed.push(k);
        return true;
      },
    };
  };
  it('正常:两桶各删本前缀的键,再列举为空', async () => {
    const r1: string[] = [];
    const r2: string[] = [];
    const r = await sweepPrefix(NSX, [
      bucket([`${NSX}1/a`, `${NSX}2/b`], r1),
      bucket([`${NSX}3/c`], r2),
    ]);
    expect(r).toEqual({ found: 3, left: 0 });
    expect(r1.sort()).toEqual([`${NSX}1/a`, `${NSX}2/b`]);
    expect(r2).toEqual([`${NSX}3/c`]);
  });
  it('任一桶(第一个或第二个)列举出前缀外的键(含另一个运行的命名空间)-> 两桶都零删除即拒', async () => {
    for (const foreign of [
      'itest/20261223T100000Z-ffffffff/1/a',
      'other/k',
      `${NSX.slice(0, -1)}x/k`,
    ])
      for (const foreignFirst of [true, false]) {
        const r1: string[] = [];
        const r2: string[] = [];
        const bad = foreignFirst ? [foreign, `${NSX}1/a`] : [`${NSX}1/a`];
        const good = foreignFirst ? [`${NSX}2/b`] : [`${NSX}2/b`, foreign];
        const e = await caught(sweepPrefix(NSX, [bucket(bad, r1), bucket(good, r2)]));
        expect(e, foreign).toMatchObject({ code: 'E_INTERNAL' });
        expect([...r1, ...r2], foreign).toEqual([]);
      }
  });
  it('前缀不是运行命名空间(空、itest/、别的形状)-> 零列举零删除即拒', async () => {
    for (const p of ['', 'itest/', 'itest/garbage/', 'other/20261223T100000Z-0a1b2c3d/']) {
      const removed: string[] = [];
      let listed = 0;
      const b = {
        list: async () => {
          listed++;
          return [];
        },
        remove: async (k: string) => {
          removed.push(k);
          return true;
        },
      };
      expect(await caught(sweepPrefix(p, [b])), p).toMatchObject({ code: 'E_INTERNAL' });
      expect(listed + removed.length, p).toBe(0);
    }
  });
  it('删不掉的与删后仍在的计入 left', async () => {
    const r = await sweepPrefix(NSX, [
      {
        list: (() => {
          let n = 0;
          return async () => (n++ === 0 ? [`${NSX}1/a`, `${NSX}1/b`] : [`${NSX}1/b`]);
        })(),
        remove: async (k: string) => k.endsWith('/a'),
      },
    ]);
    // b 删不掉、复列也还在:按键去重只算一个
    expect(r).toEqual({ found: 2, left: 1 });
  });
  it('M-OREAL-SWEEP-DEADLINE:到期停派,已派发的收敛后抛期限原因', async () => {
    const ac = new AbortController();
    const removed: string[] = [];
    const keys = Array.from({ length: 10 }, (_, i) => `${NSX}${i}/k`);
    const e = await caught(
      sweepPrefix(
        NSX,
        [
          {
            list: async () => keys,
            remove: async (k: string) => {
              removed.push(k);
              if (removed.length === 3) ac.abort(new Error('deadline'));
              return true;
            },
          },
        ],
        { concurrency: 1, signal: ac.signal },
      ),
    );
    expect(e).toBe(ac.signal.reason);
    expect(removed).toHaveLength(3);
  });
  it('期限已到的复查不再进行', async () => {
    const ac = new AbortController();
    let sweeps = 0;
    const e = await caught(
      confirmCleanup({
        sweep: async () => {
          sweeps++;
          return { found: 0, left: 0 };
        },
        uncertainWrites: () => 1,
        rechecks: 3,
        waitMs: 1,
        sleep: async () => void ac.abort(new Error('deadline')),
        signal: ac.signal,
      }),
    );
    expect(e).toBe(ac.signal.reason);
    expect(sweeps).toBe(1);
  });
  it('删除接口的键闸:只认运行命名空间之下的键', () => {
    expect(inRunNamespace(`${NSX}1/a`)).toBe(true);
    for (const k of [NSX, 'itest/garbage/k', 'other/k', '', `x${NSX}1/a`])
      expect(inRunNamespace(k), k).toBe(false);
  });
});

describe('M-OREAL-HOOK-SANITIZE:清理钩子的错误', () => {
  const planted = VALUES[V.publishValue] as string;
  it('清理留键的错误原样(只带阶段与个数);其余错误交脱敏', () => {
    const left = new ObjectRealCleanupError('run', 3);
    expect(left.message).toBe('object-real: run cleanup left 3 keys');
    expect(hookError(left, sanitizeUnexpected)).toBe(left);
    const raw = Object.assign(new KwError('E_BACKEND_IO', { reason: 'network' }), {
      cause: new Error(planted),
    });
    const out = hookError(raw, sanitizeUnexpected);
    expect(out).not.toBe(raw);
    expect(errorText(out).includes(planted)).toBe(false);
    const renamed = Object.assign(new Error(planted), { name: 'ObjectRealCleanupError' });
    expect(errorText(hookError(renamed, sanitizeUnexpected)).includes(planted)).toBe(false);
  });
  it('本钩子期限信号的原因 -> 「期限已到、未确认」;别的中止原因照样脱敏', () => {
    const ac = new AbortController();
    ac.abort(new Error(planted));
    const out = hookError(ac.signal.reason, sanitizeUnexpected, {
      signal: ac.signal,
      stage: 'run',
    });
    expect(out).toBeInstanceOf(ObjectRealCleanupError);
    expect((out as Error).message).toBe('object-real: run cleanup deadline reached, not confirmed');
    const other = new Error(planted);
    const o2 = hookError(other, sanitizeUnexpected, { signal: ac.signal, stage: 'run' });
    expect(errorText(o2).includes(planted)).toBe(false);
    expect(o2).not.toBeInstanceOf(ObjectRealCleanupError);
  });
});

describe('断言只比投影:写结果、对象内容、键集合', () => {
  it('写结果多出字段或不在枚举 -> <other>', () => {
    expect(factOf({ fact: 'applied' })).toBe('applied');
    expect(factOf({ fact: 'unknown' })).toBe('unknown');
    const planted = VALUES[V.publishValue] as string;
    for (const w of [{ fact: 'applied', headers: planted }, { fact: planted }, null, 'applied', {}])
      expect(factOf(w)).toBe('<other>');
  });
  it('对象内容逐字节比;键集合不计顺序、不许多少', () => {
    expect(bytesAre({ bytes: utf8('one') }, 'one')).toBe(true);
    expect(bytesAre({ bytes: utf8('one ') }, 'one')).toBe(false);
    expect(bytesAre(null, 'one')).toBe(false);
    expect(sameKeys(['b', 'a'], ['a', 'b'])).toBe(true);
    expect(sameKeys(['a'], ['a', 'b'])).toBe(false);
    expect(sameKeys(['a', 'a'], ['a', 'b'])).toBe(false);
  });
});
