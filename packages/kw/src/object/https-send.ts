/**
 * 对象存储的生产发送端(`HttpSend`,§20.6;6b3):把 `object/s3.ts` 签好的请求原样经 TLS 发出。对象后端**唯一**引
 * `node:https` 的文件(依赖闸 NET_ALLOW 的文件级窄例外,只放行 https;明文 http、net、tls、dns 都不放行)。
 *  - 只连 `https` origin(无路径、无用户信息、无查询串;与 `URL.origin` 逐字相同),不读环境变量与代理开关;
 *    `host` 头须等于 origin 的主机(签名覆盖它),不符即拒。这些拒绝都在连接之前,抛 `KwError`(`s3.ts` 原样上抛,
 *    不会被当成「可能已发出」)。
 *  - 不跟随重定向(3xx 原样交回);显式 Agent(keepAlive:false),不复用连接;显式校验证书(rejectUnauthorized)。
 *  - 整个请求一个时限(不是空闲时限):到时 `HttpTimeout`,并断开连接。应答体超上限即断。
 *  - 传输失败只抛固定消息的错误,不转述底层错误文本:底层错误里可能有带账号标识的主机名。
 *  - Node 实际启用了网络模块调试日志时构造即拒(它会把签名头打到 stderr)。
 * 不重试;请求是否可能已生效由 `s3.ts` 判定(写:超时 / 断连 = 不确定)。
 *
 * 两个构造入口(6b3-3):`createHttpsSend` 方法只认 GET / PUT(发布、`pull` 与 setup 用,发不出删除);
 * `createHttpsPurgeSend` 另认 DELETE,只给撤销清除(`object/s3-purge.ts`)用,只许 `cli/remote-purge.ts` 构造(依赖闸)。
 * 第三个入口(6b3-4):`createHttpsAdminSend` 另认 POST(平台管理接口建桶),不认 DELETE,只许 `cli/setup.ts` 构造
 * (依赖闸 `test/gates/setup-cloudflare-deps.test.ts`)。
 */
import https from 'node:https';
import { debuglog } from 'node:util';
import { KwError } from '../ports/errors.js';
import { HttpTimeout } from './s3.js';
import type { HttpRequest, HttpResponse, HttpSend } from './s3.js';

/** 清除发送端收的请求:方法比 `HttpRequest` 多一个 DELETE。 */
export type PurgeHttpRequest = Omit<HttpRequest, 'method'> & {
  method: HttpRequest['method'] | 'DELETE';
};
export type PurgeHttpSend = (req: PurgeHttpRequest) => Promise<HttpResponse>;

/** 平台管理接口发送端收的请求(6b3-4):方法比 `HttpRequest` 多一个 POST,没有 DELETE。 */
export type AdminHttpRequest = Omit<HttpRequest, 'method'> & {
  method: HttpRequest['method'] | 'POST';
};
export type AdminHttpSend = (req: AdminHttpRequest) => Promise<HttpResponse>;

export type HttpsSendOptions = {
  /** 整个请求(连接、发送、收完应答)的时限,毫秒。 */
  timeoutMs: number;
  /** 应答体字节上限。 */
  maxResponseBytes: number;
};

/** 缺省:单操作 60 秒;应答体上限 = 单文件上限 16 MiB(§20.1 I8)加 1 MiB 余量。 */
export const HTTPS_SEND_DEFAULTS: Readonly<HttpsSendOptions> = Object.freeze({
  timeoutMs: 60_000,
  maxResponseBytes: 17 * 1024 * 1024,
});

const NET_DEBUG_SECTIONS = ['http', 'https', 'http2', 'tls', 'net'] as const;
/**
 * Node 是否**实际**启用了网络模块的调试日志(`NODE_DEBUG`,含 `*` 通配):启用时 Node 会把请求选项(含签名头与
 * 主机)直接打到 stderr,在任何错误包装之前,固定错误消息收不回来。
 */
export const netDebugEnabled = (): boolean => NET_DEBUG_SECTIONS.some((s) => debuglog(s).enabled);

/** 发送端自己的传输失败(固定消息;`kind` 是封闭枚举)。 */
export class HttpSendError extends Error {
  constructor(readonly kind: 'network' | 'body_too_large') {
    super(kind === 'network' ? 'HTTP_SEND_NETWORK' : 'HTTP_SEND_BODY_TOO_LARGE');
    this.name = 'HttpSendError';
  }
}

/** 用到的应答面(结构类型:离线用例注入假件;生产是 `http.IncomingMessage`)。 */
export type IncomingLike = {
  readonly statusCode?: number | undefined;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly complete: boolean;
  on(ev: 'data', f: (c: Buffer) => void): unknown;
  on(ev: 'end' | 'close' | 'error', f: () => void): unknown;
  destroy(): unknown;
};
/** 用到的请求面(生产是 `http.ClientRequest`)。 */
export type OutgoingLike = {
  on(ev: 'error', f: () => void): unknown;
  end(body: Buffer): unknown;
  destroy(): unknown;
};
export type RequestFn = (
  opts: https.RequestOptions,
  onResponse: (res: IncomingLike) => void,
) => OutgoingLike;

const METHODS: ReadonlySet<string> = new Set(['GET', 'PUT']);
// MUTATION-ANCHOR: M-OBJ-HTTPS-PURGE-METHODS(清除发送端的方法集;发布发送端仍是上一行)
const PURGE_METHODS: ReadonlySet<string> = new Set(['GET', 'PUT', 'DELETE']);
// MUTATION-ANCHOR: M-SETUP-CF-ADMIN-METHODS(管理接口发送端的方法集:没有 DELETE)
const ADMIN_METHODS: ReadonlySet<string> = new Set(['GET', 'PUT', 'POST']);
// 已编码的路径加查询串:只许 RFC 3986 的非保留字符、百分号编码与少数分隔符;无空白、无控制字符
const PATH = /^\/[A-Za-z0-9._~%!$&'()*+,;=:@/?-]*$/;
const HEADER_NAME = /^[a-z0-9-]+$/;
const HEADER_VALUE = /^[\t\x20-\x7e]*$/;

/** `<scheme>://host[:port]`(scheme 只认 https),与 `URL.origin` 逐字相同才认;否则 null。 */
export function parseHttpsOrigin(
  origin: string,
): { hostname: string; port: number; host: string } | null {
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return null;
  }
  // MUTATION-ANCHOR: M-OBJ-HTTPS-ONLY
  if (u.protocol !== 'https:' || u.origin !== origin) return null;
  if (u.username !== '' || u.password !== '') return null;
  // 端口 0 会被回落成缺省端口:签名里的 host 与实际连接不一致,拒
  if (u.port === '0') return null;
  // IPv6 字面量:URL 的 hostname 带方括号,原样交给连接会连错;本发送端只连域名,一律拒
  if (u.hostname.startsWith('[')) return null;
  return { hostname: u.hostname, port: u.port === '' ? 443 : Number(u.port), host: u.host };
}

function requestOk(
  req: { readonly method: string; readonly path: string; readonly headers: Record<string, string> },
  host: string,
  methods: ReadonlySet<string>,
): boolean {
  if (!methods.has(req.method) || !PATH.test(req.path)) return false;
  for (const [k, v] of Object.entries(req.headers))
    if (!HEADER_NAME.test(k) || typeof v !== 'string' || !HEADER_VALUE.test(v)) return false;
  // MUTATION-ANCHOR: M-OBJ-HTTPS-HOST
  return req.headers['host'] === host;
}

type SendDeps = { request?: RequestFn; netDebug?: () => boolean };

/** 生产发送端(GET / PUT)。 */
export function createHttpsSend(
  opts: HttpsSendOptions = HTTPS_SEND_DEFAULTS,
  deps: SendDeps = {},
): HttpSend {
  return makeSend(opts, deps, METHODS);
}

/** 撤销清除的生产发送端(GET / PUT / DELETE);其余行为与 `createHttpsSend` 相同。 */
export function createHttpsPurgeSend(
  opts: HttpsSendOptions = HTTPS_SEND_DEFAULTS,
  deps: SendDeps = {},
): PurgeHttpSend {
  return makeSend(opts, deps, PURGE_METHODS);
}

/**
 * 平台管理接口的生产发送端(GET / PUT / POST;6b3-4 `setup cloudflare` 用):建桶、查桶公开性、上传 Worker 与读其设置。
 * 其余行为与 `createHttpsSend` 相同;只许 `cli/setup.ts` 构造(依赖闸)。
 */
export function createHttpsAdminSend(
  opts: HttpsSendOptions = HTTPS_SEND_DEFAULTS,
  deps: SendDeps = {},
): AdminHttpSend {
  return makeSend(opts, deps, ADMIN_METHODS);
}

function makeSend(
  opts: HttpsSendOptions,
  deps: SendDeps,
  methods: ReadonlySet<string>,
): (req: PurgeHttpRequest | AdminHttpRequest) => Promise<HttpResponse> {
  // MUTATION-ANCHOR: M-OBJ-HTTPS-NO-NET-DEBUG
  if ((deps.netDebug ?? netDebugEnabled)())
    throw new KwError('E_CONFIG', { key: 'NODE_DEBUG', reason: 'net_debug' });
  const { timeoutMs, maxResponseBytes } = opts;
  // 定时器上限 2^31-1 毫秒:更大的值会被 Node 当成 1 毫秒
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647)
    throw new KwError('E_INTERNAL', { reason: 'https_send_options' });
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 0)
    throw new KwError('E_INTERNAL', { reason: 'https_send_options' });
  const request: RequestFn = deps.request ?? ((o, cb) => https.request(o, (m) => cb(m)));
  // 显式校验服务端证书:继承来的 NODE_TLS_REJECT_UNAUTHORIZED=0 也关不掉它
  // MUTATION-ANCHOR: M-OBJ-HTTPS-VERIFY
  const agent = new https.Agent({ keepAlive: false, rejectUnauthorized: true });

  return (req) => {
    const o = parseHttpsOrigin(req.origin);
    if (o === null)
      return Promise.reject(
        new KwError('E_CONFIG', { key: 'storage.cloudflare', reason: 'insecure_origin' }),
      );
    if (!requestOk(req, o.host, methods))
      return Promise.reject(new KwError('E_INTERNAL', { reason: 'https_request' }));

    return new Promise<HttpResponse>((resolve, reject) => {
      let settled = false;
      let r: OutgoingLike | undefined;
      let res: IncomingLike | undefined;
      const fail = (e: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        res?.destroy();
        r?.destroy();
        reject(e);
      };
      // MUTATION-ANCHOR: M-OBJ-HTTPS-TIMEOUT
      const timer = setTimeout(() => fail(new HttpTimeout()), timeoutMs);
      try {
        r = request(
          {
            hostname: o.hostname,
            port: o.port,
            method: req.method,
            path: req.path,
            headers: req.headers,
            agent,
            rejectUnauthorized: true,
          },
          (incoming) => {
            res = incoming;
            const declared = Number(incoming.headers['content-length']);
            if (Number.isFinite(declared) && declared > maxResponseBytes)
              return fail(new HttpSendError('body_too_large'));
            const parts: Buffer[] = [];
            let total = 0;
            incoming.on('data', (c: Buffer) => {
              if (settled) return;
              total += c.length;
              // MUTATION-ANCHOR: M-OBJ-HTTPS-BODY-CAP
              if (total > maxResponseBytes) return fail(new HttpSendError('body_too_large'));
              parts.push(c);
            });
            incoming.on('end', () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              const headers: Record<string, string> = {};
              for (const [k, v] of Object.entries(incoming.headers))
                if (v !== undefined) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
              resolve({
                status: incoming.statusCode ?? 0,
                headers,
                body: new Uint8Array(Buffer.concat(parts)),
              });
            });
            // MUTATION-ANCHOR: M-OBJ-HTTPS-NOECHO(底层错误文本不转述)
            incoming.on('error', () => fail(new HttpSendError('network')));
            incoming.on('close', () => {
              if (!incoming.complete) fail(new HttpSendError('network'));
            });
          },
        );
        r.on('error', () => fail(new HttpSendError('network')));
        r.end(Buffer.from(req.body.buffer, req.body.byteOffset, req.body.byteLength));
      } catch {
        fail(new HttpSendError('network'));
      }
    });
  };
}
