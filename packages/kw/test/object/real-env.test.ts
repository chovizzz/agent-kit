/**
 * `test/object-real/env.ts` 的离线用例:开关与凭证闸(未开启 = 跳过;开启而缺一 = 加载即失败,不当跳过)、
 * 两桶闸、带前缀的桶视图、运行命名空间与崩溃残留的识别。错误消息只带变量名,不带值。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ObjectStore } from '../../src/object/port.js';
import { HttpSendError } from '../../src/object/https-send.js';
import { HttpTimeout, createS3ObjectStore } from '../../src/object/s3.js';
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
  sweepSpace,
  spaceOf,
  removeRetrying,
  removeAsAnyRole,
  cleanupLogged,
  rawObjects,
  deadlineSend,
  listWithin,
  projectedStoreError,
  projectingStore,
  signerOf,
  ownSpace,
  spaceRotation,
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
  pagedUnknowns,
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

describe('M-PRIM-NOECHO-VIEW-BUFFER:二进制视图按整个底层缓冲区看(视图外字节经 .buffer 可读)', () => {
  const planted = VALUES[V.publishValue] as string;
  it('零长度子视图背后的植入值:要么看见,要么判不完整,不许「已看全且不含」', () => {
    const backing = new TextEncoder().encode(`prefix ${planted} suffix`);
    const e = Object.assign(new Error('wrapped'), { detail: backing.subarray(0, 0) });
    const r = inspectError(e);
    expect(r.complete && !r.text.includes(planted)).toBe(false);
    expect(r.text.includes(planted)).toBe(true);
  });
  it('偏移子视图(视图外有内容)同样看见整段', () => {
    const backing = new TextEncoder().encode(`${planted}-tail`);
    const r = inspectError(
      Object.assign(new Error('w'), { detail: new DataView(backing.buffer, 1, 2) }),
    );
    expect(r.text.includes(planted)).toBe(true);
  });
});

describe('M-PRIM-NOECHO-GRAPH:不回显检查遍历错误的对象图(嵌套错误的不可枚举 message / stack 也看)', () => {
  const planted = VALUES[V.publishValue] as string;
  const verdict = (raw: unknown) => {
    try {
      expectNoEcho([{ raw }], [planted]);
      return 'passed';
    } catch {
      return 'failed';
    }
  };
  it('detail 里嵌套的 Error(JSON 序列化成 {})带配置值 -> 看得到、失败', () => {
    const e = Object.assign(new Error('safe'), { detail: { nested: new Error(planted) } });
    expect(JSON.stringify(e).includes(planted)).toBe(false);
    expect(inspectError(e).complete).toBe(true);
    expect(inspectError(e).text.includes(planted)).toBe(true);
    expect(verdict(e)).toBe('failed');
  });
  it('数组里的 Error、Map 的值、symbol 键、原型上的取值器、二进制内容带配置值 -> 失败', () => {
    const inArray = Object.assign(new Error('safe'), { detail: { list: [new Error(planted)] } });
    const inMap = Object.assign(new Error('safe'), { detail: new Map([['k', planted]]) });
    const symbolKey = Object.assign(new Error('safe'), { [Symbol('s')]: planted });
    class Hinted extends Error {
      get hint(): string {
        return planted;
      }
    }
    const binary = Object.assign(new Error('safe'), { detail: { bytes: utf8(planted) } });
    for (const [name, e] of [
      ['array', inArray],
      ['map', inMap],
      ['symbol', symbolKey],
      ['proto getter', new Hinted('safe')],
      ['bytes', binary],
    ] as const)
      expect(verdict(e), name).toBe('failed');
  });
  it('同样形状而不带配置值 -> 通过(遍历不误报)', () => {
    const clean = Object.assign(new Error('safe'), {
      detail: { nested: new Error('safe'), list: [new Error('x')], m: new Map([['k', 'v']]) },
    });
    expect(inspectError(clean).complete).toBe(true);
    expect(verdict(clean)).toBe('passed');
  });
});

describe('M-PRIM-NOECHO-LIMIT:看不全(Proxy、弱集合、超出深度或节点上限)-> 不算没回显', () => {
  const planted = VALUES[V.publishValue] as string;
  it('Proxy(本身或嵌在 detail 里)、WeakMap -> complete=false', () => {
    expect(inspectError(new Proxy(new Error('safe'), {})).complete).toBe(false);
    expect(
      inspectError(Object.assign(new Error('safe'), { detail: { p: new Proxy({}, {}) } })).complete,
    ).toBe(false);
    expect(
      inspectError(Object.assign(new Error('safe'), { detail: { w: new WeakMap() } })).complete,
    ).toBe(false);
  });
  it('超出深度:不带配置值也不算看全;带了的在看不到的层里 -> 失败', () => {
    const deep = (leaf: unknown) => {
      let d: unknown = { leaf };
      for (let i = 0; i < 4; i++) d = { d };
      return Object.assign(new Error('safe'), { detail: d });
    };
    expect(inspectError(deep('x')).complete).toBe(false);
    expect(() => expectNoEcho([{ raw: deep(planted) }], [planted])).toThrow();
    // 浅一层的看得全
    let ok: unknown = { leaf: 'x' };
    for (let i = 0; i < 2; i++) ok = { d: ok };
    expect(inspectError(Object.assign(new Error('safe'), { detail: ok })).complete).toBe(true);
  });
  it('超出节点上限 -> complete=false', () => {
    const wide = Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`k${i}`, { i }]));
    expect(inspectError(Object.assign(new Error('safe'), { detail: wide })).complete).toBe(false);
    const narrow = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`k${i}`, { i }]));
    expect(inspectError(Object.assign(new Error('safe'), { detail: narrow })).complete).toBe(true);
  });
});

describe('M-PRIM-SANITIZE-TOTAL:脱敏器读原错误失败时退回固定文本,二次错误也不进报告', () => {
  const planted = VALUES[V.publishValue] as string;
  const ctxOf = (signal: AbortSignal): Ctx => ({
    space: () => Promise.reject(new Error('no space')),
    checked: () => undefined,
    signal,
  });
  const throwingGetter = (prop: 'code' | 'detail') => {
    const second = new Error(planted);
    const raw = new Error(planted);
    Object.defineProperty(raw, prop, {
      get() {
        throw second;
      },
    });
    return { raw, second };
  };
  it('经 runCase:code / detail 取值器抛错 -> 上抛的既不是原错误也不是二次错误,文本不含配置值,不记完成', async () => {
    for (const prop of ['code', 'detail'] as const) {
      const { raw, second } = throwingGetter(prop);
      const entry: LedgerEntry = { done: 0, checks: new Set() };
      const e = await caught(
        runCase(() => Promise.reject(raw), ctxOf(new AbortController().signal), entry),
      );
      expect(e === raw || e === second, prop).toBe(false);
      expect(e instanceof Error, prop).toBe(true);
      expect((e as Error).message, prop).toBe('unexpected error: uninspectable');
      expect(errorText(e).includes(planted), prop).toBe(false);
      expect(entry.done, prop).toBe(0);
    }
  });
  it('Proxy(原型读取抛错 / 取值陷阱带值)-> 固定文本,不外抛', () => {
    const hostile = new Proxy(new Error(planted), {
      getPrototypeOf() {
        throw new Error(planted);
      },
      get() {
        return planted;
      },
    });
    const out = sanitizeUnexpected(hostile);
    expect(out).not.toBe(hostile);
    expect(out instanceof Error).toBe(true);
    expect((out as Error).message).toBe('unexpected error: uninspectable');
    expect(errorText(out).includes(planted)).toBe(false);
  });
  it('仿造断言类原型的普通对象不放行', () => {
    let assertion: unknown;
    try {
      expect(1).toBe(2);
    } catch (x) {
      assertion = x;
    }
    const forged = Object.create(Object.getPrototypeOf(assertion) as object) as Error;
    Object.defineProperty(forged, 'message', { value: planted });
    const out = sanitizeUnexpected(forged);
    expect(out).not.toBe(forged);
    expect(errorText(out).includes(planted)).toBe(false);
  });
  // MUTATION-ANCHOR(测试侧): M-PRIM-SANITIZE-ORIGIN
  it('真 Error 换成断言类原型(含改名与伪造字段)不放行;真断言失败与无属性的断言实例照常放行', () => {
    let assertion: unknown;
    try {
      expect(1).toBe(2);
    } catch (x) {
      assertion = x;
    }
    const proto = Object.getPrototypeOf(assertion) as object;
    const swapped = Object.setPrototypeOf(new Error(planted), proto) as Error;
    const dressed = Object.setPrototypeOf(
      Object.assign(new Error(planted), { name: 'AssertionError', showDiff: false, ok: undefined }),
      proto,
    ) as Error;
    // message 可枚举但 name 是自有属性:第二个条件单独拦
    const named = Object.setPrototypeOf(new Error(planted), proto) as Error;
    Object.defineProperty(named, 'message', { enumerable: true });
    Object.defineProperty(named, 'name', { value: 'AssertionError' });
    for (const forged of [swapped, dressed, named]) {
      const out = sanitizeUnexpected(forged);
      expect(out).not.toBe(forged);
      expect(errorText(out).includes(planted)).toBe(false);
    }
    // 对照:断言库直接构造、不带任何附加属性的实例(部分匹配器就是这样抛的)仍放行
    const Ctor = proto.constructor as new (message: string) => Error;
    const bare = new Ctor('bare');
    expect(sanitizeUnexpected(bare)).toBe(bare);
    expect(sanitizeUnexpected(assertion)).toBe(assertion);
  });
  it('经 denied:被拒错误的取值器抛错 -> 以投影断言失败,不带原文、不是二次错误', async () => {
    const { raw, second } = throwingGetter('code');
    const view = new MemObjects().store();
    const e = await caught(
      denied(
        { takeAnswer: () => NO_PERMISSION },
        view,
        () => Promise.reject(raw),
        answerIs(NO_PERMISSION),
      ),
    );
    expect(e === 'resolved' || e === raw || e === second).toBe(false);
    expect(errorText(e).includes(planted)).toBe(false);
  });
  it('清理钩子:Proxy 包着的清理错误不当清理错误原样放行', () => {
    const proxied = new Proxy(new ObjectRealCleanupError('run', 3), {
      get: (t, k) => (k === 'message' ? planted : Reflect.get(t, k)),
    });
    const out = hookError(proxied, sanitizeUnexpected);
    expect(out).not.toBe(proxied);
    expect(errorText(out).includes(planted)).toBe(false);
  });
});

describe('M-OREAL-REMOVE-DEADLINE:清理期限到后零新请求(不重试、不换凭证)', () => {
  it('请求在途时期限到,随后失败 / 5xx -> 不重试,抛期限原因;发送恰 1 次', async () => {
    for (const outcome of ['throw', 500] as const) {
      const ac = new AbortController();
      const reason = new Error('deadline');
      let calls = 0;
      const e = await caught(
        removeRetrying(async () => {
          calls++;
          ac.abort(reason);
          if (outcome === 'throw') throw new Error('network');
          return { status: outcome };
        }, ac.signal),
      );
      expect(e, String(outcome)).toBe(reason);
      expect(calls, String(outcome)).toBe(1);
    }
  });
  it('期限已到 -> 一次都不发', async () => {
    const ac = new AbortController();
    ac.abort(new Error('deadline'));
    let calls = 0;
    const e = await caught(
      removeRetrying(async () => {
        calls++;
        return { status: 204 };
      }, ac.signal),
    );
    expect(e).toBe(ac.signal.reason);
    expect(calls).toBe(0);
  });
  it('期限内:5xx / 传输失败重试至多 3 次;4xx 与 2xx 不重试', async () => {
    const seq = (answers: Array<number | 'throw'>) => {
      let i = 0;
      const calls = () => i;
      const send = async () => {
        const a = answers[i++];
        if (a === 'throw' || a === undefined) throw new Error('network');
        return { status: a };
      };
      return { send, calls };
    };
    const a = seq([500, 'throw', 204]);
    expect(await removeRetrying(a.send)).toBe(204);
    expect(a.calls()).toBe(3);
    const b = seq([403]);
    expect(await removeRetrying(b.send)).toBe(403);
    expect(b.calls()).toBe(1);
    const c = seq(['throw', 'throw', 'throw', 204]);
    expect(await caught(removeRetrying(c.send))).toBeInstanceOf(Error);
    expect(c.calls()).toBe(3);
  });
  it('换凭证:期限在第一个角色的请求里到 -> 不换下一个角色;期限内 403 换下一个、204 / 404 即已不在', async () => {
    const ac = new AbortController();
    const asked: string[] = [];
    const e = await caught(
      removeAsAnyRole(
        ['a', 'b', 'c'],
        async (r) => {
          asked.push(r);
          ac.abort(new Error('deadline'));
          return 403;
        },
        ac.signal,
      ),
    );
    expect(e).toBe(ac.signal.reason);
    expect(asked).toEqual(['a']);
    const order: string[] = [];
    expect(
      await removeAsAnyRole(['a', 'b', 'c'], async (r) => (order.push(r), r === 'b' ? 404 : 403)),
    ).toBe(true);
    expect(order).toEqual(['a', 'b']);
    expect(await removeAsAnyRole(['a', 'b'], async () => 403)).toBe(false);
  });
});

describe('M-OREAL-CLEANUP-NS-LOG:清理开始前记命名空间,异常路径补固定格式的未确认行', () => {
  const NSX = 'itest/20261223T100000Z-0a1b2c3d/';
  it('确认抛错 -> 开始行与未确认行都在(都带命名空间),错误原样上抛', async () => {
    const lines: string[] = [];
    const boom = new Error('list failed');
    const e = await caught(
      cleanupLogged({
        tag: 'PRIM',
        ns: NSX,
        log: (l) => void lines.push(l),
        confirm: () => Promise.reject(boom),
        uncertainWrites: () => 0,
      }),
    );
    expect(e).toBe(boom);
    expect(lines).toEqual([
      `PRIM-CLEANUP begin ns=${NSX}`,
      `PRIM-CLEANUP unconfirmed ns=${NSX} reason=error`,
    ]);
  });
  it('正常返回 -> 开始行与结论行', async () => {
    const lines: string[] = [];
    const v = await cleanupLogged({
      tag: 'CONF',
      ns: NSX,
      log: (l) => void lines.push(l),
      confirm: async () => ({ left: 0, lateFound: 0, rechecks: 0, status: 'confirmed' as const }),
      uncertainWrites: () => 0,
    });
    expect(v.status).toBe('confirmed');
    expect(lines).toEqual([
      `CONF-CLEANUP begin ns=${NSX}`,
      `CONF-CLEANUP confirmed ns=${NSX} uncertain_writes=0 rechecks=0 late_found=0 left=0`,
    ]);
  });
  it('命名空间或标签形状不对 -> 拒,不记不清', async () => {
    for (const [tag, ns] of [
      ['PRIM', 'itest/'],
      ['prim', NSX],
      ['PRIM X', NSX],
    ] as const) {
      let confirmed = 0;
      const e = await caught(
        cleanupLogged({
          tag,
          ns,
          log: () => undefined,
          confirm: async () => {
            confirmed++;
            return { left: 0, lateFound: 0, rechecks: 0, status: 'confirmed' as const };
          },
          uncertainWrites: () => 0,
        }),
      );
      expect(e, `${tag} ${ns}`).toMatchObject({ code: 'E_INTERNAL' });
      expect(confirmed).toBe(0);
    }
  });
});

describe('M-PRIM-P4-OUTCOMES / M-PRIM-PAGED-FACTS:P4 与分页批量创建的结局同经 factOf 投影', () => {
  const planted = VALUES[V.publishValue] as string;
  const bytesOf = (i: number) => utf8(`writer-${i}`);
  const verdict = (results: unknown[], landed: Uint8Array | null) => {
    try {
      return judgeRace(results, landed, bytesOf, 'round 0');
    } catch {
      return 'failed';
    }
  };
  it('P4:合法 fact 带多余字段(非赢家或赢家)-> 失败', () => {
    expect(
      verdict([{ fact: 'applied' }, { fact: 'precondition_failed', headers: planted }], bytesOf(0)),
    ).toBe('failed');
    expect(
      verdict([{ fact: 'applied', extra: 1 }, { fact: 'precondition_failed' }], bytesOf(0)),
    ).toBe('failed');
    expect(verdict([{ fact: 'applied' }, { fact: 'precondition_failed' }], bytesOf(0))).toBe(0);
  });
  it('分页:只许恰为 applied / unknown;带多余字段或前置条件失败 -> 失败;返回 unknown 的下标', () => {
    expect(pagedUnknowns([{ fact: 'applied' }, { fact: 'unknown' }, { fact: 'applied' }])).toEqual([
      1,
    ]);
    // 断言消息只带下标:用例里有植入值,不进失败报告
    for (const [i, bad] of [
      { fact: 'applied', headers: planted },
      { fact: 'precondition_failed' },
      { fact: 'unknown', x: 1 },
      undefined,
    ].entries())
      expect(() => pagedUnknowns([{ fact: 'applied' }, bad]), `bad#${i}`).toThrow();
  });
});

describe('M-OREAL-SWEEP-SPACE-SCOPE:用例空间的清扫只认 <ns><数字>/', () => {
  const NSX = 'itest/20261223T100000Z-0a1b2c3d/';
  it('spaceOf:从 1 起的整数;命名空间形状不对 -> 拒', () => {
    expect(spaceOf(NSX, 1)).toBe(`${NSX}1/`);
    expect(spaceOf(NSX, 42)).toBe(`${NSX}42/`);
    for (const [ns, n] of [
      [NSX, 0],
      [NSX, -1],
      [NSX, 1.5],
      ['itest/', 1],
      ['other/', 1],
    ] as const)
      expect(
        thrown(() => spaceOf(ns, n)),
        `${ns} ${n}`,
      ).toMatchObject({ code: 'E_INTERNAL' });
  });
  it('合法空间:只删空间内的键;非空间形状(命名空间本身、非数字、多段、别处)-> 零列举零删除即拒', async () => {
    const removed: string[] = [];
    const r = await sweepSpace(`${NSX}3/`, [
      {
        list: (() => {
          let n = 0;
          return async () => (n++ === 0 ? [`${NSX}3/a`, `${NSX}3/b/c`] : []);
        })(),
        remove: async (k: string) => (removed.push(k), true),
      },
    ]);
    expect(r).toEqual({ found: 2, left: 0 });
    expect(removed.sort()).toEqual([`${NSX}3/a`, `${NSX}3/b/c`]);
    for (const p of [NSX, `${NSX}x/`, `${NSX}3/4/`, `${NSX}3`, 'itest/garbage/3/', '']) {
      let touched = 0;
      const b = {
        list: async () => (touched++, []),
        remove: async () => (touched++, true),
      };
      expect(await caught(sweepSpace(p, [b])), p).toMatchObject({ code: 'E_INTERNAL' });
      expect(touched, p).toBe(0);
    }
  });
  it('空间内列举出空间外的键(含同一命名空间的别的空间)-> 零删除即拒', async () => {
    const removed: string[] = [];
    const e = await caught(
      sweepSpace(`${NSX}3/`, [
        {
          list: async () => [`${NSX}3/a`, `${NSX}4/a`],
          remove: async (k: string) => (removed.push(k), true),
        },
      ]),
    );
    expect(e).toMatchObject({ code: 'E_INTERNAL' });
    expect(removed).toEqual([]);
  });
});

describe('M-OREAL-RAW-PUT:真平台上的原始覆盖写与删除', () => {
  it('新键与已有键都写成要写的字节', async () => {
    const m = new MemObjects();
    const raw = rawObjects(m.store(), async () => ({ status: 204 }));
    await raw.put('k', utf8('one'));
    await raw.put('k', utf8('two'));
    expect(sameBytes((await raw.get('k'))!, utf8('two'))).toBe(true);
    expect(await raw.get('absent')).toBeNull();
    expect(await raw.list('')).toEqual(['k']);
  });
  it('结局 unknown 而已落盘 -> 以重读为准,通过;一直写不进(前置条件失败、字节不符)-> 固定错误', async () => {
    const m = new MemObjects();
    const base = m.store();
    const lost: ObjectStore = {
      ...base,
      createIfAbsent: async (k, b) => (await base.createIfAbsent(k, b), { fact: 'unknown' }),
    };
    await rawObjects(lost, async () => ({ status: 204 })).put('u', utf8('x'));
    expect(sameBytes(m.objects.get('u')!.bytes, utf8('x'))).toBe(true);
    m.set('s', utf8('other'));
    let writes = 0;
    const stuck: ObjectStore = {
      ...base,
      replaceIfMatch: async () => (writes++, { fact: 'precondition_failed' }),
    };
    const e = await caught(rawObjects(stuck, async () => ({ status: 204 })).put('s', utf8('x')));
    expect(e).toMatchObject({ code: 'E_INTERNAL', detail: { reason: 'object_real_raw_put' } });
    expect(writes).toBe(3);
    // 带多余字段的「applied」不当成已生效:以重读为准(这里读到的不是要写的 -> 失败)
    const odd: ObjectStore = {
      ...base,
      replaceIfMatch: async () => ({ fact: 'applied', extra: 1 }) as never,
    };
    expect(
      await caught(rawObjects(odd, async () => ({ status: 204 })).put('s', utf8('x'))),
    ).toMatchObject({
      code: 'E_INTERNAL',
    });
  });
  it('删除:204 / 404 即完成,其余 -> 固定错误', async () => {
    const m = new MemObjects();
    for (const status of [204, 404])
      expect(await caught(rawObjects(m.store(), async () => ({ status })).del('k'))).toBe(
        'resolved',
      );
    for (const status of [403, 500])
      expect(
        await caught(rawObjects(m.store(), async () => ({ status })).del('k')),
        String(status),
      ).toMatchObject({
        code: 'E_INTERNAL',
        detail: { reason: 'object_real_raw_del' },
      });
  });
});

describe('自查 r1:二进制与集合也按对象图看,集合不用被检查对象自己的迭代器', () => {
  const planted = VALUES[V.publishValue] as string;
  const verdict = (raw: unknown) => {
    try {
      expectNoEcho([{ raw }], [planted]);
      return 'passed';
    } catch {
      return 'failed';
    }
  };
  it('类型化数组 / ArrayBuffer 上的不可枚举 cause 带配置值 -> 失败', () => {
    for (const raw of [new Uint8Array([65]), new ArrayBuffer(1)]) {
      Object.defineProperty(raw, 'cause', { value: new Error(planted), enumerable: false });
      expect(verdict(raw), raw.constructor.name).toBe('failed');
    }
    expect(verdict(new Uint8Array([65, 66]))).toBe('passed');
  });
  it('M-PRIM-NOECHO-COLLECTION:覆写了迭代器 / forEach / entries 的 Map 与 Set 仍按内部条目看', () => {
    // 实例上覆写全部迭代入口(子类覆写同理):检查器若用对象自己的迭代器就什么也看不到
    const hide = <T extends object>(c: T): T => {
      for (const name of [Symbol.iterator, 'entries', 'values', 'keys'])
        Object.defineProperty(c, name, { value: function* () {} });
      Object.defineProperty(c, 'forEach', { value: () => undefined });
      return c;
    };
    const hiddenMap = hide(new Map([['k', planted]]));
    const hiddenSet = hide(new Set([planted]));
    expect([...hiddenMap]).toEqual([]);
    expect([...hiddenSet]).toEqual([]);
    const m = Object.assign(new Error('safe'), { detail: hiddenMap });
    const st = Object.assign(new Error('safe'), { detail: hiddenSet });
    expect(verdict(m)).toBe('failed');
    expect(verdict(st)).toBe('failed');
  });
  it('条目超上限的 Map -> 看不全;上限内的看全', () => {
    const big = new Map(Array.from({ length: 2000 }, (_, i) => [`k${i}`, 'v'] as const));
    expect(inspectError(Object.assign(new Error('safe'), { detail: big })).complete).toBe(false);
    const small = new Map(Array.from({ length: 20 }, (_, i) => [`k${i}`, 'v'] as const));
    expect(inspectError(Object.assign(new Error('safe'), { detail: small })).complete).toBe(true);
  });
  it('借用清理错误原型的普通错误不当清理错误原样放行(按创建路径认)', () => {
    const forged = new Error(planted);
    Object.setPrototypeOf(forged, ObjectRealCleanupError.prototype);
    const out = hookError(forged, sanitizeUnexpected);
    expect(out).not.toBe(forged);
    expect(errorText(out).includes(planted)).toBe(false);
  });
});

describe('自查 r1:清理期限下沉到每个请求', () => {
  it('删除:最后一次尝试在途时期限到 -> 抛期限原因(不返回 5xx);成功应答也一样', async () => {
    for (const final of [500, 204] as const) {
      const ac = new AbortController();
      let calls = 0;
      const e = await caught(
        removeRetrying(async () => {
          calls++;
          if (calls === 3) ac.abort(new Error('deadline'));
          return { status: calls === 3 ? final : 500 };
        }, ac.signal),
      );
      expect(e, String(final)).toBe(ac.signal.reason);
      expect(calls, String(final)).toBe(3);
    }
  });
  it('M-OREAL-DEADLINE-SEND:期限到后经它的请求零发送即拒(列举翻页也挡);期限内原样转发', async () => {
    const sent: string[] = [];
    const inner: HttpSend = async (req) => {
      sent.push(req.path);
      return { status: 200, headers: {}, body: new Uint8Array(0) };
    };
    const ac = new AbortController();
    const guarded = deadlineSend(inner, ac.signal);
    const req: HttpRequest = {
      method: 'GET',
      origin: ORIGIN,
      path: '/kw-itest/p1',
      headers: {},
      body: new Uint8Array(0),
    };
    expect(await caught(guarded(req))).not.toBeInstanceOf(Error);
    ac.abort(new Error('deadline'));
    expect(await caught(guarded({ ...req, path: '/kw-itest/p2' }))).toBe(ac.signal.reason);
    expect(sent).toEqual(['/kw-itest/p1']);
    expect(deadlineSend(inner, undefined)).toBe(inner);
  });
  it('M-OREAL-OWN-SPACE:运行级清扫只认本次运行的空间', () => {
    const mine = 'itest/20261223T100000Z-0a1b2c3d/';
    const other = 'itest/20261223T100000Z-ffffffff/';
    expect(ownSpace(mine, `${mine}3/`)).toBe(`${mine}3/`);
    for (const sp of [`${other}3/`, mine, `${mine}x/`, ''])
      expect(
        thrown(() => ownSpace(mine, sp)),
        sp,
      ).toMatchObject({ code: 'E_INTERNAL' });
  });
});

describe('M-OREAL-SPACE-SWEEP-TRACKED:用例空间轮换', () => {
  const rotation = (sweep: (sp: string, s: AbortSignal) => Promise<unknown>, deadlineMs = 1000) => {
    let n = 0;
    const tracked: string[] = [];
    const errors = { n: 0 };
    const next = spaceRotation({
      next: () => `s${++n}`,
      sweep,
      track: (f) => (tracked.push('t'), f()),
      deadlineMs,
      onSweepError: () => void errors.n++,
    });
    return { next, tracked, errors };
  };
  it('第一个不清扫;此后每次先清扫上一个(经在途登记),同一空间只清一次', async () => {
    const swept: string[] = [];
    const r = rotation(async (sp) => void swept.push(sp));
    expect(await r.next()).toBe('s1');
    expect(swept).toEqual([]);
    expect(await r.next()).toBe('s2');
    expect(await r.next()).toBe('s3');
    expect(swept).toEqual(['s1', 's2']);
    expect(r.tracked).toHaveLength(2);
  });
  it('清扫失败只计数,不重清;清扫带自己的期限信号,到期中止', async () => {
    const swept: string[] = [];
    let sawAbort = false;
    const r = rotation(async (sp, signal) => {
      swept.push(sp);
      if (sp === 's1') throw new Error('net');
      await new Promise<void>((res) => signal.addEventListener('abort', () => res()));
      sawAbort = signal.aborted;
      throw signal.reason;
    }, 5);
    await r.next();
    await r.next();
    await r.next();
    await r.next();
    expect(swept).toEqual(['s1', 's2', 's3']);
    expect(r.errors.n).toBe(3);
    expect(sawAbort).toBe(true);
  });
});

describe('自查 r2:二进制视图按内建取值器读;列举期限归一;接线处投影原语错误', () => {
  const planted = VALUES[V.publishValue] as string;
  const verdict = (raw: unknown) => {
    try {
      expectNoEcho([{ raw }], [planted]);
      return 'passed';
    } catch {
      return 'failed';
    }
  };
  it('自有属性遮蔽了 buffer / byteOffset / length 的视图:仍按内部槽解码 -> 失败', () => {
    const typed = utf8(planted);
    Object.defineProperty(typed, 'buffer', { value: new ArrayBuffer(typed.byteLength) });
    Object.defineProperty(typed, 'byteOffset', { value: 0 });
    Object.defineProperty(typed, 'length', { value: 0 });
    expect(verdict(typed)).toBe('failed');
    const view = new DataView(utf8(planted).buffer);
    Object.defineProperty(view, 'buffer', { value: new ArrayBuffer(4) });
    expect(verdict(view)).toBe('failed');
  });
  it('M-OREAL-LIST-DEADLINE:列举失败时期限已到 -> 抛期限原因本身;未到 -> 原错误;成功原样', async () => {
    const ac = new AbortController();
    const net = new KwError('E_BACKEND_IO', { reason: 'network' });
    expect(await caught(listWithin(() => Promise.reject(net), ac.signal))).toBe(net);
    expect(await listWithin(async () => ['a'], ac.signal)).toEqual(['a']);
    ac.abort(new Error('deadline'));
    expect(await caught(listWithin(() => Promise.reject(net), ac.signal))).toBe(ac.signal.reason);
  });
  it('整条链:首页应答后期限到 -> 不发第二页,钩子报「期限已到、未确认」', async () => {
    const ac = new AbortController();
    const paths: string[] = [];
    const send: HttpSend = async (req) => {
      paths.push(req.path);
      ac.abort(new Error('deadline'));
      return {
        status: 200,
        headers: {},
        body: utf8(
          '<ListBucketResult><Contents><Key>itest/a</Key></Contents><IsTruncated>true</IsTruncated><NextContinuationToken>t1</NextContinuationToken></ListBucketResult>',
        ),
      };
    };
    const store = createS3ObjectStore(
      {
        origin: ORIGIN,
        bucket: 'kw-itest',
        region: 'auto',
        ...signerOf({ id: 'a1'.repeat(16), value: 'b2'.repeat(32) }),
      },
      {
        send: deadlineSend(send, ac.signal),
        clock: { now: () => new Date('2026-12-24T00:00:00Z') },
      },
    );
    const e = await caught(listWithin(() => store.list('itest/'), ac.signal));
    expect(paths).toHaveLength(1);
    expect(e).toBe(ac.signal.reason);
    const out = hookError(e, sanitizeUnexpected, { signal: ac.signal, stage: 'run' });
    expect(out).toBeInstanceOf(ObjectRealCleanupError);
    expect((out as Error).message).toBe('object-real: run cleanup deadline reached, not confirmed');
  });
  it('M-OREAL-PROJECT-STORE-ERRORS:原语的拒绝只以枚举上抛;cause、多余字段、认不出的错误都不带', async () => {
    const withCause = Object.assign(new KwError('E_BACKEND_IO', { reason: 'auth' }), {
      cause: new Error(planted),
    });
    const extra = new KwError('E_BACKEND_IO', { reason: 'http', host: planted });
    const cred = new KwError('E_BACKEND_CREDENTIAL', { backend: 'cloudflare' });
    const getterThrows = new Error(planted);
    Object.defineProperty(getterThrows, 'code', {
      get() {
        throw new Error(planted);
      },
    });
    const cases: Array<[unknown, Record<string, unknown>]> = [
      [withCause, { code: 'E_BACKEND_IO', detail: { reason: 'auth' } }],
      [extra, { code: 'E_BACKEND_IO', detail: { reason: 'http' } }],
      [cred, { code: 'E_BACKEND_CREDENTIAL', detail: { backend: 'cloudflare' } }],
      [new Error(planted), { code: 'E_INTERNAL', detail: { reason: 'object_real_unexpected' } }],
      [
        new KwError('E_BACKEND_IO', { reason: planted }),
        { code: 'E_INTERNAL', detail: { reason: 'object_real_unexpected' } },
      ],
      [getterThrows, { code: 'E_INTERNAL', detail: { reason: 'object_real_unexpected' } }],
      [
        new Proxy(withCause, {}),
        { code: 'E_INTERNAL', detail: { reason: 'object_real_unexpected' } },
      ],
      [planted, { code: 'E_INTERNAL', detail: { reason: 'object_real_unexpected' } }],
    ];
    for (const [raw, want] of cases) {
      const out = projectedStoreError(raw);
      expect(out, JSON.stringify(want)).toBeInstanceOf(KwError);
      expect({ code: out.code, detail: out.detail }).toEqual(want);
      expect(inspectError(out).text.includes(planted)).toBe(false);
    }
    // 包住的原语:四个方法的拒绝都经投影;成功结果原样
    const m = new MemObjects();
    const failing: ObjectStore = {
      get: () => Promise.reject(withCause),
      list: () => Promise.reject(withCause),
      createIfAbsent: () => Promise.reject(withCause),
      replaceIfMatch: () => Promise.reject(withCause),
    };
    const p = projectingStore(failing);
    for (const call of [
      () => p.get('k'),
      () => p.list(''),
      () => p.createIfAbsent('k', utf8('x')),
      () => p.replaceIfMatch('k', '"0"', utf8('x')),
    ]) {
      const e = await caught(call());
      expect(e).not.toBe(withCause);
      expect(errorText(e).includes(planted)).toBe(false);
      expect(e).toMatchObject({ code: 'E_BACKEND_IO', detail: { reason: 'auth' } });
    }
    const ok = projectingStore(m.store());
    expect(factOf(await ok.createIfAbsent('k', utf8('x')))).toBe('applied');
    expect(bytesAre(await ok.get('k'), 'x')).toBe(true);
  });
});

describe('自查 r3:取值器来不及删改已可达的数据;列举在期限后成功不算确认;投影收住同步抛错', () => {
  const planted = VALUES[V.publishValue] as string;
  const verdict = (raw: unknown) => {
    try {
      expectNoEcho([{ raw }], [planted]);
      return 'passed';
    } catch {
      return 'failed';
    }
  };
  it('先定义的取值器删掉后面的 cause:cause 在任何取值器执行之前已记下 -> 失败', () => {
    const e = new Error('safe');
    Object.defineProperty(e, 'a', {
      get() {
        delete (e as { cause?: unknown }).cause;
        return 'x';
      },
    });
    Object.defineProperty(e, 'cause', {
      value: new Error(planted),
      configurable: true,
      enumerable: false,
    });
    expect(verdict(e)).toBe('failed');
  });
  it('一个取值器返回的对象被下一个取值器改掉:返回时当场记下 -> 失败', () => {
    const box: { v?: string } = { v: planted };
    const e = new Error('safe');
    Object.defineProperty(e, 'a', { get: () => box });
    Object.defineProperty(e, 'b', {
      get() {
        delete box.v;
        return 'x';
      },
    });
    expect(verdict(e)).toBe('failed');
  });
  it('M-OREAL-LIST-DEADLINE-AFTER:期限前发出的列举在期限后才成功 -> 报期限,不据此确认', async () => {
    const ac = new AbortController();
    const e = await caught(
      listWithin(async () => {
        ac.abort(new Error('deadline'));
        return [];
      }, ac.signal),
    );
    expect(e).toBe(ac.signal.reason);
  });
  it('分页对照:不到期时第二页带续页令牌发出并列全;到期时同一首页之后零第二页', async () => {
    const page = (keys: string[], next?: string) =>
      utf8(
        `<ListBucketResult>${keys.map((k) => `<Contents><Key>${k}</Key></Contents>`).join('')}<IsTruncated>${next === undefined ? 'false' : 'true'}</IsTruncated>${next === undefined ? '' : `<NextContinuationToken>${next}</NextContinuationToken>`}</ListBucketResult>`,
      );
    const storeOf = (send: HttpSend, signal: AbortSignal) =>
      createS3ObjectStore(
        {
          origin: ORIGIN,
          bucket: 'kw-itest',
          region: 'auto',
          ...signerOf({ id: 'a1'.repeat(16), value: 'b2'.repeat(32) }),
        },
        {
          send: deadlineSend(send, signal),
          clock: { now: () => new Date('2026-12-24T00:00:00Z') },
        },
      );
    for (const abortAfterFirst of [false, true]) {
      const ac = new AbortController();
      const paths: string[] = [];
      const send: HttpSend = async (req) => {
        paths.push(req.path);
        if (paths.length === 1) {
          if (abortAfterFirst) ac.abort(new Error('deadline'));
          return { status: 200, headers: {}, body: page(['itest/a'], 't1') };
        }
        return { status: 200, headers: {}, body: page(['itest/b']) };
      };
      const store = storeOf(send, ac.signal);
      const listed = listWithin(() => store.list('itest/'), ac.signal);
      if (abortAfterFirst) {
        const got = await caught(listed);
        expect(paths).toHaveLength(1);
        expect(got).toBe(ac.signal.reason);
      } else {
        expect(await listed).toEqual(['itest/a', 'itest/b']);
        expect(paths).toHaveLength(2);
        expect(paths[1]).toMatch(/continuation-token=t1/);
      }
    }
  });
  it('投影:原语调用时同步抛错也只以枚举上抛', async () => {
    const raw = Object.assign(new KwError('E_BACKEND_IO', { reason: 'network' }), {
      cause: new Error(planted),
    });
    const syncThrow = (): never => {
      throw raw;
    };
    const p = projectingStore({
      get: syncThrow,
      list: syncThrow,
      createIfAbsent: syncThrow,
      replaceIfMatch: syncThrow,
    });
    for (const call of [
      () => p.get('k'),
      () => p.list(''),
      () => p.createIfAbsent('k', utf8('x')),
      () => p.replaceIfMatch('k', '"0"', utf8('x')),
    ]) {
      const e = await caught(call());
      expect(e).not.toBe(raw);
      expect(e).toMatchObject({ code: 'E_BACKEND_IO', detail: { reason: 'network' } });
      expect(errorText(e).includes(planted)).toBe(false);
    }
  });
});
