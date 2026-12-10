import type {
  AuthVerifier,
  ModelAdapter,
  ModelRequest,
  ModelResult,
  VoucherClaimer,
} from '../ports/model.js';
import { checkDispatch } from './dispatch.js';
import type { BypassReport } from './dispatch.js';

/** 传输端口(KW2 的真 HTTP 传输在此之下实现;1b 只用测试桩)。契约:不得自动跟随重定向。 */
export interface Transport {
  post(
    origin: string,
    body: string,
    signal: AbortSignal,
  ): Promise<{ status: number; body: string }>;
}

export type TransportAdapterDeps = {
  id: string;
  bound: 'enforced' | 'none';
  transport: Transport;
  verifier: AuthVerifier;
  vouchers: VoucherClaimer;
  onBypass?: BypassReport;
};

/** 状态码 -> 结果。3xx 一律 `protocol_error: redirect_blocked`,不跟随(§6.3;M-REDIRECT-BLOCK,1b 新增锚点)。 */
export function interpretStatus(status: number, body: string): ModelResult {
  // MUTATION-ANCHOR: M-REDIRECT-BLOCK
  if (status >= 300 && status < 400)
    return { kind: 'protocol_error', code: 'redirect_blocked', usage: { kind: 'unknown' } };
  if (status === 429) return { kind: 'retryable', cause: 'rate_limit', usage: { kind: 'unknown' } };
  if (status >= 500)
    return { kind: 'retryable', cause: 'server_error', usage: { kind: 'unknown' } };
  if (status < 200 || status >= 300)
    return { kind: 'protocol_error', code: `http_${status}`, usage: { kind: 'unknown' } };
  try {
    const j = JSON.parse(body) as { text?: unknown; usage?: { input?: unknown; output?: unknown } };
    if (typeof j.text !== 'string') throw new Error('shape');
    const u = j.usage;
    // 信任边界:负数 / 小数 / 超安全整数的计量一律当作 unknown(账本按预留全额保守计入),不得抵消累计
    const count = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
    const usage =
      u && count(u.input) && count(u.output)
        ? ({ kind: 'exact', input_tokens: u.input, output_tokens: u.output } as const)
        : ({ kind: 'unknown' } as const);
    return { kind: 'ok', text: j.text, usage };
  } catch {
    return { kind: 'protocol_error', code: 'bad_response', usage: { kind: 'unknown' } };
  }
}

/**
 * 通用传输适配器:只连接 `req.auth.destination`(已批准的 origin),禁止跟随重定向。
 * 没有 voucher / 无效授权 -> 不发送(与 fake 同一套 checkDispatch)。
 */
export function createTransportAdapter(d: TransportAdapterDeps): ModelAdapter {
  const inputUpperBound = (r: Pick<ModelRequest, 'system' | 'user'>): number =>
    new TextEncoder().encode(r.system).length + new TextEncoder().encode(r.user).length;
  return {
    id: d.id,
    bound: d.bound,
    inputUpperBound,
    async call(req: ModelRequest, signal: AbortSignal): Promise<ModelResult> {
      const refused = checkDispatch(req, {
        adapterId: d.id,
        verifier: d.verifier,
        vouchers: d.vouchers,
        inputUpperBound,
        onBypass: d.onBypass,
      });
      if (refused) return refused;
      try {
        const r = await d.transport.post(
          req.auth.destination.endpoint,
          JSON.stringify({
            system: req.system,
            user: req.user,
            max_output_tokens: req.max_output_tokens,
          }),
          signal,
        );
        return interpretStatus(r.status, r.body);
      } catch {
        return signal.aborted
          ? { kind: 'retryable', cause: 'timeout', usage: { kind: 'unknown' } }
          : { kind: 'retryable', cause: 'network', usage: { kind: 'unknown' } };
      }
    },
  };
}
