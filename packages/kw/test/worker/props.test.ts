/**
 * 属性:任何鉴权失败(方法、查询串、头缺失 / 畸形 / 重复、未登记 / 撤销 / 过期 / 错项目 / 错 scope / 错类别的令牌)
 * 都是固定字节的 400 / 401 / 405,除授权桶 `tokens` 外零对象读(400 / 405 连它也不读;类别不符的令牌另读命名空间
 * 记录,仍零版本内容读)、零写,请求体从未被读,
 * 日志不含任何请求内容(头、令牌、URL、体)。
 */
import fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import { utf8 } from '../../src/util/hash.js';
import { AUTH_HEADER } from '../../worker/auth.js';
import { FIXED } from '../../worker/index.js';
import { URL_BASE, countingBody } from './call.js';
import { holds } from '../helpers/prop.js';
import { memLab } from './mem-lab.js';
import { START_MS, makeBench, tokenOf } from './world.js';
import type { Bench } from './world.js';

const DAY = 24 * 60 * 60 * 1000;
/** 已登记但必然被拒的令牌(各自一种拒绝理由)。 */
const REJECTED = {
  revoked: tokenOf('p-revoked'),
  expired: tokenOf('p-expired'),
  project: tokenOf('p-project'),
  scope: tokenOf('p-scope'),
  klass: tokenOf('p-class'),
  ttl: tokenOf('p-ttl'),
};
const VALID = tokenOf('p-valid');
const NAMESPACE_READS = [
  'auth tokens',
  'versions revoked',
  'versions owner',
  'versions ready',
  'auth owner',
];

let b: Bench;
beforeAll(async () => {
  b = await makeBench(memLab);
  await b.publish(1);
  await b.setTokens([
    { id: 'ok', bearer: VALID },
    { id: 'rv', bearer: REJECTED.revoked, revoked_at: START_MS - 1 },
    { id: 'ex', bearer: REJECTED.expired, expires_at: START_MS },
    { id: 'pj', bearer: REJECTED.project, project: 'other' },
    { id: 'sc', bearer: REJECTED.scope, scope: 'admin' },
    { id: 'cl', bearer: REJECTED.klass, corpus_class: 'real' },
    { id: 'tl', bearer: REJECTED.ttl, created_at: START_MS - DAY, expires_at: START_MS + 90 * DAY },
  ]);
});

const hex64 = fc.stringMatching(/^[0-9a-f]{64}$/);
/** 授权头的值:各种畸形、未登记、已登记但被拒;合法令牌只出现在「重复头」或「错方法 / 查询串」里。 */
const authValue = fc.oneof(
  fc.string({ maxLength: 80 }),
  hex64.map((h) => `Bearer ${h}`),
  fc.constantFrom(...Object.values(REJECTED)).map((t) => `Bearer ${t}`),
  hex64.map((h) => `bearer ${h}`),
  fc.constantFrom(`Bearer ${VALID}, Bearer ${VALID}`, `Bearer ${VALID},`, `Bearer  ${VALID}`),
);
const scenario = fc.record({
  method: fc.constantFrom('POST', 'POST', 'POST', 'GET', 'PUT', 'DELETE', 'PATCH'),
  query: fc.option(fc.stringMatching(/^[a-z0-9=&]{0,20}$/), { nil: undefined }),
  auth: fc.option(authValue, { nil: undefined }),
  /** 合法令牌只在错方法或带查询串时出现(否则那就是一次合法请求)。 */
  validWithBadShape: fc.boolean(),
  body: fc.oneof(
    fc.string({ maxLength: 200 }),
    fc.constant('{"jsonrpc":"2.0","id":1,"method":"tools/list"}'),
  ),
});

describe('属性:鉴权失败零读写、零泄漏', () => {
  it('任意失败请求:固定字节、只读 tokens、体未读、日志无请求内容', async () => {
    await holds(
      fc.asyncProperty(scenario, async (sc) => {
        const w = b.worker();
        b.reads.length = 0;
        b.logs.length = 0;
        const headers = new Headers();
        let auth = sc.auth;
        const badShape = sc.method !== 'POST' || sc.query !== undefined;
        if (sc.validWithBadShape && badShape) auth = `Bearer ${VALID}`;
        if (auth !== undefined) {
          try {
            headers.set(AUTH_HEADER, auth);
          } catch {
            return; // 头值非法(含换行等):客户端根本发不出这样的请求
          }
        }
        const hasBody = sc.method !== 'GET';
        const c = countingBody([utf8(sc.body)]);
        const url = sc.query === undefined ? URL_BASE : `${URL_BASE}?${sc.query}`;
        const req = new Request(url, {
          method: sc.method,
          headers,
          ...(hasBody ? { body: c.stream, duplex: 'half' } : {}),
        } as RequestInit);
        const res = await w.fetch(req);
        const text = await res.text();
        const fixed =
          sc.method !== 'POST' ? FIXED.method : sc.query !== undefined ? FIXED.query : FIXED.deny;
        expect([res.status, text]).toEqual([fixed.status, fixed.body]);
        // 只有形状合法的 Bearer 头才会去读 tokens(头值经 Headers 规范化后判)
        const shaped = /^Bearer [0-9a-f]{64}$/.test(headers.get(AUTH_HEADER) ?? '');
        // 类别不符的令牌过了基础鉴权:它多读命名空间记录(两桶 owner、ready、撤销记录),仍零版本内容读
        const klass = headers.get(AUTH_HEADER) === `Bearer ${REJECTED.klass}`;
        expect(b.reads).toEqual(
          fixed !== FIXED.deny || !shaped ? [] : klass ? NAMESPACE_READS : ['auth tokens'],
        );
        expect([c.pulls(), req.bodyUsed]).toEqual([0, false]);
        expect(b.logs).toEqual([
          {
            ts: new Date(START_MS).toISOString(),
            tool: null,
            status: fixed.status,
            token_id: null,
            release_id: null,
          },
        ]);
      }),
      { numRuns: 300, seed: 20261222 },
    );
  });
});
