/**
 * 查询 Worker 的生产发送端(KW6 6b3-5;§20.10「用两桶的只读凭证访问」):把 `src/object/s3.ts` 签好的读请求经平台的
 * `fetch` 发出。Worker 只读两桶,所以这里只认 GET;平台另以只读凭证拒写(真账号用例 `test/object-real/worker.test.ts`)。
 *
 * 不变量(失败时的行为):
 *  - 方法只有 GET;别的方法、带请求体 -> `E_INTERNAL{worker_send}`,零请求(M-WK-SEND-GET-ONLY)。
 *  - 只发往构造时绑定的 origin(部署配置的对象存储端点),逐字相等;路径须是已编码的绝对路径,头名与值只许可见
 *    ASCII;`host` 头须等于该 origin 的主机(签名覆盖它)。不符一律零请求(M-WK-SEND-ORIGIN、M-WK-SEND-HOST)。
 *    `host` 头本身不交给 `fetch`(平台按 URL 设,也不许改)。
 *  - 不跟随重定向:`redirect: 'manual'`,3xx 原样交回(M-WK-SEND-NO-REDIRECT)。
 *  - 整个请求一个时限(到收完应答体为止):到时中止并抛 `HttpTimeout`(M-WK-SEND-TIMEOUT)。应答体声明或累计超上限
 *    -> 取消读取,抛 `WorkerSendError('body_too_large')`(M-WK-SEND-BODY-CAP)。
 *  - 传输失败只抛固定消息的 `WorkerSendError('network')`,不转述平台给的错误文本(M-WK-SEND-NOECHO)。
 * 不重试;不用平台缓存接口。
 */
import { KwError } from '../src/ports/errors.js';
import { HttpTimeout } from '../src/object/s3.js';
import type { HttpResponse, HttpSend } from '../src/object/s3.js';

/** 平台 `fetch` 的窄面(生产是全局 `fetch`;离线用例注入假件)。 */
export type FetchLike = (
  url: string,
  init: {
    method: 'GET';
    headers: Record<string, string>;
    redirect: 'manual';
    signal: AbortSignal;
  },
) => Promise<Response>;

export type FetchSendOptions = {
  /** 部署配置的对象存储端点(https origin(主机加可选端口),与 `URL.origin` 逐字相同)。 */
  origin: string;
  fetch: FetchLike;
  /** 整个请求的时限,毫秒(缺省 20 秒)。 */
  timeoutMs?: number;
  /** 应答体字节上限(缺省 = 单文件上限 16 MiB 加 1 MiB 余量,与发布端同口径)。 */
  maxResponseBytes?: number;
};

export const FETCH_SEND_DEFAULTS = Object.freeze({
  timeoutMs: 20_000,
  maxResponseBytes: 17 * 1024 * 1024,
});

/** 发送端自己的传输失败(固定消息;`kind` 是封闭枚举)。 */
export class WorkerSendError extends Error {
  constructor(readonly kind: 'network' | 'body_too_large') {
    super(kind === 'network' ? 'WORKER_SEND_NETWORK' : 'WORKER_SEND_BODY_TOO_LARGE');
    this.name = 'WorkerSendError';
  }
}

// 已编码的路径加查询串:只许 RFC 3986 的非保留字符、百分号编码与少数分隔符(与发布端发送端同一文法)
const PATH = /^\/[A-Za-z0-9._~%!$&'()*+,;=:@/?-]*$/;
const HEADER_NAME = /^[a-z0-9-]+$/;
const HEADER_VALUE = /^[\t\x20-\x7e]*$/;

const refused = (): KwError => new KwError('E_INTERNAL', { reason: 'worker_send' });

/** https origin(主机加可选端口),与 `URL.origin` 逐字相同、无用户信息、端口不是 0、不是 IPv6 字面量 -> 主机;否则 null。 */
export function originHost(origin: string): string | null {
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.origin !== origin) return null;
  if (u.username !== '' || u.password !== '' || u.port === '0' || u.hostname.startsWith('['))
    return null;
  return u.host;
}

/** 在上限内读完应答体;超限取消读取并抛。读失败按时限是否已到分成超时与网络错误。 */
async function readCapped(
  res: Response,
  cap: number,
  timedOut: () => boolean,
): Promise<Uint8Array> {
  const declared = res.headers.get('content-length');
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > cap) {
    await res.body?.cancel().catch(() => undefined);
    throw new WorkerSendError('body_too_large');
  }
  if (res.body === null) return new Uint8Array(0);
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const r = await reader.read().catch(() => {
      throw timedOut() ? new HttpTimeout() : new WorkerSendError('network');
    });
    if (r.done) break;
    total += r.value.length;
    // MUTATION-ANCHOR: M-WK-SEND-BODY-CAP
    if (total > cap) {
      await reader.cancel().catch(() => undefined);
      throw new WorkerSendError('body_too_large');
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

/** 构造 Worker 的发送端。origin 形状不合 -> `E_CONFIG`(部署配置的端点;不建发送端)。 */
export function createFetchSend(o: FetchSendOptions): HttpSend {
  const host = originHost(o.origin);
  if (host === null) throw new KwError('E_CONFIG', { key: 'origin', reason: 'shape' });
  const timeoutMs = o.timeoutMs ?? FETCH_SEND_DEFAULTS.timeoutMs;
  const cap = o.maxResponseBytes ?? FETCH_SEND_DEFAULTS.maxResponseBytes;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647)
    throw new KwError('E_INTERNAL', { reason: 'worker_send_options' });
  if (!Number.isSafeInteger(cap) || cap < 0)
    throw new KwError('E_INTERNAL', { reason: 'worker_send_options' });
  const origin = o.origin;
  const doFetch = o.fetch;

  return async (req): Promise<HttpResponse> => {
    // MUTATION-ANCHOR: M-WK-SEND-GET-ONLY
    if (req.method !== 'GET' || req.body.length !== 0) throw refused();
    // MUTATION-ANCHOR: M-WK-SEND-ORIGIN
    if (req.origin !== origin || !PATH.test(req.path)) throw refused();
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!HEADER_NAME.test(k) || typeof v !== 'string' || !HEADER_VALUE.test(v)) throw refused();
      if (k !== 'host') headers[k] = v;
    }
    // MUTATION-ANCHOR: M-WK-SEND-HOST
    if (req.headers['host'] !== host) throw refused();

    const ctl = new AbortController();
    let late = false;
    // MUTATION-ANCHOR: M-WK-SEND-TIMEOUT
    const timer = setTimeout(() => {
      late = true;
      ctl.abort();
    }, timeoutMs);
    try {
      let res: Response;
      try {
        res = await doFetch(`${origin}${req.path}`, {
          method: 'GET',
          headers,
          // MUTATION-ANCHOR: M-WK-SEND-NO-REDIRECT
          redirect: 'manual',
          signal: ctl.signal,
        });
      } catch {
        // MUTATION-ANCHOR: M-WK-SEND-NOECHO(平台错误文本不转述)
        throw late ? new HttpTimeout() : new WorkerSendError('network');
      }
      const body = await readCapped(res, cap, () => late);
      if (late) throw new HttpTimeout();
      const out: Record<string, string> = {};
      res.headers.forEach((v, k) => {
        out[k.toLowerCase()] = v;
      });
      return { status: res.status, headers: out, body };
    } finally {
      clearTimeout(timer);
    }
  };
}
