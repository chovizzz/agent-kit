/**
 * cloudflare 平台管理接口的窄端口(CONTRACT §20.11 `setup cloudflare`;KW6 6b3-4;限速绑定随 §20.24)。只有 `setup` 用到的七件事:
 * 桶在不在、建桶、桶是否公开、读 Worker 设置、上传 Worker、读与打开 Worker 的 workers.dev 路由。本文件不引网络模块,请求经注入的发送端发出。
 *
 * 不变量(失败时的行为):
 *  - 只发往固定的平台 API 主机;路径只由已核形状的账号(32 位十六进制)、桶名、Worker 名拼出,构造即核,形状不合
 *    -> `E_INTERNAL{cf_api_name}`,零请求(M-SETUP-CF-API-HOST)。
 *  - 方法只有 GET / PUT / POST(发送端方法集同样只认这三个;没有删除)。
 *  - 错误只带封闭枚举:`E_BACKEND_IO{auth | throttled | timeout | network | http | api_shape}`;不转述平台应答原文、
 *    账号、主机与令牌(M-SETUP-CF-API-NOECHO)。404 不是错误,按「不存在」交回。
 *  - 应答体按信封 `{success, result}` 严格解析;字段类型不对 -> `api_shape`(不猜)。
 *  - 桶公开性:托管公开域名已启用,或绑了任一自定义域名,都算公开(M-SETUP-CF-PUBLIC)。
 */
import { CF_API_HOST } from '../object/cf-credentials.js';
import type { AdminHttpSend } from '../object/https-send.js';
import { HttpTimeout } from '../object/s3.js';
import type { HttpResponse } from '../object/s3.js';
import { KwError } from '../ports/errors.js';
import { sha256Hex, utf8 } from '../util/hash.js';

const SCHEME = 'https';
const API_ORIGIN = `${SCHEME}://${CF_API_HOST}`;
const SIGNATURE_HEADER = ['author', 'ization'].join('');
const ACCOUNT = /^[0-9a-f]{32}$/;
/** 管理令牌值在端口边界的下限:非空、无空白与控制字符(更细的形状由配置步核)。 */
const HEADER_SAFE = /^[\x21-\x7e]+$/;
/** 建桶时平台表示「同名桶已存在」的错误码。 */
const BUCKET_EXISTS_CODES: ReadonlySet<number> = new Set([10004, 10073]);
/** 桶名(R2:3 到 63 位小写字母数字与连字符,首尾不是连字符)。 */
export const BUCKET_NAME = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
/** Worker 名(小写字母数字与连字符,首尾不是连字符)。 */
export const WORKER_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** 平台限速绑定的取值(§20.24 第 7 条)。 */
export type RateBindingValue = {
  readonly namespaceId: string;
  readonly limit: number;
  readonly period: number;
};

/**
 * 上传元数据里的绑定。限速绑定的类型名与字段按官方命令行工具 wrangler 4.177.0 的上传表单核过(§20.24 第 7 条):
 * `{type:'ratelimit', name, namespace_id, simple:{limit, period}}`。
 */
export type WorkerBinding =
  | { readonly type: 'plain_text'; readonly name: string; readonly text: string }
  | { readonly type: 'secret_text'; readonly name: string; readonly text: string }
  | {
      readonly type: 'ratelimit';
      readonly name: string;
      readonly namespace_id: string;
      readonly simple: { readonly limit: number; readonly period: number };
    };

/** 一次 Worker 上传:模块(ES 模块,`main` 是入口)、兼容日期与开关、绑定。 */
export type WorkerUpload = {
  readonly main: string;
  readonly modules: ReadonlyArray<{ readonly name: string; readonly bytes: Uint8Array }>;
  readonly compatibilityDate: string;
  readonly compatibilityFlags: readonly string[];
  readonly bindings: readonly WorkerBinding[];
};

/** Worker 设置里本块读的部分。`logpush` / `observability` 平台没给 -> null。 */
export type WorkerSettings = {
  /** 纯文本绑定:名 -> 值。 */
  readonly plain: ReadonlyMap<string, string>;
  /** 其余绑定:名 -> 类型(机密绑定的值平台不回)。 */
  readonly others: ReadonlyMap<string, string>;
  /** 限速绑定:名 -> 取值(同名也在 `others` 里,类型 `ratelimit`)。 */
  readonly rates: ReadonlyMap<string, RateBindingValue>;
  readonly logpush: boolean | null;
  readonly observability: boolean | null;
};

export interface CfAdminApi {
  bucketExists(name: string): Promise<boolean>;
  /** 建桶;已存在(本账号)也算完成。 */
  createBucket(name: string): Promise<void>;
  bucketPublic(name: string): Promise<boolean>;
  /** Worker 不存在 -> null。 */
  workerSettings(name: string): Promise<WorkerSettings | null>;
  uploadWorker(name: string, upload: WorkerUpload): Promise<void>;
  /** 本 Worker 的 workers.dev 路由是否已开;Worker 不存在 -> false。 */
  workerRoute(name: string): Promise<boolean>;
  /** 打开本 Worker 的 workers.dev 路由(预览地址一并要求关着)。 */
  enableWorkerRoute(name: string): Promise<void>;
}

const io = (reason: string): KwError => new KwError('E_BACKEND_IO', { reason });
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** 信封 `{success:true, result}` -> result;形状不合 -> `api_shape`。 */
function resultOf(res: HttpResponse): unknown {
  let j: unknown;
  try {
    j = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(res.body));
  } catch {
    throw io('api_shape');
  }
  if (!isObj(j) || j['success'] !== true || !Object.hasOwn(j, 'result')) throw io('api_shape');
  return j['result'];
}

function parseSettings(result: unknown): WorkerSettings {
  if (!isObj(result)) throw io('api_shape');
  const plain = new Map<string, string>();
  const others = new Map<string, string>();
  const rates = new Map<string, RateBindingValue>();
  // 缺失或 null 不当作「没有绑定」(不猜)
  // MUTATION-ANCHOR: M-SETUP-CF-SETTINGS-BINDINGS
  const list = result['bindings'];
  if (!Array.isArray(list)) throw io('api_shape');
  for (const b of list as unknown[]) {
    if (!isObj(b) || typeof b['name'] !== 'string' || typeof b['type'] !== 'string')
      throw io('api_shape');
    const name = b['name'];
    if (plain.has(name) || others.has(name)) throw io('api_shape');
    if (b['type'] === 'plain_text') {
      if (typeof b['text'] !== 'string') throw io('api_shape');
      plain.set(name, b['text']);
    } else {
      others.set(name, b['type']);
      if (b['type'] === 'ratelimit') rates.set(name, rateOf(b));
    }
  }
  const lp = result['logpush'];
  if (lp !== undefined && lp !== null && typeof lp !== 'boolean') throw io('api_shape');
  const ob = result['observability'];
  let observability: boolean | null = null;
  if (ob !== undefined && ob !== null) {
    if (!isObj(ob) || typeof ob['enabled'] !== 'boolean') throw io('api_shape');
    observability = ob['enabled'];
    // 顶层开关之外还有分项开关:给了就须合形状,任一开着即视为开着
    for (const k of ['logs', 'traces'] as const) {
      const sub = ob[k];
      if (sub === undefined || sub === null) continue;
      // MUTATION-ANCHOR: M-SETUP-CF-OBS-SUB-SHAPE
      if (!isObj(sub) || typeof sub['enabled'] !== 'boolean') throw io('api_shape');
      // MUTATION-ANCHOR: M-SETUP-CF-OBS-SUB-ON
      if (sub['enabled']) observability = true;
    }
  }
  return { plain, others, rates, logpush: typeof lp === 'boolean' ? lp : null, observability };
}

/** 设置读回里的一条限速绑定:`namespace_id` 是串、`simple.limit` / `simple.period` 是数,否则 `api_shape`(不猜)。 */
function rateOf(b: Record<string, unknown>): RateBindingValue {
  const ns = b['namespace_id'];
  const simple = b['simple'];
  // MUTATION-ANCHOR: M-SETUP-CF-SETTINGS-RATE
  if (typeof ns !== 'string' || !isObj(simple)) throw io('api_shape');
  const { limit, period } = simple;
  if (typeof limit !== 'number' || typeof period !== 'number') throw io('api_shape');
  return { namespaceId: ns, limit, period };
}

/** 409 的应答体:`{success:false, errors:[{code}]}` 且只含「已存在」码才算;读不懂 -> `api_shape`,夹着别的码 -> `http`。 */
function assertBucketExistsReply(res: HttpResponse): void {
  let j: unknown;
  try {
    j = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(res.body));
  } catch {
    throw io('api_shape');
  }
  if (!isObj(j) || j['success'] !== false) throw io('api_shape');
  const errors = j['errors'];
  if (!Array.isArray(errors)) throw io('api_shape');
  const codes = (errors as unknown[]).map((x) => {
    // MUTATION-ANCHOR: M-SETUP-CF-409-SHAPE
    if (!isObj(x) || typeof x['code'] !== 'number') throw io('api_shape');
    return x['code'];
  });
  // MUTATION-ANCHOR: M-SETUP-CF-409-ONLY
  if (codes.length === 0 || !codes.every((c) => BUCKET_EXISTS_CODES.has(c))) throw io('http');
}

/** multipart/form-data 的分隔符:由内容推出,且核过不在任何一段里出现。 */
function multipart(parts: ReadonlyArray<{ head: string; body: Uint8Array }>): {
  type: string;
  body: Uint8Array;
} {
  const boundary = `kw-${sha256Hex(utf8(parts.map((p) => p.head + sha256Hex(p.body)).join('\n'))).slice(0, 32)}`;
  const dec = new TextDecoder('utf-8', { fatal: false });
  for (const p of parts)
    if (p.head.includes(boundary) || dec.decode(p.body).includes(boundary))
      throw new KwError('E_INTERNAL', { reason: 'cf_api_boundary' });
  const chunks: Uint8Array[] = [];
  for (const p of parts) {
    chunks.push(utf8(`--${boundary}\r\n${p.head}\r\n\r\n`), p.body, utf8('\r\n'));
  }
  chunks.push(utf8(`--${boundary}--\r\n`));
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const body = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    body.set(c, at);
    at += c.length;
  }
  return { type: `multipart/form-data; boundary=${boundary}`, body };
}

/**
 * 模块名:相对产物根的路径(6b3-5 起 Worker 是多模块上传,平台按模块名解析相对导入)。目录段不含点,末段以 `.js`
 * 结尾;没有空段与 `.` / `..` 段。
 */
// MUTATION-ANCHOR: M-SETUP-CF-MODULE-NAME
const MODULE_NAME = /^(?:[a-z0-9][a-z0-9_-]*\/){0,8}[a-z0-9][a-z0-9_.-]{0,127}\.js$/;
const BINDING_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const FLAG = /^[a-z0-9_]{1,64}$/;
/** 限速命名空间号:1 到 18 位、首位非 0 的十进制串(§20.24 第 7 条)。 */
const RATE_NAMESPACE = /^[1-9][0-9]{0,17}$/;

/** 上传前核限速绑定。端口自己核运行时类型,不靠调用方的静态类型:正则会把数字转成串后放过。 */
function rateBindingOk(b: WorkerBinding): boolean {
  if (b.type !== 'ratelimit') return true;
  // MUTATION-ANCHOR: M-SETUP-CF-UPLOAD-RATE-TYPES
  if (typeof b.namespace_id !== 'string' || !isObj(b.simple)) return false;
  return (
    RATE_NAMESPACE.test(b.namespace_id) &&
    Number.isSafeInteger(b.simple.limit) &&
    b.simple.limit > 0 &&
    (b.simple.period === 10 || b.simple.period === 60)
  );
}

function assertUpload(u: WorkerUpload): void {
  const names = u.modules.map((m) => m.name);
  const ok =
    names.length > 0 &&
    names.every((n) => MODULE_NAME.test(n)) &&
    new Set(names).size === names.length &&
    names.includes(u.main) &&
    DATE.test(u.compatibilityDate) &&
    u.compatibilityFlags.every((f) => FLAG.test(f)) &&
    u.bindings.every((b) => BINDING_NAME.test(b.name)) &&
    // MUTATION-ANCHOR: M-SETUP-CF-UPLOAD-RATE
    u.bindings.every(rateBindingOk) &&
    new Set(u.bindings.map((b) => b.name)).size === u.bindings.length;
  if (!ok) throw new KwError('E_INTERNAL', { reason: 'cf_api_upload' });
}

/**
 * 构造管理接口端口。`adminValue` 是平台 API 令牌(只进请求头);`account` 须为 32 位十六进制。
 */
export function createCfAdminApi(o: {
  account: string;
  adminValue: string;
  send: AdminHttpSend;
}): CfAdminApi {
  // MUTATION-ANCHOR: M-SETUP-CF-API-HOST
  if (!ACCOUNT.test(o.account)) throw new KwError('E_INTERNAL', { reason: 'cf_api_name' });
  const base = `/client/v4/accounts/${o.account}`;
  const value = o.adminValue;
  // MUTATION-ANCHOR: M-SETUP-CF-API-VALUE
  if (!HEADER_SAFE.test(value)) throw new KwError('E_INTERNAL', { reason: 'cf_api_value' });
  const bucketPath = (name: string): string => {
    if (!BUCKET_NAME.test(name)) throw new KwError('E_INTERNAL', { reason: 'cf_api_name' });
    return `${base}/r2/buckets/${name}`;
  };
  const workerPath = (name: string): string => {
    if (!WORKER_NAME.test(name)) throw new KwError('E_INTERNAL', { reason: 'cf_api_name' });
    return `${base}/workers/scripts/${name}`;
  };

  /** 发一次;404 -> null;其余非 2xx 按枚举抛。 */
  async function call(
    method: 'GET' | 'PUT' | 'POST',
    path: string,
    body: Uint8Array = new Uint8Array(0),
    contentType?: string,
    tolerate: readonly number[] = [],
  ): Promise<HttpResponse | null> {
    let res: HttpResponse;
    try {
      res = await o.send({
        method,
        origin: API_ORIGIN,
        path,
        headers: {
          host: CF_API_HOST,
          [SIGNATURE_HEADER]: `Bearer ${value}`,
          ...(contentType === undefined ? {} : { 'content-type': contentType }),
          ...(method === 'GET' ? {} : { 'content-length': String(body.length) }),
        },
        body,
      });
    } catch (e) {
      // 发送端的错误换成固定枚举:底层错误文本可能带主机名
      // MUTATION-ANCHOR: M-SETUP-CF-API-NOECHO
      if (e instanceof KwError) throw new KwError('E_INTERNAL', { reason: 'cf_api_request' });
      throw io(e instanceof HttpTimeout ? 'timeout' : 'network');
    }
    if (res.status === 200 || tolerate.includes(res.status)) return res;
    if (res.status === 404) return null;
    if (res.status === 401 || res.status === 403) throw io('auth');
    if (res.status === 429) throw io('throttled');
    throw io('http');
  }

  return {
    async bucketExists(name) {
      const r = await call('GET', bucketPath(name));
      if (r === null) return false;
      resultOf(r);
      return true;
    },

    async createBucket(name) {
      const path = bucketPath(name).slice(0, -(name.length + 1));
      const r = await call('POST', path, utf8(JSON.stringify({ name })), 'application/json', [409]);
      if (r === null) throw io('http');
      // 409 且应答是「已存在」= 本账号已有同名桶(R2 桶名按账号唯一):随后的 check 仍会核
      // MUTATION-ANCHOR: M-SETUP-CF-CREATE-409
      if (r.status === 409) return assertBucketExistsReply(r);
      resultOf(r);
    },

    async bucketPublic(name) {
      const p = bucketPath(name);
      const managed = await call('GET', `${p}/domains/managed`);
      if (managed === null) throw io('api_shape');
      const m = resultOf(managed);
      if (!isObj(m) || typeof m['enabled'] !== 'boolean') throw io('api_shape');
      const custom = await call('GET', `${p}/domains/custom`);
      if (custom === null) throw io('api_shape');
      const c = resultOf(custom);
      if (!isObj(c) || !Array.isArray(c['domains'])) throw io('api_shape');
      // MUTATION-ANCHOR: M-SETUP-CF-PUBLIC
      return m['enabled'] || c['domains'].length > 0;
    },

    async workerSettings(name) {
      const r = await call('GET', `${workerPath(name)}/settings`);
      if (r === null) return null;
      return parseSettings(resultOf(r));
    },

    async uploadWorker(name, u) {
      assertUpload(u);
      const metadata = {
        main_module: u.main,
        compatibility_date: u.compatibilityDate,
        compatibility_flags: [...u.compatibilityFlags],
        bindings: u.bindings.map((b) =>
          b.type === 'ratelimit' ? { ...b, simple: { ...b.simple } } : { ...b },
        ),
        // 部署缺省关平台请求日志(§20.10)
        logpush: false,
        observability: { enabled: false },
      };
      const { type, body } = multipart([
        {
          head: 'Content-Disposition: form-data; name="metadata"; filename="metadata.json"\r\nContent-Type: application/json',
          body: utf8(JSON.stringify(metadata)),
        },
        ...u.modules.map((m) => ({
          head: `Content-Disposition: form-data; name="${m.name}"; filename="${m.name}"\r\nContent-Type: application/javascript+module`,
          body: m.bytes,
        })),
      ]);
      const r = await call('PUT', workerPath(name), body, type);
      if (r === null) throw io('http');
      resultOf(r);
    },

    async workerRoute(name) {
      const r = await call('GET', `${workerPath(name)}/subdomain`);
      if (r === null) return false;
      const s = resultOf(r);
      if (!isObj(s) || typeof s['enabled'] !== 'boolean') throw io('api_shape');
      return s['enabled'];
    },

    async enableWorkerRoute(name) {
      const body = utf8(JSON.stringify({ enabled: true, previews_enabled: false }));
      const r = await call('POST', `${workerPath(name)}/subdomain`, body, 'application/json');
      if (r === null) throw io('http');
      resultOf(r);
    },
  };
}
