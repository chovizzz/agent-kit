/**
 * KW6 6b3-5:Worker 的**部署入口**(`createEntry`,即缺省导出的装配)在 HTTP 层假 R2 上跑整套 WK01–WK13。
 * 链路与生产相同:部署环境(绑定)-> `workerConfigOf` -> 真 `object/s3.ts` 只读客户端与签名 -> `worker/fetch-send.ts`
 * -> 注入的 `fetch`。假 R2 逐个重算签名;读轨迹与故障钩子在 `fetch` 这一层(传输层)。
 * 另有入口自己的用例:部署配置不合 -> 503 固定应答、记一行日志、零请求、不缓存失败;装配好的实例按解析后的配置值
 * 复用(限速共用一份计数),不按环境对象身份;任一字段不同即另一实例;超过容量按最久未用淘汰。
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createS3ObjectStore } from '../../src/object/s3.js';
import { RATE_CAPACITY } from '../../src/mcp/limits.js';
import { WORKER_BINDING_NAMES } from '../../src/util/worker-bindings.js';
import type { FetchLike } from '../../worker/fetch-send.js';
import { ENTRY_CACHE_CAPACITY, FIXED, WORKER_ENV, createEntry } from '../../worker/index.js';
import type { Entry, Worker } from '../../worker/index.js';
import type { WorkerLogLine } from '../../worker/log.js';
import { holds } from '../helpers/prop.js';
import { R2_HOST, S3HttpFake, SYN } from '../object/s3-http-fake.js';
import { signerOf } from '../object-real/env.js';
import { TOOLS, request, send, settle } from './call.js';
import { describeWorkerSuite } from './suite.js';
import { PROJECT, START_MS, makeBench, tokenOf } from './world.js';
import type { ReadHook, Side, Stores, WorkerLab } from './world.js';

const PLAIN = ['http', ''].join(':');
const ORIGIN = `${['https', ''].join(':')}//${R2_HOST}`;
const BUCKET = SYN.bucket;
/** Worker 的只读凭证(合成值;假 R2 只认这一对)。 */
const READ = Object.freeze({ id: 'b2'.repeat(16), value: 'd4'.repeat(32) });

/** 部署环境(绑定)。 */
function envOf(corpusClass: 'fixture' | 'real'): Record<string, string> {
  return {
    [WORKER_ENV.project]: PROJECT,
    [WORKER_ENV.corpusClass]: corpusClass,
    [WORKER_ENV.endpoint]: ORIGIN,
    [WORKER_ENV.bucket]: BUCKET,
    [WORKER_ENV.readId]: READ.id,
    [WORKER_ENV.readValue]: READ.value,
    // setup 另写的部署摘要:Worker 不读,存在也不影响
    [WORKER_BINDING_NAMES.deploy]: 'ab'.repeat(32),
  };
}

/** 假 R2 上的 `fetch`:先记轨迹并调钩子(抛 = 传输失败),再交给假 R2(补上平台按 URL 设的 host 头)。 */
function fetchVia(fake: S3HttpFake, hook: ReadHook, calls: string[]): FetchLike {
  const sides: Record<string, Side> = { [BUCKET]: 'versions', [`${BUCKET}-auth`]: 'auth' };
  return async (url, init) => {
    const u = new URL(url);
    const path = url.slice(u.origin.length);
    calls.push(`${init.method} ${path}`);
    const [p = '', qs = ''] = path.split('?');
    const rest = p.slice(1);
    const slash = rest.indexOf('/');
    const side = sides[slash < 0 ? rest : rest.slice(0, slash)];
    if (side === undefined) throw new Error('unexpected bucket');
    const key =
      slash < 0
        ? `list:${new URLSearchParams(qs).get('prefix') ?? ''}`
        : decodeURIComponent(rest.slice(slash + 1));
    await hook(side, init.method === 'GET' ? key : `WRITE ${key}`);
    const res = await fake.send({
      method: init.method,
      origin: u.origin,
      path,
      headers: { ...init.headers, host: u.host },
      body: new Uint8Array(0),
    });
    const headers = new Headers();
    for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers.set(k, v);
    return new Response(res.body.length === 0 ? null : res.body, { status: res.status, headers });
  };
}

/** 每个现场的假 R2(按存放端对象查;入口自己的用例经它另起入口)。 */
const FAKES = new WeakMap<object, S3HttpFake>();
const fakeOf = (stores: object): S3HttpFake => {
  const f = FAKES.get(stores);
  if (f === undefined) throw new Error('no fake for this bench');
  return f;
};

const entryLab: WorkerLab = {
  name: 'entry',
  async fresh() {
    const fake = new S3HttpFake(READ.id, READ.value);
    const clock = { now: () => new Date() };
    const stores: Stores = {
      bucket: BUCKET,
      versions: createS3ObjectStore(
        { origin: ORIGIN, bucket: BUCKET, region: 'auto', ...signerOf(READ) },
        { send: fake.send, clock },
      ),
      put: async (side, key, bytes) =>
        fake.put(side === 'versions' ? BUCKET : `${BUCKET}-auth`, key, bytes),
      del: async (side, key) => {
        fake.buckets.get(side === 'versions' ? BUCKET : `${BUCKET}-auth`)?.delete(key);
      },
      worker(o): Worker {
        const entry = createEntry({ fetch: fetchVia(fake, o.hook, []), now: o.now, log: o.log });
        const env = envOf(o.corpusClass);
        return { fetch: (r) => entry.fetch(r, env) };
      },
    };
    FAKES.set(stores, fake);
    return stores;
  },
};

describeWorkerSuite(entryLab);

describe('Worker 部署入口(createEntry,6b3-5)', () => {
  const T1 = tokenOf('one');

  // MUTATION-ANCHOR(测试侧): M-WK-ENTRY-CONFIG-FAILCLOSED
  it.each([
    ['环境不是对象', null],
    ['缺项目', { ...envOf('fixture'), [WORKER_ENV.project]: undefined }],
    ['端点是明文 http', { ...envOf('fixture'), [WORKER_ENV.endpoint]: `${PLAIN}//${R2_HOST}` }],
    ['只读凭证缺一半', { ...envOf('fixture'), [WORKER_ENV.readValue]: '' }],
    ['类别不认识', { ...envOf('fixture'), [WORKER_ENV.corpusClass]: 'mixed' }],
  ])('部署配置不合(%s):503 固定应答,一行日志,零请求', async (_n, env) => {
    const calls: string[] = [];
    const logs: WorkerLogLine[] = [];
    const fake = new S3HttpFake(READ.id, READ.value);
    const entry = createEntry({
      fetch: fetchVia(fake, () => undefined, calls),
      now: () => START_MS,
      log: (l) => logs.push(l),
    });
    const res = await entry.fetch(request({ tool: TOOLS[0], bearer: T1 }), env);
    // 状态先断言:缺配置分支放行时应答体不是 JSON,解析会抛非断言异常
    expect(res.status).toBe(503);
    const s = await settle(res);
    expect([s.status, s.text, s.cacheControl, s.vary]).toEqual([
      503,
      FIXED.unavailable.body,
      'no-store',
      'Authorization',
    ]);
    expect(calls).toEqual([]);
    expect(logs).toEqual([
      {
        ts: new Date(START_MS).toISOString(),
        tool: null,
        status: 503,
        token_id: null,
        release_id: null,
      },
    ]);
  });

  it('装配失败不缓存:同一环境对象修好后的下一个请求照常装配', async () => {
    const b = await makeBench(entryLab);
    await b.publish(1);
    await b.setTokens([{ id: 't1', bearer: T1 }]);
    const calls: string[] = [];
    const entry = createEntry({
      fetch: fetchVia(fakeOf(b.stores), () => undefined, calls),
      now: () => START_MS,
      log: () => undefined,
    });
    const env: Record<string, string | undefined> = {
      ...envOf('fixture'),
      [WORKER_ENV.readId]: undefined,
    };
    const w: Worker = { fetch: (r) => entry.fetch(r, env) };
    const raw = await w.fetch(request({ tool: TOOLS[0], bearer: T1 }));
    expect(raw.status).toBe(503);
    const first = await settle(raw);
    expect([first.status, first.text]).toEqual([503, FIXED.unavailable.body]);
    expect(calls).toEqual([]);
    env[WORKER_ENV.readId] = READ.id;
    const second = await send(w, { tool: TOOLS[0], bearer: T1 });
    expect(second.status).toBe(200);
    expect(second.tool?.isError).toBe(false);
    // 装配后只发 GET,且都发往两个配置的桶
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => /^GET \/kw-demo(-auth)?[/?]/.test(c))).toBe(true);
  });

  // MUTATION-ANCHOR(测试侧): M-WK-ENTRY-SINGLE-PARSE
  it('装配只解析一次部署环境:每个绑定恰读一次,发送端与客户端用同一份配置', async () => {
    const source = envOf('fixture');
    const reads = new Map<string, number>();
    const env = new Proxy(source, {
      get: (t, k: string) => {
        reads.set(k, (reads.get(k) ?? 0) + 1);
        return t[k];
      },
    });
    const entry = createEntry({
      fetch: fetchVia(new S3HttpFake(READ.id, READ.value), () => undefined, []),
      now: () => START_MS,
      log: () => undefined,
    });
    await entry.fetch(request({ tool: TOOLS[0], bearer: T1 }), env);
    expect(Object.fromEntries(reads)).toEqual(
      Object.fromEntries(Object.values(WORKER_ENV).map((k) => [k, 1])),
    );
  });

  const PING = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });

  /** 发布一版、登记一个令牌的现场,时钟冻结(限速桶不回填)。 */
  async function frozenEntry(): Promise<{ entry: Entry; fake: S3HttpFake }> {
    const b = await makeBench(entryLab);
    await b.publish(1);
    await b.setTokens([{ id: 't1', bearer: T1 }]);
    const fake = fakeOf(b.stores);
    const entry = createEntry({
      fetch: fetchVia(fake, () => undefined, []),
      now: () => START_MS,
      log: () => undefined,
    });
    return { entry, fake };
  }

  const ping = (entry: Entry, env: unknown) =>
    send({ fetch: (r) => entry.fetch(r, env) }, { bearer: T1, body: PING });

  /** 把这份配置的限速桶用光:前 `RATE_CAPACITY` 个放行,下一个是固定 429。 */
  async function exhaust(entry: Entry, env: () => unknown): Promise<void> {
    for (let n = 0; n < RATE_CAPACITY; n++) expect((await ping(entry, env())).status).toBe(200);
    const over = await ping(entry, env());
    expect([over.status, over.text]).toEqual([429, FIXED.rate.body]);
  }

  // MUTATION-ANCHOR(测试侧): M-WK-ENTRY-SAME-CONFIG M-WK-ENTRY-ONCE
  it('每个请求都给新的环境对象(配置值相同),并发超额:放行恰为容量,其余固定 429', async () => {
    const { entry } = await frozenEntry();
    const out = await Promise.all(
      Array.from({ length: RATE_CAPACITY + 50 }, () => ping(entry, envOf('fixture'))),
    );
    expect(out.filter((s) => s.status === 200).length).toBe(RATE_CAPACITY);
    const limited = out.filter((s) => s.status === 429);
    expect(limited.length).toBe(50);
    expect(limited.every((s) => s.text === FIXED.rate.body)).toBe(true);
  });

  it('属性:任意请求序列,配置值相同的两个环境对象交替,限速共用一份计数', async () => {
    const { fake } = await frozenEntry();
    await holds(
      fc.asyncProperty(
        fc.array(fc.constantFrom(0, 1), { minLength: 1, maxLength: 70 }),
        async (seq) => {
          const envs = [envOf('fixture'), envOf('fixture')];
          const entry = createEntry({
            fetch: fetchVia(fake, () => undefined, []),
            now: () => START_MS,
            log: () => undefined,
          });
          let used = 0;
          for (const i of seq) {
            const s = await ping(entry, envs[i]);
            used += 1;
            expect(s.status).toBe(used <= RATE_CAPACITY ? 200 : 429);
          }
        },
      ),
      { numRuns: 15 },
    );
  });

  it('属性:任意请求序列,配置值不同的两个环境对象交替,限速各自累计,互不影响', async () => {
    const { fake } = await frozenEntry();
    // 第二份只改类别:同一批存放对象上鉴权与限速照走,命名空间一步固定 403
    const passed = [200, 403];
    await holds(
      fc.asyncProperty(
        fc.array(fc.constantFrom(0, 1), { minLength: 1, maxLength: 70 }),
        async (seq) => {
          const envs = [envOf('fixture'), envOf('real')];
          const entry = createEntry({
            fetch: fetchVia(fake, () => undefined, []),
            now: () => START_MS,
            log: () => undefined,
          });
          const used = [0, 0];
          for (const i of seq) {
            const s = await ping(entry, envs[i]);
            used[i] = (used[i] as number) + 1;
            expect(s.status).toBe((used[i] as number) <= RATE_CAPACITY ? passed[i] : 429);
          }
        },
      ),
      { numRuns: 15 },
    );
  });

  /** 每个绑定换一个合形状的别值,以及新装配出来的实例对同一请求的应答。 */
  const CHANGED: ReadonlyArray<[string, string, number]> = [
    [WORKER_ENV.project, 'kw-other', 401],
    [WORKER_ENV.corpusClass, 'real', 403],
    [WORKER_ENV.endpoint, `${['https', ''].join(':')}//other.example.invalid`, 503],
    [WORKER_ENV.bucket, 'kw-other', 503],
    [WORKER_ENV.readId, 'c5'.repeat(16), 503],
    [WORKER_ENV.readValue, 'e6'.repeat(32), 503],
  ];

  it('换值表覆盖了 Worker 读的每一个绑定', () => {
    expect(CHANGED.map(([k]) => k).sort()).toEqual(Object.values(WORKER_ENV).sort());
  });

  // MUTATION-ANCHOR(测试侧): M-WK-ENTRY-KEY-FIELDS
  it.each(CHANGED)(
    '只换绑定 %s:另起实例,旧实例的装配与计数不被复用',
    async (key, value, status) => {
      const { entry } = await frozenEntry();
      await exhaust(entry, () => envOf('fixture'));
      // 复用了旧实例就还是 429;新实例用新值装配
      expect((await ping(entry, { ...envOf('fixture'), [key]: value })).status).toBe(status);
      expect((await ping(entry, envOf('fixture'))).status).toBe(429);
    },
  );

  // MUTATION-ANCHOR(测试侧): M-WK-ENTRY-CACHE-CAP M-WK-ENTRY-LRU
  it('实例数有上限:按最久未用淘汰,被淘汰的配置重新装配', async () => {
    expect(ENTRY_CACHE_CAPACITY).toBe(4);
    const { entry } = await frozenEntry();
    const a = () => envOf('fixture');
    let made = 0;
    /** 另一份没用过的配置(别的端点,假端不认 -> 503,但实例照样装配并占一个位置)。 */
    const other = async () => {
      made += 1;
      const origin = `${['https', ''].join(':')}//other-${made}.example.invalid`;
      const s = await ping(entry, { ...envOf('fixture'), [WORKER_ENV.endpoint]: origin });
      expect(s.status).toBe(503);
    };
    await exhaust(entry, a);
    for (let i = 1; i < ENTRY_CACHE_CAPACITY; i++) await other();
    // 恰好装满:A 还在(这次使用也把它挪到最近一端)
    expect((await ping(entry, a())).status).toBe(429);
    // 再来一份:淘汰的是最久未用的那份,不是最早装配的 A
    await other();
    expect((await ping(entry, a())).status).toBe(429);
    // 连续来满一整批别的配置,A 被淘汰,再来是新实例(计数从头起)
    for (let i = 0; i < ENTRY_CACHE_CAPACITY; i++) await other();
    expect((await ping(entry, a())).status).toBe(200);
  });
});
