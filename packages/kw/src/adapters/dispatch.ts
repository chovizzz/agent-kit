import type { AuthVerifier, ModelRequest, ModelResult } from '../ports/model.js';

/** 适配器只读的旁路上报端口(无 voucher / 重复消费 / 无授权):不是预算写端口,只是计数。 */
export type BypassReport = (kind: 'no_voucher' | 'voucher_reused' | 'no_authorization') => void;

const noUsage = { kind: 'unknown' } as const;
const refuse = (code: string): ModelResult => ({ kind: 'protocol_error', code, usage: noUsage });

/**
 * 适配器 `call` 入口的发送前检查(§6.3 / §7.3),任一不符都**不发送**:
 *  - 没有 voucher -> `protocol_error: no_voucher`;第二次消费同一 voucher -> `voucher_reused`;
 *  - 没有有效发送授权(缺失或 mac 不符)-> `no_authorization`;verifier 是必传端口(类型层不接受缺省),无从验证即无授权。
 * M-BUDGET-NOVOUCHER(1b 新增锚点):变异后放行无 voucher 的裸调用。
 */
export function checkDispatch(
  req: Partial<Pick<ModelRequest, 'voucher' | 'auth'>>,
  verifier: AuthVerifier,
  report: BypassReport | undefined,
): ModelResult | null {
  // MUTATION-ANCHOR: M-BUDGET-NOVOUCHER
  const v = req.voucher;
  if (v === undefined || v === null || typeof v.consume !== 'function') {
    report?.('no_voucher');
    return refuse('no_voucher');
  }
  if (v.consume() === 'reused') {
    report?.('voucher_reused');
    return refuse('voucher_reused');
  }
  const a = req.auth;
  // MUTATION-ANCHOR: M-DISPATCH-VERIFIER-REQUIRED
  if (a === undefined || a === null || !verifier.verify(a)) {
    report?.('no_authorization');
    return refuse('no_authorization');
  }
  return null;
}
