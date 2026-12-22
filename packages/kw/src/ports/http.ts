/**
 * HTTP 传输端口(CONTRACT §16.3):只做「向已批准 endpoint 发一次 POST 并读回有界响应」。
 * 传输层不认识供应商;凭据与请求结构体分开传,只在发包瞬间写入请求头。
 */

/** 供应商编解码产出的线上请求:headers 不含凭据;path 是相对 base_path 的绝对路径(`/...`)。 */
export type WireRequest = { path: string; headers: Record<string, string>; body: string };

/** 线上响应:头名小写;体是有界字节(不在传输层解码)。 */
export type WireResponse = { status: number; headers: Record<string, string>; body: Uint8Array };

/** 鉴权头(名由供应商编解码决定,值来自 SecretSource)。 */
export type WireCredential = { name: string; value: string };

/**
 * network = 连接 / TLS / 读写错误;aborted = signal 触发(连接已 destroy);body_too_large = 响应超限(连接已 destroy);
 * insecure_origin = 非回环 http,或回环 http 未被允许;bad_request = 端点或相对路径不可规范化 / 头不合法(零连接)。
 */
export type TransportErrorKind =
  'network' | 'aborted' | 'body_too_large' | 'insecure_origin' | 'bad_request';

/**
 * 只带 kind(固定消息):不得携带底层错误文本,底层错误可能回显请求头(含凭据)。
 * `notSent`(§19.26-ng,只增):`true` 仅当传输层**可证明**请求体一个字节都未写出(连接 / TLS 握手完成之前失败,或零连接的本地拒绝);
 * 缺省 `false` = 可能已写出(拿不准一律 false)。`kind` 集合不变。
 */
export class TransportError extends Error {
  readonly kind: TransportErrorKind;
  readonly notSent: boolean;
  constructor(kind: TransportErrorKind, opts?: { notSent?: boolean }) {
    super(`transport:${kind}`);
    this.name = 'TransportError';
    this.kind = kind;
    this.notSent = opts?.notSent === true;
  }
}

export interface HttpTransport {
  /** `endpoint` = 已批准的 origin + base_path(取自 `auth.destination.endpoint`);失败一律抛 `TransportError`。 */
  post(
    endpoint: string,
    req: WireRequest,
    cred: WireCredential,
    signal: AbortSignal,
    limits: { maxResponseBytes: number },
  ): Promise<WireResponse>;
}

/** 只读 GET(KW6 6c:`setup gateway` 的连通检查):无请求体;与 `post` 同一套传输规则;失败一律抛 `TransportError`。 */
export interface HttpGetter {
  get(
    endpoint: string,
    req: { path: string; headers: Record<string, string> },
    cred: WireCredential,
    signal: AbortSignal,
    limits: { maxResponseBytes: number },
  ): Promise<WireResponse>;
}
