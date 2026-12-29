/**
 * 查询 Worker(§20.10 远端只读 MCP;D3 / D4 / D8 / D10)。
 *
 * 不变量:
 *  1. 只读:核心(`createWorker`)只拿 `ReleaseSource` 与令牌 / 命名空间记录的只读口;组装处(`assembleWorker`)把对象
 *     原语收窄成 `get` / `list` 再交出去。没有任何写方法可达(M-WK-READONLY-PORT)。
 *  2. 处理顺序固定:方法与查询串 -> 只读 `Authorization` 头并对 `tokens` 鉴权 -> 限速 -> 命名空间(撤销记录、两桶
 *     owner、ready、类别)-> 读请求体 -> 每请求读 head 一次、固定版本后才读内容。鉴权前不读请求体,不读 `tokens`
 *     之外的任何键;`tokens` 每请求现读。
 *  3. 一切拒绝都是固定字节的应答;全部应答(含 4xx / 5xx)带 `Cache-Control: no-store` 与 `Vary: Authorization`。
 *  4. 日志每请求恰一行,只有五个字段(`log.ts`)。
 *
 * 失败时的行为:任何未预期的异常 -> 503 固定应答(fail-closed),仍记一行日志;部署配置缺失或只给一半 ->
 * `composeWorker` 抛(不建 Worker),部署入口对该请求回 503 固定应答并记一行日志。
 * 部署入口(6b3-5,`createEntry` / 缺省导出):发送端是 `fetch-send.ts`(只发 GET、只发往配置的端点);装配好的实例
 * 按**解析后的配置值**复用(限速是实例内的),不依赖部署环境对象的身份;版本内容与 `tokens` 仍每请求现读。
 */
import { DEFAULT_LIMITS, MAX_LINE_BYTES, TokenBucket } from '../src/mcp/limits.js';
import type { Limits } from '../src/mcp/limits.js';
import { AUTH_KEYS as OBJECT_AUTH_KEYS, KEYS } from '../src/object/port.js';
import type { ObjectReader } from '../src/object/port.js';
import { createObjectReleaseSource } from '../src/object/release-source.js';
import { createS3ObjectStore } from '../src/object/s3.js';
import type { HttpSend } from '../src/object/s3.js';
import { KwError } from '../src/ports/errors.js';
import type { ReleaseSource } from '../src/ports/remote.js';
import type { ReleaseReader } from '../src/publish/types.js';
import { REMOTE_LIMITS, checkReleaseSize } from '../src/remote/resolve.js';
import type { CorpusClass } from '../src/remote/resolve.js';
import { createSourceReader } from '../src/remote/source-reader.js';
import { cloudflareTargetId } from '../src/util/endpoint.js';
import { sha256Canonical } from '../src/util/hash.js';
import { WORKER_BINDING_NAMES } from '../src/util/worker-bindings.js';
import { AUTH_HEADER, authenticate, checkNamespace, parseBearer, parseTokensDoc } from './auth.js';
import type { NamespaceRecords, WorkerScope } from './auth.js';
import { createFetchSend } from './fetch-send.js';
import type { FetchLike } from './fetch-send.js';
import { logLine } from './log.js';
import type { LogSink, LogTool } from './log.js';
import { handleRpc } from './rpc.js';

/** 授权桶里的令牌记录键,与版本桶的撤销记录键(§20.6 / §20.13 第 8 条)。 */
export const AUTH_KEYS = OBJECT_AUTH_KEYS;
export const REVOKED_KEY = KEYS.revoked;

/**
 * 令牌与命名空间记录的只读口(§20.10「代码只注入 `ReleaseSource` 与令牌记录读取口」)。每次调用都现读,不缓存。
 * 读失败抛(-> 503)。
 */
export interface WorkerRecords {
  /** 授权桶 `tokens` 的字节;不存在 -> null(= 没有任何登记的令牌)。 */
  tokens(): Promise<Uint8Array | null>;
  namespace(): Promise<NamespaceRecords>;
}

export type WorkerDeps = {
  readonly source: ReleaseSource;
  readonly records: WorkerRecords;
  readonly scope: WorkerScope;
  /** 毫秒时钟(过期判定、限速、日志时间)。 */
  readonly now: () => number;
  readonly log: LogSink;
  /** 测试可注入更小的限额(与 `src/mcp/limits.ts` 同口径:不可更大)。 */
  readonly limits?: Partial<Pick<Limits, 'rateCapacity' | 'rateRefillPerSec'>>;
};

export interface Worker {
  /** 处理一个请求。永不抛。 */
  fetch(request: Request): Promise<Response>;
}

const enc = new TextEncoder();

/** 统一出口:每个应答都经这里,带上不缓存与按凭据区分的头。 */
function respond(
  status: number,
  body: string | null,
  extra: Record<string, string> = {},
): Response {
  const headers = new Headers(extra);
  // MUTATION-ANCHOR: M-WK-NO-STORE
  headers.set('cache-control', 'no-store');
  headers.set('vary', 'Authorization');
  if (body !== null) headers.set('content-type', 'application/json');
  return new Response(body === null ? null : enc.encode(body), { status, headers });
}

/** 固定应答:状态码 + 固定字节,不含请求里的任何东西。 */
export const FIXED = Object.freeze({
  method: { status: 405, body: '{"error":"method_not_allowed"}', extra: { allow: 'POST' } },
  query: { status: 400, body: '{"error":"bad_request"}', extra: {} },
  deny: {
    status: 401,
    body: '{"error":"unauthorized"}',
    extra: { 'www-authenticate': 'Bearer' },
  },
  rate: { status: 429, body: '{"error":"rate_limited"}', extra: {} },
  refused: { status: 403, body: '{"error":"refused"}', extra: {} },
  tooLarge: { status: 413, body: '{"error":"too_large"}', extra: {} },
  unavailable: { status: 503, body: '{"error":"unavailable"}', extra: {} },
});
type Fixed = (typeof FIXED)[keyof typeof FIXED];
const fixed = (f: Fixed): Response => respond(f.status, f.body, f.extra);

/** 在字节上限内读完请求体;超限 -> null(不再往下读)。 */
async function readBody(req: Request, cap: number): Promise<Uint8Array | null> {
  const len = req.headers.get('content-length');
  if (len !== null && (!/^\d{1,10}$/.test(len) || Number(len) > cap)) return null;
  if (req.body === null) return new Uint8Array(0);
  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const r = await reader.read();
    if (r.done) break;
    total += r.value.length;
    if (total > cap) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    parts.push(r.value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/**
 * Worker 读取时独立执行 I8(§20.6):历史 ≤ 1000 条;打开的版本按已核清单的文件数与字节数过同一上限。
 * 打开的版本 id(已按历史核对)经 `onOpen` 交给日志。
 */
function limitedReader(source: ReleaseSource, onOpen: (id: string) => void): ReleaseReader {
  const guarded: ReleaseSource = {
    targetId: source.targetId,
    async readHead() {
      const view = await source.readHead();
      // MUTATION-ANCHOR: M-WK-I8-HISTORY
      if (Array.isArray(view.history) && view.history.length > REMOTE_LIMITS.history)
        throw new KwError('E_BACKEND_CAPABILITY', { reason: 'history_full' });
      return view;
    },
    get: (id, path) => source.get(id, path),
    list: (id) => source.list(id),
  };
  const inner = createSourceReader(guarded);
  return {
    async open(opts) {
      const h = await inner.open(opts);
      try {
        // MUTATION-ANCHOR: M-WK-I8-RELEASE
        checkReleaseSize(h.listFiles().map((f) => ({ bytes: { length: f.bytes } })));
      } catch (e) {
        await h.close();
        throw e;
      }
      onOpen(h.release_id);
      return h;
    },
  };
}

export function createWorker(d: WorkerDeps): Worker {
  const rate = new TokenBucket({
    capacity: Math.min(DEFAULT_LIMITS.rateCapacity, d.limits?.rateCapacity ?? Infinity),
    refillPerSec: Math.min(DEFAULT_LIMITS.rateRefillPerSec, d.limits?.rateRefillPerSec ?? Infinity),
    now: d.now,
  });

  async function handle(
    req: Request,
    seen: { tool: LogTool; recordId: string | null; releaseId: string | null },
  ): Promise<Response> {
    // 1. 方法与查询串:固定应答,不看头、不读任何键
    // MUTATION-ANCHOR: M-WK-METHOD
    if (req.method !== 'POST') return fixed(FIXED.method);
    // MUTATION-ANCHOR: M-WK-URL-TOKEN
    if (req.url.includes('?')) return fixed(FIXED.query);

    // 2–3. 只读 Authorization 头;对 tokens 现读现比。此前零读取
    // MUTATION-ANCHOR: M-WK-AUTH-FIRST
    const presented = parseBearer(req.headers.get(AUTH_HEADER));
    if (presented === null) return fixed(FIXED.deny);
    let records;
    try {
      // MUTATION-ANCHOR: M-WK-TOKENS-FRESH
      const bytes = await d.records.tokens();
      records = bytes === null ? [] : parseTokensDoc(bytes);
    } catch {
      // MUTATION-ANCHOR: M-WK-TOKENS-FAILCLOSED
      return fixed(FIXED.unavailable);
    }
    const auth = authenticate(presented, records, { project: d.scope.project, nowMs: d.now() });
    // MUTATION-ANCHOR: M-WK-UNIFORM-DENY
    if (!auth.ok) return fixed(FIXED.deny);
    seen.recordId = auth.recordId;

    // 4. 限速(实例内,注入时钟)
    // MUTATION-ANCHOR: M-WK-RATE
    if (!rate.take().ok) return fixed(FIXED.rate);

    // §20.13 第 7 条:读请求体与任何版本内容之前,核撤销记录、两桶 owner 与类别
    let ns: NamespaceRecords;
    try {
      ns = await d.records.namespace();
    } catch {
      return fixed(FIXED.unavailable);
    }
    const scoped = checkNamespace(ns, d.scope);
    // MUTATION-ANCHOR: M-RC-WK-ORDER
    if (scoped === 'refused') return fixed(FIXED.refused);
    // MUTATION-ANCHOR: M-RC-WK-CLASS
    if (auth.corpusClass !== scoped.ownerClass) {
      seen.recordId = null;
      return fixed(FIXED.deny);
    }

    // 5. 之后才读请求体、解析、校验参数、读版本
    const body = await readBody(req, MAX_LINE_BYTES);
    if (body === null) return fixed(FIXED.tooLarge);
    const reader = limitedReader(d.source, (id) => {
      seen.releaseId = id;
    });
    const out = await handleRpc(body, reader);
    seen.tool = out.tool;
    return respond(out.status, out.body);
  }

  return {
    async fetch(req) {
      const seen: { tool: LogTool; recordId: string | null; releaseId: string | null } = {
        tool: null,
        recordId: null,
        releaseId: null,
      };
      let res: Response;
      try {
        res = await handle(req, seen);
      } catch {
        seen.tool = null;
        seen.releaseId = null;
        res = fixed(FIXED.unavailable);
      }
      try {
        d.log(
          logLine({
            nowMs: d.now(),
            tool: seen.tool,
            status: res.status,
            recordId: seen.recordId,
            releaseId: seen.releaseId,
          }),
        );
      } catch {
        /* 日志出口失败不改变应答 */
      }
      return res;
    },
  };
}

/** 对象原语收窄成只读面:交给 Worker 的对象上没有任何写方法。 */
export function readOnly(s: ObjectReader): ObjectReader {
  // MUTATION-ANCHOR: M-WK-READONLY-PORT
  return Object.freeze({ get: (k: string) => s.get(k), list: (p: string) => s.list(p) });
}

/** 两个桶的只读面 -> 令牌与命名空间记录口。授权桶只读 `tokens` 与 `owner` 两个键。 */
export function objectRecords(versions: ObjectReader, auth: ObjectReader): WorkerRecords {
  return Object.freeze({
    async tokens() {
      return (await auth.get(AUTH_KEYS.tokens))?.bytes ?? null;
    },
    async namespace() {
      const revoked = (await versions.get(REVOKED_KEY)) !== null;
      const versionOwner = (await versions.get(KEYS.owner))?.bytes ?? null;
      const ready = (await versions.get(KEYS.ready)) !== null;
      const authOwner = (await auth.get(AUTH_KEYS.owner))?.bytes ?? null;
      return { revoked, versionOwner, ready, authOwner };
    },
  });
}

/** 组装:两桶只读面 -> Worker。`targetId` 只用于只读源的身份。 */
export function assembleWorker(o: {
  versions: ObjectReader;
  auth: ObjectReader;
  scope: WorkerScope;
  targetId: string;
  now: () => number;
  log: LogSink;
  limits?: WorkerDeps['limits'];
}): Worker {
  const versions = readOnly(o.versions);
  const auth = readOnly(o.auth);
  return createWorker({
    source: createObjectReleaseSource(versions, o.targetId),
    records: objectRecords(versions, auth),
    scope: o.scope,
    now: o.now,
    log: o.log,
    ...(o.limits === undefined ? {} : { limits: o.limits }),
  });
}

/**
 * 部署环境里本入口读的绑定名(值是非敏感配置与两桶只读凭证)。与 `setup cloudflare` 写的绑定同一来源
 * (`src/util/worker-bindings.ts`);部署摘要那一个绑定 Worker 不读。
 */
export const WORKER_ENV = Object.freeze({
  project: WORKER_BINDING_NAMES.project,
  corpusClass: WORKER_BINDING_NAMES.corpusClass,
  endpoint: WORKER_BINDING_NAMES.endpoint,
  bucket: WORKER_BINDING_NAMES.bucket,
  readId: WORKER_BINDING_NAMES.readId,
  readValue: WORKER_BINDING_NAMES.readValue,
});

const PROJECT_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const BUCKET_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

function envString(env: Readonly<Record<string, unknown>>, key: string): string {
  const v = env[key];
  if (v === undefined || v === '') throw new KwError('E_CONFIG_HALF', { key });
  if (typeof v !== 'string') throw new KwError('E_CONFIG', { key, reason: 'type' });
  return v;
}

/**
 * 部署环境 -> Worker 配置(fail-closed):任一键缺失或为空 -> `E_CONFIG_HALF`;取值不合形状 -> `E_CONFIG`;
 * 只读凭证缺一半或全缺 -> `E_BACKEND_CREDENTIAL`。`detail` 只带键名。授权桶名 = 版本桶名加 `-auth`(§20.6)。
 */
export function workerConfigOf(env: Readonly<Record<string, unknown>>): {
  scope: WorkerScope;
  origin: string;
  targetId: string;
  reader: { id: string; value: string };
} {
  const project = envString(env, WORKER_ENV.project);
  if (!PROJECT_RE.test(project))
    throw new KwError('E_CONFIG', { key: WORKER_ENV.project, reason: 'shape' });
  const cls = envString(env, WORKER_ENV.corpusClass);
  if (cls !== 'fixture' && cls !== 'real')
    throw new KwError('E_CONFIG', { key: WORKER_ENV.corpusClass, reason: 'shape' });
  const origin = envString(env, WORKER_ENV.endpoint);
  let u: URL | null = null;
  try {
    u = new URL(origin);
  } catch {
    u = null;
  }
  if (u === null || u.protocol !== 'https:' || u.origin !== origin)
    throw new KwError('E_CONFIG', { key: WORKER_ENV.endpoint, reason: 'shape' });
  const bucket = envString(env, WORKER_ENV.bucket);
  const authBucket = `${bucket}-auth`;
  const targetId =
    BUCKET_RE.test(bucket) && BUCKET_RE.test(authBucket)
      ? cloudflareTargetId(origin, bucket)
      : null;
  if (targetId === null) throw new KwError('E_CONFIG', { key: WORKER_ENV.bucket, reason: 'shape' });
  const id = env[WORKER_ENV.readId];
  const value = env[WORKER_ENV.readValue];
  if (typeof id !== 'string' || id === '' || typeof value !== 'string' || value === '')
    throw new KwError('E_BACKEND_CREDENTIAL', { backend: 'cloudflare' });
  const corpusClass: CorpusClass = cls;
  return {
    scope: Object.freeze({ project, corpusClass, bucket, authBucket }),
    origin,
    targetId,
    reader: { id, value },
  };
}

/** 部署环境 + 发送端 -> Worker。两个桶各一个只读的 S3 接口客户端(同一对只读凭证)。 */
export function composeWorker(
  env: Readonly<Record<string, unknown>>,
  deps: { send: HttpSend; now: () => number; log: LogSink },
): Worker {
  return workerFrom(workerConfigOf(env), deps);
}

/** 已解析的配置 -> Worker:配置只在调用方解析一次。 */
function workerFrom(
  c: ReturnType<typeof workerConfigOf>,
  deps: { send: HttpSend; now: () => number; log: LogSink },
): Worker {
  const clock = { now: () => new Date(deps.now()) };
  const { id: accessKeyId, value: secretAccessKey } = c.reader;
  const client = (bucket: string): ObjectReader =>
    createS3ObjectStore(
      { origin: c.origin, bucket, region: 'auto', accessKeyId, secretAccessKey },
      { send: deps.send, clock },
    );
  return assembleWorker({
    versions: client(c.scope.bucket),
    auth: client(c.scope.authBucket),
    scope: c.scope,
    targetId: c.targetId,
    now: deps.now,
    log: deps.log,
  });
}

/** 部署入口的依赖:平台的 `fetch`、毫秒时钟与日志出口(离线用例注入假件)。 */
export type EntryDeps = {
  readonly fetch: FetchLike;
  readonly now: () => number;
  readonly log: LogSink;
};

export interface Entry {
  /** 平台调用的入口:请求与部署环境(绑定)。永不抛。 */
  fetch(request: Request, env: unknown): Promise<Response>;
}

/**
 * 部署入口实例里最多留几份装配好的 Worker。一个部署只有一份配置,多出的位置只给换绑定前后的过渡期;超出时淘汰
 * 最久未用的一份(被淘汰的配置再来即重新装配,限速计数从头起)。
 */
export const ENTRY_CACHE_CAPACITY = 4;

/**
 * 部署入口(6b3-5)。部署环境 -> `workerConfigOf` -> 只读 S3 客户端(发送端 `fetch-send.ts`,绑定到配置的端点)->
 * Worker。限速在实例内(§20.10 第 4 步),所以装配好的 Worker 必须跨请求复用:键是解析后配置的全部字段的摘要,
 * 不是环境对象的身份(平台可以每个请求给一个新对象)。配置值相同 -> 同一实例;任一字段不同 -> 另一实例。
 * 键只在内存里当键用,不进日志与错误。装配失败不缓存,该请求回 503 固定应答并记一行日志(字段同 `logLine`,
 * 鉴权前两字段为 null)。
 */
export function createEntry(deps: EntryDeps): Entry {
  /** 按最近使用排序(Map 的插入序:最前面是最久未用)。 */
  const built = new Map<string, Worker>();
  const workerOf = (env: unknown): Worker => {
    if (typeof env !== 'object' || env === null)
      throw new KwError('E_CONFIG_HALF', { key: WORKER_ENV.project });
    // MUTATION-ANCHOR: M-WK-ENTRY-SINGLE-PARSE
    const c = workerConfigOf(env as Readonly<Record<string, unknown>>);
    // MUTATION-ANCHOR: M-WK-ENTRY-SAME-CONFIG M-WK-ENTRY-KEY-FIELDS
    const key = sha256Canonical(c);
    // M-WK-ENTRY-ONCE 的语义:同一份配置值只装配一次(此前是「同一个环境对象只装配一次」)
    // MUTATION-ANCHOR: M-WK-ENTRY-ONCE
    const w =
      built.get(key) ??
      workerFrom(c, {
        send: createFetchSend({ origin: c.origin, fetch: deps.fetch }),
        now: deps.now,
        log: deps.log,
      });
    // 先删后插:命中的键挪到最近一端
    // MUTATION-ANCHOR: M-WK-ENTRY-LRU
    built.delete(key);
    built.set(key, w);
    // MUTATION-ANCHOR: M-WK-ENTRY-CACHE-CAP
    if (built.size > ENTRY_CACHE_CAPACITY) built.delete(built.keys().next().value as string);
    return w;
  };
  return Object.freeze({
    async fetch(request: Request, env: unknown): Promise<Response> {
      let w: Worker;
      try {
        w = workerOf(env);
      } catch {
        const res = fixed(FIXED.unavailable);
        try {
          deps.log(
            logLine({
              nowMs: deps.now(),
              tool: null,
              status: res.status,
              recordId: null,
              releaseId: null,
            }),
          );
        } catch {
          /* 日志出口失败不改变应答 */
        }
        // MUTATION-ANCHOR: M-WK-ENTRY-CONFIG-FAILCLOSED
        return res;
      }
      return w.fetch(request);
    },
  });
}

/** 平台日志出口:一行 JSON(只有 `logLine` 的五个字段)。写失败吞掉。 */
const platformLog: LogSink = (line) => {
  try {
    console.log(JSON.stringify(line));
  } catch {
    /* 日志出口失败不改变应答 */
  }
};

/** 部署入口(模块 Worker 的缺省导出):平台的 `fetch`、墙钟与标准输出。 */
export default createEntry({
  fetch: (url, init) => fetch(url, init),
  now: () => Date.now(),
  log: platformLog,
});
