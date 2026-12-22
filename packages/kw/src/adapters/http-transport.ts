/**
 * 真 HTTP 传输(CONTRACT §16.3):**唯一**引 node:http / node:https 的文件(依赖闸 NET_ALLOW 的文件级例外)。
 *  - `post` 发模型请求,`get` 只读(无请求体);两者共用同一套检查与收发。
 *  - 连接目标只取调用方给的 endpoint(origin + base_path);不读环境变量,不读代理开关,显式 Agent(keepAlive:false)。
 *  - 不跟随重定向(node:http 本身不跟随;3xx 原样交回,由上层映射为 redirect_blocked)。
 *  - 响应体流式累计,超限立即 destroy;abort 立即 destroy。
 *  - 非回环 http 一律拒;回环 http 仅在构造时显式允许(corpus: fixture 的录放桩)。
 *  - 错误只抛 `TransportError{kind}`(固定消息),不转述底层错误文本(可能回显请求头)。
 *  - 「未发出」判定(§19.26-ng):请求体经 `end(body)` 进 ClientRequest 缓冲,套接字连上之前不写出;TLS 套接字在握手完成
 *    (`secureConnect`)之前不发应用数据(不启用 0-RTT)。故以「https 的 `secureConnect` / http 的 `connect`」为界:界前的失败
 *    带 `notSent:true`,界后(及拿不准:`socket` 事件时已非连接中)一律视为可能已写出。不以 request `finish` 为界(它晚于首字节上线)。
 */
import http from 'node:http';
import https from 'node:https';
import { TransportError } from '../ports/http.js';
import type {
  HttpGetter,
  HttpTransport,
  TransportErrorKind,
  WireCredential,
  WireRequest,
  WireResponse,
} from '../ports/http.js';
import { isLoopbackHost, splitEndpoint } from '../util/endpoint.js';

export type HttpTransportOptions = {
  /** 允许连接回环 IP 字面量的 http:(只给 corpus: fixture 的录放桩用);缺省拒绝。 */
  allowLoopbackHttp?: boolean;
};

const REL_PATH = /^\/[A-Za-z0-9._~!$&'()*+,;=:@/-]*$/;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
const HEADER_VALUE = /^[\t\x20-\x7e]*$/;
// 这些头只能由传输层自己决定(请求体长度 / 连接管理 / 主机),codec 不得覆盖
const RESERVED = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'upgrade']);

function relPathOk(p: string): boolean {
  if (!REL_PATH.test(p) || p.includes('//')) return false;
  return !p.split('/').some((s) => s === '.' || s === '..');
}

function headersOk(req: WireRequest, cred: WireCredential): boolean {
  const seen = new Set<string>();
  for (const [k, v] of [...Object.entries(req.headers), [cred.name, cred.value] as const]) {
    const low = k.toLowerCase();
    if (!HEADER_NAME.test(k) || RESERVED.has(low) || seen.has(low)) return false;
    if (typeof v !== 'string' || !HEADER_VALUE.test(v)) return false;
    seen.add(low);
  }
  return true;
}

export function createHttpTransport(opts: HttpTransportOptions = {}): HttpTransport & HttpGetter {
  const allowLoopbackHttp = opts.allowLoopbackHttp === true;
  const agents = {
    http: new http.Agent({ keepAlive: false }),
    https: new https.Agent({ keepAlive: false }),
  };
  const send = (
    method: 'GET' | 'POST',
    endpoint: string,
    req: WireRequest,
    cred: WireCredential,
    signal: AbortSignal,
    limits: { maxResponseBytes: number },
  ): Promise<WireResponse> => {
    // 本函数内 `lib.request` 之前的拒绝全部零连接:可证明未发出
    const reject = (kind: TransportErrorKind): Promise<never> =>
      Promise.reject(new TransportError(kind, { notSent: kind !== 'aborted' }));
    if (signal.aborted) return reject('aborted');
    const ep = splitEndpoint(endpoint);
    if (ep === null) return reject('bad_request');
    if (!relPathOk(req.path) || !headersOk(req, cred)) return reject('bad_request');
    if (!(limits.maxResponseBytes >= 0) || !Number.isSafeInteger(limits.maxResponseBytes))
      return reject('bad_request');
    // MUTATION-ANCHOR: M-HTTP-INSECURE
    if (ep.scheme === 'http' && !(allowLoopbackHttp && isLoopbackHost(ep.hostname)))
      return reject('insecure_origin');
    const max = limits.maxResponseBytes;
    const body = Buffer.from(req.body, 'utf8');
    const headers: Record<string, string> = {
      ...req.headers,
      [cred.name]: cred.value,
      ...(method === 'POST' ? { 'content-length': String(body.length) } : {}),
    };
    return new Promise<WireResponse>((resolve, rejectP) => {
      let settled = false;
      // 请求体是否可能已写出:只会由 false 变 true;拿不准的路径都置 true(fail-closed)
      let mayHaveSent = false;
      let r: http.ClientRequest | undefined;
      let res: http.IncomingMessage | undefined;
      const onAbort = (): void => fail('aborted');
      const done = (): void => {
        settled = true;
        signal.removeEventListener('abort', onAbort);
      };
      function fail(kind: TransportErrorKind): void {
        if (settled) return;
        done();
        // MUTATION-ANCHOR: M-HTTP-TIMEOUT-DESTROY
        res?.destroy();
        r?.destroy();
        // MUTATION-ANCHOR: M-NETGUARD-TRANSPORT-NETWORK-ONLY(未发出标记扩到 aborted / body_too_large -> 超时与超限的尝试按 0 结算)
        rejectP(new TransportError(kind, { notSent: kind === 'network' && !mayHaveSent }));
      }
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        const lib = ep.scheme === 'https' ? https : http;
        r = lib.request(
          {
            hostname: ep.hostname,
            port: ep.port,
            method,
            path: ep.basePath + req.path,
            headers,
            agent: ep.scheme === 'https' ? agents.https : agents.http,
          },
          (incoming) => {
            res = incoming;
            const declared = Number(incoming.headers['content-length']);
            // MUTATION-ANCHOR: M-HTTP-BODY-CAP
            if (Number.isFinite(declared) && declared > max) return fail('body_too_large');
            const parts: Buffer[] = [];
            let total = 0;
            incoming.on('data', (c: Buffer) => {
              if (settled) return; // 已失败 / 中止后迟到的分片:不累计、不持有
              total += c.length;
              if (total > max) return fail('body_too_large');
              parts.push(c);
            });
            incoming.on('end', () => {
              if (settled) return;
              done();
              const out: Record<string, string> = {};
              for (const [k, v] of Object.entries(incoming.headers))
                if (v !== undefined) out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
              resolve({
                status: incoming.statusCode ?? 0,
                headers: out,
                body: new Uint8Array(Buffer.concat(parts)),
              });
            });
            incoming.on('error', () => fail('network'));
            incoming.on('close', () => {
              if (!incoming.complete) fail('network');
            });
          },
        );
        r.on('socket', (sock) => {
          // 已连上 / 复用的套接字(keepAlive:false 下不应出现):立即视为可能已写出
          // MUTATION-ANCHOR: M-NETGUARD-TRANSPORT-CONNECTED-SOCKET(去掉 -> 已连上的套接字上失败仍报未发出)
          if (sock.connecting !== true) {
            mayHaveSent = true;
            return;
          }
          // MUTATION-ANCHOR: M-NETGUARD-TRANSPORT-BOUNDARY(不置位 / 改成更晚的事件 -> 已写出请求体后的失败被报为未发出)
          sock.once(ep.scheme === 'https' ? 'secureConnect' : 'connect', () => {
            mayHaveSent = true;
          });
        });
        r.on('error', () => fail('network'));
        if (method === 'POST') r.end(body);
        else r.end();
      } catch {
        fail('network');
      }
    });
  };
  return {
    post: (endpoint, req, cred, signal, limits) =>
      send('POST', endpoint, req, cred, signal, limits),
    get: (endpoint, req, cred, signal, limits) =>
      send('GET', endpoint, { ...req, body: '' }, cred, signal, limits),
  };
}
