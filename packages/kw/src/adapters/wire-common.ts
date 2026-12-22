/**
 * 两个编解码共用的纯函数(CONTRACT §16.3 结果映射):状态码、Retry-After、严格 usage、UTF-8 / JSON 解码。
 * 未列出的情形一律 protocol_error(fail-closed)。
 */
import type { WireResponse } from '../ports/http.js';
import type { ModelResult, Usage } from '../ports/model.js';

export const UNKNOWN: Usage = { kind: 'unknown' };
/** 传输层可证明未写出请求体(§19.26-ng);只由适配器在 `TransportError.notSent === true` 时使用。 */
export const NOT_SENT: Usage = { kind: 'not_sent' };
export const protocolError = (code: string, usage: Usage = UNKNOWN): ModelResult => ({
  kind: 'protocol_error',
  code,
  usage,
});

const MAX_RETRY_AFTER_S = 86_400;

/** Retry-After 只接受非负十进制整数秒(不信日期 / 小数 / 负数 / 空白 / 超大)。 */
export function retryAfterMs(h: string | undefined): number | undefined {
  // MUTATION-ANCHOR: M-HTTP-RETRYAFTER
  if (h === undefined || !/^\d{1,9}$/.test(h)) return undefined;
  const s = Number(h);
  return s <= MAX_RETRY_AFTER_S ? s * 1000 : undefined;
}

/** 非 2xx 的统一映射;2xx 返回 null 交给供应商解码。 */
export function mapStatus(res: WireResponse): ModelResult | null {
  const s = res.status;
  // MUTATION-ANCHOR: M-HTTP-STATUS-MAP
  if (s >= 200 && s < 300) return null;
  if (s >= 300 && s < 400) return protocolError('redirect_blocked');
  if (s === 429) {
    const ms = retryAfterMs(res.headers['retry-after']);
    return {
      kind: 'retryable',
      cause: 'rate_limit',
      ...(ms !== undefined ? { retry_after_ms: ms } : {}),
      usage: UNKNOWN,
    };
  }
  if (s >= 500 && s <= 599) return { kind: 'retryable', cause: 'server_error', usage: UNKNOWN };
  return protocolError(`http_${s}`);
}

const isNat = (x: unknown): x is number =>
  typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;

/** 严格 usage:两项均为非负安全整数才 exact;其余(缺失 / 非对象 / 非法)一律 unknown。 */
export function strictUsage(u: unknown, inKey: string, outKey: string): Usage {
  if (typeof u !== 'object' || u === null || Array.isArray(u)) return UNKNOWN;
  const o = u as Record<string, unknown>;
  const i = o[inKey];
  const out = o[outKey];
  // MUTATION-ANCHOR: M-WIRE-USAGE-STRICT
  return isNat(i) && isNat(out) ? { kind: 'exact', input_tokens: i, output_tokens: out } : UNKNOWN;
}

/** UTF-8(fatal)+ JSON 对象解码;失败给出对应 protocol_error。 */
export function parseJsonObject(
  body: Uint8Array,
): { ok: true; value: Record<string, unknown> } | { ok: false; err: ModelResult } {
  let text: string;
  try {
    // MUTATION-ANCHOR: M-WIRE-UTF8
    text = new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    return { ok: false, err: protocolError('bad_encoding') };
  }
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return { ok: false, err: protocolError('bad_response') };
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v))
    return { ok: false, err: protocolError('bad_response') };
  return { ok: true, value: v as Record<string, unknown> };
}

export const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);
