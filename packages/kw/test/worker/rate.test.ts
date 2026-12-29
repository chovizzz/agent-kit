/**
 * KW6 6b3 开门订正(CONTRACT §20.24):Worker 的限速只由平台限速绑定承担。内存原语上的 Worker(真 `worker/` 代码)
 * 注入各种绑定:拒绝 -> 固定 429;抛错或结论形状不对 -> 503,不放行;两者都在读命名空间记录之前返回。key 是已验证
 * 记录的 `token_id`,不含令牌与令牌摘要;鉴权失败与方法 / 查询串拒绝不调用绑定。另有部署环境里绑定的形状校验。
 */
import { describe, expect, it } from 'vitest';
import { KwError } from '../../src/ports/errors.js';
import { sha256Hex, utf8 } from '../../src/util/hash.js';
import { FIXED, WORKER_ENV, rateLimitOf } from '../../worker/index.js';
import type { RateLimit } from '../../worker/index.js';
import { TOOLS, URL_BASE, send } from './call.js';
import { memLab } from './mem-lab.js';
import { START_MS, makeBench, tokenOf } from './world.js';
import type { Bench } from './world.js';

const T1 = tokenOf('rate-one');
const ID = 'tk-0123456789abcdef0123';

/** 记下每次调用的 key,结论由 `reply` 给出(抛 = 绑定故障)。 */
function stub(reply: () => Promise<unknown>): RateLimit & { keys: string[] } {
  const keys: string[] = [];
  return {
    keys,
    limit: async (o) => {
      keys.push(o.key);
      return (await reply()) as { success: boolean };
    },
  };
}

async function ready(): Promise<Bench> {
  const b = await makeBench(memLab);
  await b.publish(1);
  await b.setTokens([{ id: ID, bearer: T1 }]);
  return b;
}

describe('Worker 限速经平台绑定(§20.24)', () => {
  it('绑定放行 -> 照常应答;每个合法请求恰调用一次,key = token_id,不含令牌与令牌摘要', async () => {
    const b = await ready();
    const rate = stub(async () => ({ success: true }));
    const w = b.worker({ rate });
    for (const tool of TOOLS) expect((await send(w, { tool, bearer: T1 })).status).toBe(200);
    expect(rate.keys).toEqual(TOOLS.map(() => ID));
    // MUTATION-ANCHOR(测试侧): M-WK-RATE-KEY
    for (const k of rate.keys) {
      expect(k.includes(T1)).toBe(false);
      expect(k.includes(sha256Hex(utf8(T1)))).toBe(false);
    }
  });

  // MUTATION-ANCHOR(测试侧): M-WK-RATE
  it('绑定拒绝 -> 固定 429(体、no-store、Vary),只读过 tokens,零命名空间与版本读取', async () => {
    const b = await ready();
    const w = b.worker({ rate: stub(async () => ({ success: false })) });
    b.reads.length = 0;
    const s = await send(w, { tool: TOOLS[1], bearer: T1 });
    expect([s.status, s.text, s.cacheControl, s.vary]).toEqual([
      429,
      FIXED.rate.body,
      'no-store',
      'Authorization',
    ]);
    expect(b.reads).toEqual(['auth tokens']);
    expect(b.logs.at(-1)).toMatchObject({ status: 429, token_id: ID, release_id: null });
  });

  // MUTATION-ANCHOR(测试侧): M-WK-RATE-FAILCLOSED
  const syncThrow: RateLimit = {
    limit: () => {
      throw new Error('binding down');
    },
  };
  it.each([
    ['同步抛错', syncThrow],
    ['异步拒绝', stub(() => Promise.reject(new Error('binding down')))],
    ['拒绝的不是错误对象', stub(() => Promise.reject(new Error('x').message))],
  ])('绑定%s -> 503 固定应答,不放行,零命名空间与版本读取', async (_n, rate) => {
    const b = await ready();
    const w = b.worker({ rate });
    b.reads.length = 0;
    const s = await send(w, { tool: TOOLS[1], bearer: T1 });
    expect([s.status, s.text, s.cacheControl, s.vary]).toEqual([
      503,
      FIXED.unavailable.body,
      'no-store',
      'Authorization',
    ]);
    expect(b.reads).toEqual(['auth tokens']);
    // 日志只有五个字段,不带绑定的错误文本
    expect(b.logs.at(-1)).toMatchObject({
      status: 503,
      tool: null,
      token_id: ID,
      release_id: null,
    });
    expect(JSON.stringify(b.logs)).not.toContain('binding down');
  });

  // MUTATION-ANCHOR(测试侧): M-WK-RATE-OUTCOME
  it.each([
    ['undefined', undefined],
    ['null', null],
    ['布尔', true],
    ['缺 success', {}],
    ['success 是字符串', { success: 'true' }],
    ['success 是 1', { success: 1 }],
    ['success 是 null', { success: null }],
  ])('绑定结论形状不对(%s)-> 503,不放行', async (_n, out) => {
    const b = await ready();
    const w = b.worker({ rate: stub(async () => out) });
    b.reads.length = 0;
    const s = await send(w, { tool: TOOLS[1], bearer: T1 });
    expect([s.status, s.text]).toEqual([503, FIXED.unavailable.body]);
    expect(b.reads).toEqual(['auth tokens']);
  });

  it('结论的 success 只读一次:先给 false 再给真值的 getter 也按 false 判(固定 429,不放行)', async () => {
    const b = await ready();
    let reads = 0;
    const out = {
      get success(): unknown {
        reads += 1;
        return reads === 1 ? false : 'yes';
      },
    };
    const w = b.worker({ rate: stub(async () => out) });
    const s = await send(w, { tool: TOOLS[1], bearer: T1 });
    expect([s.status, s.text, reads]).toEqual([429, FIXED.rate.body, 1]);
  });

  it('鉴权失败(含已撤销、已过期)、错方法、带查询串:不调用绑定(不消耗计数)', async () => {
    const b = await ready();
    const REVOKED = tokenOf('rate-revoked');
    const EXPIRED = tokenOf('rate-expired');
    await b.setTokens([
      { id: ID, bearer: T1 },
      { id: 'tk-revoked', bearer: REVOKED, revoked_at: START_MS - 1000 },
      {
        id: 'tk-expired',
        bearer: EXPIRED,
        created_at: START_MS - 2000,
        expires_at: START_MS - 1000,
      },
    ]);
    const rate = stub(async () => ({ success: true }));
    const w = b.worker({ rate });
    expect((await send(w, { tool: TOOLS[0] })).status).toBe(401);
    expect((await send(w, { tool: TOOLS[0], bearer: tokenOf('unknown') })).status).toBe(401);
    expect((await send(w, { tool: TOOLS[0], bearer: REVOKED })).status).toBe(401);
    expect((await send(w, { tool: TOOLS[0], bearer: EXPIRED })).status).toBe(401);
    expect((await send(w, { tool: TOOLS[0], bearer: T1, method: 'GET' })).status).toBe(405);
    expect((await send(w, { tool: TOOLS[0], bearer: T1, url: `${URL_BASE}?a` })).status).toBe(400);
    expect(rate.keys).toEqual([]);
    expect((await send(w, { tool: TOOLS[0], bearer: T1 })).status).toBe(200);
    expect(rate.keys).toEqual([ID]);
  });
});

describe('部署环境里的限速绑定(rateLimitOf,fail-closed)', () => {
  const key = WORKER_ENV.rateLimit;
  /** 抛出的原始错误(不抛 -> null)。 */
  const errOf = (env: Record<string, unknown>): unknown => {
    try {
      rateLimitOf(env);
      return null;
    } catch (e) {
      return e;
    }
  };
  const shapeOf = (e: unknown) =>
    e instanceof KwError ? { code: e.code, detail: e.detail } : { thrown: String(e) };

  // MUTATION-ANCHOR(测试侧): M-WK-RATE-BINDING
  it.each([
    ['缺失', {}],
    ['为 undefined', { [key]: undefined }],
    ['为 null', { [key]: null }],
  ])('绑定%s -> E_CONFIG_HALF,只带键名', (_n, env) => {
    expect(shapeOf(errOf(env))).toEqual({ code: 'E_CONFIG_HALF', detail: { key } });
  });

  it.each([
    ['字符串', 'ratelimit'],
    ['数', 30],
    ['空对象', {}],
    ['limit 不是函数', { limit: 30 }],
    ['函数本身', async () => ({ success: true })],
  ])('绑定形状不合(%s)-> E_CONFIG,只带键名', (_n, v) => {
    expect(shapeOf(errOf({ [key]: v }))).toEqual({
      code: 'E_CONFIG',
      detail: { key, reason: 'shape' },
    });
  });

  it('合形状:交回的端口调用读到的那个 limit,this 是绑定本身,只传 key;之后不再读绑定上的 limit', async () => {
    const seen: Array<{ self: unknown; arg: unknown }> = [];
    let reads = 0;
    const binding = {
      get limit() {
        reads += 1;
        return async function (this: unknown, arg: unknown) {
          seen.push({ self: this, arg });
          return { success: true };
        };
      },
    };
    const port = rateLimitOf({ [key]: binding });
    expect(await port.limit({ key: 'k1' })).toEqual({ success: true });
    expect(await port.limit({ key: 'k2', extra: 1 } as { key: string })).toEqual({ success: true });
    expect(seen).toEqual([
      { self: binding, arg: { key: 'k1' } },
      { self: binding, arg: { key: 'k2' } },
    ]);
    expect(reads).toBe(1);
  });

  it('错误不带绑定对象的任何内容', () => {
    const e = errOf({ [key]: { limit: 'marker-zz9' } });
    expect(e).toBeInstanceOf(KwError);
    expect(JSON.stringify(shapeOf(e))).not.toContain('marker-zz9');
    expect(String((e as Error).message)).not.toContain('marker-zz9');
  });
});
