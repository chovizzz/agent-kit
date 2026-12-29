/**
 * Worker 用例台(内存原语与本地模拟器共用):版本桶 + 授权桶、`setup` 应写下的记录、经真发布代码发出的版本、
 * 令牌记录、注入时钟,以及 Worker 读路径上的调用轨迹与故障钩子。被测的是 `worker/` 真代码;
 * 用例台只提供对象原语与存放端的原始写(布置与篡改)。
 */
import { KEYS } from '../../src/object/port.js';
import type { ObjectStore } from '../../src/object/port.js';
import { createObjectBackend } from '../../src/object/publish-target.js';
import type { Anchor } from '../../src/ports/release.js';
import { createRemotePublisher } from '../../src/remote/orchestrate.js';
import { canonicalJson, sha256Hex, utf8 } from '../../src/util/hash.js';
import { AUTH_KEYS, REVOKED_KEY } from '../../worker/index.js';
import type { RateLimit, Worker } from '../../worker/index.js';
import type { WorkerLogLine } from '../../worker/log.js';
import { factsJson, mkFact } from '../helpers/mcp-env.js';
import { makePubEnv } from '../helpers/pub-env.js';
import { ENDPOINT, gateCfg, ownerRecord } from '../object/env.js';

export type Side = 'versions' | 'auth';
/** Worker 读路径上每次读之前调用;抛错 = 这次读失败(传输层)。 */
export type ReadHook = (side: Side, key: string) => Promise<void> | void;

/** 一个用例台的存放端(由 lab 给出)。 */
export type Stores = {
  bucket: string;
  /** 完整原语:只给发布者(布置版本)用,Worker 拿不到。 */
  versions: ObjectStore;
  /** 存放端原始写与删除(绕过条件,布置与篡改用;生产端口没有删除)。 */
  put(side: Side, key: string, bytes: Uint8Array): Promise<void>;
  del(side: Side, key: string): Promise<void>;
  /** 按部署配置建一个 Worker;它的每次读都先经 `hook`。限速绑定缺省是新的离线替身(`rate-double.ts`)。 */
  worker(o: {
    corpusClass: 'fixture' | 'real';
    hook: ReadHook;
    now: () => number;
    log: (l: WorkerLogLine) => void;
    rate?: RateLimit;
  }): Worker;
};

export type WorkerLab = { name: string; fresh(): Promise<Stores> };

export const PROJECT = 'demo';
/**
 * Worker 的注入时钟起点:取真实时间(整秒)。Worker 用同一时钟给 S3 接口请求签名,模拟器可能按时间偏差拒签,
 * 所以用例里的时钟只做秒级前移;令牌时间都相对它给出。发布者的时钟另取固定值(审批有效期按它判)。
 */
export const START_MS = Math.floor(Date.now() / 1000) * 1000;
const PUBLISH_CLOCK_MS = Date.parse('2026-06-01T08:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

/** 页面与事实里的标记:日志与错误应答里都不得出现。 */
export const QUOTE_MARK = 'quotemarkqq';
export const QUERY_WORD = 'alphaword';
export const PAGE_MARK = 'pagemarkpp';

/** 64 位小写十六进制令牌(运行时生成)。 */
export const tokenOf = (n: string): string => sha256Hex(`wk-token-${n}`);

export type TokenSpec = {
  id: string;
  bearer: string;
  project?: string;
  scope?: string;
  corpus_class?: string;
  created_at?: number;
  expires_at?: number;
  revoked_at?: number;
};

const iso = (ms: number): string => new Date(ms).toISOString();

export function tokenRecord(t: TokenSpec): Record<string, unknown> {
  const created = t.created_at ?? START_MS - DAY;
  return {
    token_id: t.id,
    sha256: sha256Hex(utf8(t.bearer)),
    project: t.project ?? PROJECT,
    scope: t.scope ?? 'read',
    corpus_class: t.corpus_class ?? 'fixture',
    created_at: iso(created),
    expires_at: iso(t.expires_at ?? created + 30 * DAY),
    ...(t.revoked_at === undefined ? {} : { revoked_at: iso(t.revoked_at) }),
  };
}

export const tokensDoc = (list: readonly Record<string, unknown>[]): Uint8Array =>
  utf8(canonicalJson({ v: 1, tokens: list }));

export type Bench = {
  stores: Stores;
  bucket: string;
  /** Worker 读路径的轨迹:`<side> <key>`(列举为 `<side> list:<prefix>`)。 */
  reads: string[];
  logs: WorkerLogLine[];
  clock: { ms: number };
  /** 测试可设的读钩子(在记录轨迹之后调用)。 */
  hook: ReadHook | null;
  worker(o?: { corpusClass?: 'fixture' | 'real'; rate?: RateLimit }): Worker;
  /** 经真发布代码发布第 gen 代;返回版本 id。 */
  publish(gen: number): Promise<string>;
  setTokens(list: readonly TokenSpec[]): Promise<void>;
  setOwner(over: Record<string, unknown>, side?: Side | 'both'): Promise<void>;
  put(side: Side, key: string, bytes: Uint8Array): Promise<void>;
  del(side: Side, key: string): Promise<void>;
};

/** 每代的 facts.json:一条事实,值里带检索词,引文里带标记。 */
function extraFor(gen: number): Record<string, string> {
  const id = `r-g${gen}-v0`;
  return {
    'index.md': `# index ${id}\n${PAGE_MARK}\n`,
    'facts.json': factsJson(id, {
      'f-1': mkFact({
        key: 'alpha',
        value: `${QUERY_WORD} g${gen}`,
        quote: `${QUOTE_MARK} g${gen}`,
      }),
    }),
  };
}

export async function makeBench(lab: WorkerLab): Promise<Bench> {
  const stores = await lab.fresh();
  const bucket = stores.bucket;
  const owner = ownerRecord(bucket);
  await stores.put('versions', KEYS.owner, utf8(canonicalJson(owner)));
  await stores.put('auth', AUTH_KEYS.owner, utf8(canonicalJson(owner)));
  await stores.put(
    'versions',
    KEYS.alloc,
    utf8(canonicalJson({ v: 1, generation_last: 0, revisions: {} })),
  );
  await stores.put('versions', KEYS.ready, utf8(canonicalJson({ v: 1 })));

  const e = makePubEnv();
  let nonce = 0;
  let base: Anchor | null = null;
  const endpoint = `${ENDPOINT}/${bucket}`;
  const publisher = () =>
    createRemotePublisher({
      backend: createObjectBackend({
        store: stores.versions,
        targetId: `cloudflare:${endpoint}`,
        destination: { adapter: 'cloudflare', endpoint, account: 'acct-test' },
        ownerBuckets: { bucket, authBucket: `${bucket}-auth` },
        credentialsPresent: () => true,
        newNonce: () => `wk${nonce++}`,
      }),
      openBackends: ['local', 'cloudflare'],
      cfg: gateCfg(endpoint),
      clock: { now: () => new Date(PUBLISH_CLOCK_MS) },
      fs: e.mem,
      budget: e.budget,
    });

  const bench: Bench = {
    stores,
    bucket,
    reads: [],
    logs: [],
    clock: { ms: START_MS },
    hook: null,
    worker(o = {}) {
      return stores.worker({
        corpusClass: o.corpusClass ?? 'fixture',
        hook: async (side, key) => {
          bench.reads.push(`${side} ${key}`);
          if (bench.hook !== null) await bench.hook(side, key);
        },
        now: () => bench.clock.ms,
        log: (l) => bench.logs.push(l),
        ...(o.rate === undefined ? {} : { rate: o.rate }),
      });
    },
    async publish(gen) {
      const req = await e.req(gen, 0, { extra: extraFor(gen) });
      const out = await publisher().publish({ ...req, backend: 'cloudflare', base });
      if (out.kind !== 'committed') throw new Error(`publish ${out.kind}`);
      const rel = req.rendered.release;
      base = {
        release_id: rel.release_id,
        generation: rel.generation,
        revision: rel.revision,
        release_sha256: rel.release_sha256,
      };
      return rel.release_id;
    },
    async setTokens(list) {
      await stores.put('auth', AUTH_KEYS.tokens, tokensDoc(list.map(tokenRecord)));
    },
    async setOwner(over, side = 'both') {
      const bytes = utf8(canonicalJson(ownerRecord(bucket, over)));
      if (side !== 'auth') await stores.put('versions', KEYS.owner, bytes);
      if (side !== 'versions') await stores.put('auth', AUTH_KEYS.owner, bytes);
    },
    put: (side, key, bytes) => stores.put(side, key, bytes),
    del: (side, key) => stores.del(side, key),
  };
  return bench;
}

export { REVOKED_KEY };
