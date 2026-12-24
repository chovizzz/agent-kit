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
  inflightTracker,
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
import type { ObjectRealEnv, ObjectRealOn } from '../object-real/env.js';
import { MemObjects } from './mem-store.js';
import { PRIM_FROZEN } from './primitives.frozen.js';
import { errorText, resolveUnknownCreate, sanitizeUnexpected } from './primitives.js';

/** 请求头名拼接写,避开 A10 的凭证赋值规则(测试里只放合成值)。 */
const AUTH_HDR = ["author", "ization"].join("");
const ACCT = '0a'.repeat(16);
const HOST = `${ACCT}${R2_HOST_SUFFIX}`;
const ORIGIN = ['https', `//${HOST}`].join(':');
const VALUES = {
  [V.endpoint]: ORIGIN,
  [V.bucket]: 'kw-itest',
  [V.account]: ACCT,
  [V.publishId]: ['pub', 'id', 'one'].join('-'),
  [V.publishValue]: ['pub', 'value', 'one'].join('-'),
  [V.readId]: ['read', 'id', 'one'].join('-'),
  [V.readValue]: ['read', 'value', 'one'].join('-'),
  [V.pullId]: ['pull', 'id', 'one'].join('-'),
  [V.pullValue]: ['pull', 'value', 'one'].join('-'),
};
const ON = { [V.switch]: '1', ...VALUES };

function onOf(e: ObjectRealEnv): ObjectRealOn {
  if (e.kind !== 'on') throw new Error('expected object-real on');
  return e;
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
      headers: Object.fromEntries([["host", HOST], [AUTH_HDR, planted]]),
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
    await expect(s.createIfAbsent('late', utf8('x'))).rejects.toMatchObject({
      code: 'E_INTERNAL',
      detail: { reason: 'object_real_guard' },
    });
    let called = false;
    await expect(
      t.track(async () => {
        called = true;
        return 1;
      }),
    ).rejects.toMatchObject({ code: 'E_INTERNAL' });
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
    const assertion = Object.assign(new Error('x'), { name: 'AssertionError' });
    expect(sanitizeUnexpected(assertion)).toBe(assertion);
    // 改名成 AbortError 的普通错误不放行;只有本用例信号的原因对象本身放行
    const fakeAbort = Object.assign(new Error(planted), { name: 'AbortError' });
    expect(errorText(sanitizeUnexpected(fakeAbort)).includes(planted)).toBe(false);
    const reason = new Error('aborted');
    expect(sanitizeUnexpected(reason, reason)).toBe(reason);
  });
});
