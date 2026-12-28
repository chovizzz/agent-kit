/** Worker 鉴权、命名空间、部署配置与日志的纯判定(每条不变量配负例)。 */
import { describe, expect, it } from 'vitest';
import { KEYS } from '../../src/object/port.js';
import { cloudflareBinding } from '../../src/object/publish-target.js';
import { cloudflareTargetId } from '../../src/util/endpoint.js';
import { canonicalJson, utf8 } from '../../src/util/hash.js';
import {
  MAX_TOKEN_RECORDS,
  TOKEN_TTL_MAX_MS,
  TokensInvalid,
  authenticate,
  checkNamespace,
  parseBearer,
  parseTokensDoc,
  tokenDigest,
} from '../../worker/auth.js';
import type { NamespaceRecords, TokenRecord } from '../../worker/auth.js';
import worker, {
  FIXED,
  WORKER_ENV,
  objectRecords,
  readOnly,
  workerConfigOf,
} from '../../worker/index.js';
import { logLine, toolOf } from '../../worker/log.js';
import { outcome } from '../helpers/outcome.js';
import { MemObjects } from '../object/mem-store.js';
import { ownerRecord } from '../object/env.js';
import { START_MS, tokenOf, tokenRecord, tokensDoc } from './world.js';
import type { TokenSpec } from './world.js';

const T1 = tokenOf('one');
const DAY = 24 * 60 * 60 * 1000;

/** 解析结局收成数据:`ok` / `invalid`(TokensInvalid)/ `other`。 */
function parsed(bytes: Uint8Array): 'ok' | 'invalid' | 'other' {
  try {
    parseTokensDoc(bytes);
    return 'ok';
  } catch (e) {
    return e instanceof TokensInvalid ? 'invalid' : 'other';
  }
}
const doc = (o: unknown): Uint8Array => utf8(JSON.stringify(o));

describe('parseBearer:恰一个 Bearer + 64 位小写十六进制', () => {
  it('合法', () => {
    expect(parseBearer(`Bearer ${T1}`)).toBe(T1);
  });
  it.each([
    ['缺头', null],
    ['空串', ''],
    ['小写方案', `bearer ${T1}`],
    ['别的方案', `Basic ${T1}`],
    ['双空格', `Bearer  ${T1}`],
    ['尾随空白', `Bearer ${T1} `],
    ['大写十六进制', `Bearer ${T1.toUpperCase()}`],
    ['短一位', `Bearer ${T1.slice(1)}`],
    ['长一位', `Bearer ${T1}0`],
    ['两个值(同名头被合并)', `Bearer ${T1}, Bearer ${T1}`],
  ])('%s -> null', (_n, v) => {
    expect(parseBearer(v)).toBeNull();
  });
});

describe('parseTokensDoc:形状封闭,不可解析即 503', () => {
  const rec = tokenRecord({ id: 't1', bearer: T1 });
  it('合法文档;撤销时间可选', () => {
    expect(parsed(tokensDoc([rec]))).toBe('ok');
    expect(parsed(tokensDoc([{ ...rec, revoked_at: '2026-06-01T08:00:00.000Z' }]))).toBe('ok');
    expect(parsed(tokensDoc([]))).toBe('ok');
    const r = parseTokensDoc(tokensDoc([rec]))[0] as TokenRecord;
    expect([r.token_id, r.sha256, r.revoked_at]).toEqual(['t1', tokenDigest(T1), null]);
  });
  it.each([
    ['非 UTF-8', new Uint8Array([0xff, 0xfe])],
    ['非 JSON', utf8('{')],
    ['数组', doc([])],
    ['版本不对', doc({ v: 2, tokens: [] })],
    ['顶层多键', doc({ v: 1, tokens: [], extra: 1 })],
    ['tokens 不是数组', doc({ v: 1, tokens: {} })],
    ['记录多键', tokensDoc([{ ...rec, note: 'x' }])],
    ['记录缺键', tokensDoc([{ ...rec, scope: undefined }])],
    ['摘要不是 64 位十六进制', tokensDoc([{ ...rec, sha256: 'ab' }])],
    ['token_id 不合文法', tokensDoc([{ ...rec, token_id: '-x' }])],
    ['时间不是规范 ISO', tokensDoc([{ ...rec, expires_at: '2026-07-01T00:00:00Z' }])],
    ['撤销时间不是规范 ISO', tokensDoc([{ ...rec, revoked_at: 'yes' }])],
    ['项目不是字符串', tokensDoc([{ ...rec, project: 1 }])],
    ['token_id 重复', tokensDoc([rec, { ...tokenRecord({ id: 't1', bearer: tokenOf('b') }) }])],
    ['摘要重复', tokensDoc([rec, tokenRecord({ id: 't2', bearer: T1 })])],
    [
      `超过 ${MAX_TOKEN_RECORDS} 条`,
      tokensDoc(
        Array.from({ length: MAX_TOKEN_RECORDS + 1 }, (_, i) =>
          tokenRecord({ id: `t${i}`, bearer: tokenOf(`n${i}`) }),
        ),
      ),
    ],
  ])('%s -> TokensInvalid', (_n, bytes) => {
    expect(parsed(bytes)).toBe('invalid');
  });
  it(`恰 ${MAX_TOKEN_RECORDS} 条可解析`, () => {
    const list = Array.from({ length: MAX_TOKEN_RECORDS }, (_, i) =>
      tokenRecord({ id: `t${i}`, bearer: tokenOf(`n${i}`) }),
    );
    expect(parsed(tokensDoc(list))).toBe('ok');
  });
});

describe('authenticate:命中后逐项核', () => {
  const recs = (over: Partial<TokenSpec>) =>
    parseTokensDoc(tokensDoc([tokenRecord({ id: 't1', bearer: T1, ...over })]));
  const verdict = (over: Partial<TokenSpec>, nowMs = START_MS) =>
    authenticate(T1, recs(over), { project: 'demo', nowMs });

  it('合法 -> 通过,带记录 id 与类别', () => {
    expect(verdict({})).toEqual({ ok: true, recordId: 't1', corpusClass: 'fixture' });
    expect(verdict({ corpus_class: 'real' })).toEqual({
      ok: true,
      recordId: 't1',
      corpusClass: 'real',
    });
  });
  it.each([
    ['无匹配', () => authenticate(tokenOf('x'), recs({}), { project: 'demo', nowMs: START_MS })],
    ['错项目', () => verdict({ project: 'other' })],
    ['错 scope', () => verdict({ scope: 'write' })],
    ['已撤销(撤销时间在未来也算)', () => verdict({ revoked_at: START_MS + DAY })],
    ['到期那一刻', () => verdict({ expires_at: START_MS })],
    ['已过期', () => verdict({ expires_at: START_MS - 1 })],
    [
      '有效期超过 90 天',
      () =>
        verdict({ created_at: START_MS - DAY, expires_at: START_MS - DAY + TOKEN_TTL_MAX_MS + 1 }),
    ],
    ['类别不认识', () => verdict({ corpus_class: 'other' })],
  ])('%s -> deny', (_n, f) => {
    expect(f()).toEqual({ ok: false });
  });
  it('有效期恰 90 天、到期前一毫秒 -> 通过', () => {
    expect(
      verdict({ created_at: START_MS - DAY, expires_at: START_MS - DAY + TOKEN_TTL_MAX_MS }).ok,
    ).toBe(true);
    expect(verdict({ expires_at: START_MS + 1 }).ok).toBe(true);
  });
  it('多条记录:只认摘要相同的那一条', () => {
    const list = parseTokensDoc(
      tokensDoc([
        tokenRecord({ id: 'a', bearer: tokenOf('a'), revoked_at: START_MS }),
        tokenRecord({ id: 'b', bearer: T1 }),
      ]),
    );
    expect(authenticate(T1, list, { project: 'demo', nowMs: START_MS })).toMatchObject({
      recordId: 'b',
    });
    expect(authenticate(tokenOf('a'), list, { project: 'demo', nowMs: START_MS }).ok).toBe(false);
  });
});

describe('checkNamespace:撤销记录先判,两桶 owner 一致、桶名与部署一致', () => {
  const scope = {
    project: 'demo',
    corpusClass: 'fixture' as const,
    bucket: 'kw-demo',
    authBucket: 'kw-demo-auth',
  };
  const owner = (over: Record<string, unknown> = {}) =>
    utf8(canonicalJson(ownerRecord('kw-demo', over)));
  const good: NamespaceRecords = {
    versionOwner: owner(),
    authOwner: owner(),
    ready: true,
    revoked: false,
  };
  it('合法 -> owner 类别', () => {
    expect(checkNamespace(good, scope)).toEqual({ ownerClass: 'fixture' });
  });
  it.each([
    ['撤销记录(其余全对)', { revoked: true }],
    ['撤销记录先于 ready 判', { revoked: true, ready: false }],
    ['版本桶 owner 缺失', { versionOwner: null }],
    ['授权桶 owner 缺失', { authOwner: null }],
    ['两桶 owner 字节不同', { authOwner: owner({ proto: 2 }) }],
    [
      '两桶 owner 同改 bucket',
      { versionOwner: owner({ bucket: 'kw-x' }), authOwner: owner({ bucket: 'kw-x' }) },
    ],
    [
      '两桶 owner 同改 auth_bucket',
      {
        versionOwner: owner({ auth_bucket: 'kw-x-auth' }),
        authOwner: owner({ auth_bucket: 'kw-x-auth' }),
      },
    ],
    ['项目不符', { versionOwner: owner({ project: 'x' }), authOwner: owner({ project: 'x' }) }],
    [
      'owner 类别与部署不符',
      { versionOwner: owner({ corpus_class: 'real' }), authOwner: owner({ corpus_class: 'real' }) },
    ],
    ['ready 缺失', { ready: false }],
    ['owner 不可解析', { versionOwner: utf8('{'), authOwner: utf8('{') }],
  ])('%s -> refused', (_n, over) => {
    expect(checkNamespace({ ...good, ...over } as NamespaceRecords, scope)).toBe('refused');
  });
});

describe('只读口(M-WK-READONLY-PORT)', () => {
  it('交给 Worker 的对象原语上没有写方法;记录口只有两个读方法', async () => {
    const m = new MemObjects();
    m.set('owner', utf8('x'));
    const ro = readOnly(m.store());
    expect(Object.keys(ro).sort()).toEqual(['get', 'list']);
    expect(Object.isFrozen(ro)).toBe(true);
    expect(new TextDecoder().decode((await ro.get('owner'))!.bytes)).toBe('x');
    const recs = objectRecords(ro, ro);
    expect(Object.keys(recs).sort()).toEqual(['namespace', 'tokens']);
  });
  it('命名空间读的次序:撤销记录 -> 版本桶 owner -> ready -> 授权桶 owner;授权桶只读 tokens 与 owner', async () => {
    const v = new MemObjects();
    const a = new MemObjects();
    await objectRecords(v.store(), a.store()).namespace();
    await objectRecords(v.store(), a.store()).tokens();
    expect(v.calls).toEqual(['get revoked', `get ${KEYS.owner}`, `get ${KEYS.ready}`]);
    expect(a.calls).toEqual(['get owner', 'get tokens']);
  });
});

/** 带用户信息的 origin(运行时拼装)。 */
function withUser(): string {
  const u = new URL('https://store.example.invalid');
  u.username = 'u';
  return u.href.slice(0, -1);
}

describe('部署配置(fail-closed)', () => {
  const env = {
    [WORKER_ENV.project]: 'demo',
    [WORKER_ENV.corpusClass]: 'fixture',
    [WORKER_ENV.endpoint]: 'https://store.example.invalid',
    [WORKER_ENV.bucket]: 'kw-demo',
    [WORKER_ENV.readId]: 'reader',
    [WORKER_ENV.readValue]: 'v',
  };
  const code = (e: Record<string, unknown>) =>
    outcome(Promise.resolve().then(() => workerConfigOf(e)));
  it('合法 -> 授权桶 = 版本桶加 -auth', async () => {
    const c = workerConfigOf(env);
    expect(c.scope).toEqual({
      project: 'demo',
      corpusClass: 'fixture',
      bucket: 'kw-demo',
      authBucket: 'kw-demo-auth',
    });
    expect(c.targetId).toBe('cloudflare:https://store.example.invalid:443/kw-demo');
  });
  it.each([
    ['https://store.example.invalid', 'kw-demo'],
    ['https://store.example.invalid:8443', 'kw-demo'],
    ['https://objects.example.invalid', 'kw-x1-y2'],
  ])('同一 origin 加桶:Worker 与发布方的 targetId 逐字节相同(%s %s)', (origin, bucket) => {
    const w = workerConfigOf({
      ...env,
      [WORKER_ENV.endpoint]: origin,
      [WORKER_ENV.bucket]: bucket,
    });
    const p = cloudflareBinding(
      {
        endpoint: origin,
        bucket,
        accountId: 'acct-test',
        accessKeyId: 'ID1',
        secretAccessKey: 'v',
      },
      {
        send: async () => ({ status: 200, headers: {}, body: new Uint8Array(0) }),
        clock: { now: () => new Date(0) },
      },
    );
    expect(w.targetId).toBe(p.targetId);
    expect(w.targetId).toBe(cloudflareTargetId(origin, bucket));
  });
  it.each([WORKER_ENV.project, WORKER_ENV.corpusClass, WORKER_ENV.endpoint, WORKER_ENV.bucket])(
    '缺 %s -> E_CONFIG_HALF',
    async (k) => {
      expect(await code({ ...env, [k]: undefined })).toMatchObject({ code: 'E_CONFIG_HALF' });
      expect(await code({ ...env, [k]: '' })).toMatchObject({ code: 'E_CONFIG_HALF' });
    },
  );
  it.each([
    [WORKER_ENV.project, 'Demo'],
    [WORKER_ENV.corpusClass, 'mixed'],
    [WORKER_ENV.endpoint, 'http://store.example.invalid'],
    [WORKER_ENV.endpoint, 'https://store.example.invalid/'],
    [WORKER_ENV.endpoint, 'https://store.example.invalid/x'],
    [WORKER_ENV.endpoint, withUser()],
    [WORKER_ENV.bucket, 'KW'],
    [WORKER_ENV.bucket, `k${'w'.repeat(58)}`],
    [WORKER_ENV.project, 1],
  ])('%s = %s -> E_CONFIG', async (k, v) => {
    expect(await code({ ...env, [k]: v })).toMatchObject({ code: 'E_CONFIG' });
  });
  it.each([[WORKER_ENV.readId], [WORKER_ENV.readValue]])(
    '只读凭证缺一半(%s)-> E_BACKEND_CREDENTIAL',
    async (k) => {
      expect(await code({ ...env, [k]: undefined })).toMatchObject({
        code: 'E_BACKEND_CREDENTIAL',
      });
      expect(await code({ ...env, [k]: '' })).toMatchObject({ code: 'E_BACKEND_CREDENTIAL' });
    },
  );
  it('缺省导出在缺部署配置时回 503 固定应答,带不缓存头', async () => {
    const res = await worker.fetch(new Request('https://kw.example.invalid/'), {});
    expect([
      res.status,
      await res.text(),
      res.headers.get('cache-control'),
      res.headers.get('vary'),
    ]).toEqual([503, FIXED.unavailable.body, 'no-store', 'Authorization']);
  });
});

describe('日志行(M-WK-LOG-FIELDS)', () => {
  it('恰五个键;工具名收成封闭枚举;不合文法的 id 不进日志', () => {
    const l = logLine({
      nowMs: START_MS,
      tool: 'kw_page',
      status: 200,
      recordId: 't1',
      releaseId: 'r-1',
    });
    expect(l).toEqual({
      ts: new Date(START_MS).toISOString(),
      tool: 'kw_page',
      status: 200,
      token_id: 't1',
      release_id: 'r-1',
    });
    const bad = logLine({
      nowMs: START_MS,
      tool: 'kw_secret' as never,
      status: 401,
      recordId: `Bearer ${T1}`,
      releaseId: '../x',
    });
    expect([bad.tool, bad.token_id, bad.release_id]).toEqual([null, null, null]);
    expect(toolOf('kw_index')).toBe('kw_index');
    expect(toolOf({})).toBeNull();
  });
});
