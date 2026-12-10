import type { AuthVerifier, ModelRequest, ModelResult, VoucherClaimer } from '../ports/model.js';

/** 适配器只读的旁路上报端口(无 voucher / 重复消费 / 无授权):不是预算写端口,只是计数。 */
export type BypassReport = (kind: 'no_voucher' | 'voucher_reused' | 'no_authorization') => void;

/** 派发闸的必传依赖(类型层不接受缺省;运行时缺失也一律拒绝)。 */
export type DispatchDeps = {
  /** 本适配器的 id:授权的 destination.adapter 必须等于它。 */
  adapterId: string;
  verifier: AuthVerifier;
  vouchers: VoucherClaimer;
  /** 适配器对本请求输入大小的上界(与 reserve 同口径)。 */
  inputUpperBound: (req: Pick<ModelRequest, 'system' | 'user'>) => number;
  onBypass?: BypassReport | undefined;
};

const noUsage = { kind: 'unknown' } as const;
const refuse = (code: string): ModelResult => ({ kind: 'protocol_error', code, usage: noUsage });

/**
 * 适配器 `call` 入口的发送前检查(§6.3 / §7.3),任一不符都**不发送**:
 *  - 没有 voucher,或不是本 Gate 签发(按对象身份认领)-> `no_voucher`;call_id / 请求大小超出预留 -> `voucher_mismatch`;
 *  - 没有有效发送授权(缺失、mac 不符、purpose 或适配器与本次请求不符)-> `no_authorization`;
 *  - 全部通过后**最后**才同步认领(消费)voucher:无授权的调用不会烧掉合法 voucher;已消费 -> `voucher_reused`。
 * 认领端口 / verifier 运行时缺失 -> 无从验证,一律拒绝(fail-closed)。
 * M-BUDGET-NOVOUCHER(1b 新增锚点):变异后放行无 voucher 的裸调用。
 */
export function checkDispatch(
  req: Partial<Pick<ModelRequest, 'voucher' | 'auth' | 'purpose' | 'call_id'>> &
    Partial<Pick<ModelRequest, 'system' | 'user' | 'max_output_tokens'>>,
  d: DispatchDeps,
): ModelResult | null {
  const report = d.onBypass;
  // MUTATION-ANCHOR: M-BUDGET-NOVOUCHER
  const v = req.voucher;
  if (v === undefined || v === null || typeof d.vouchers?.claim !== 'function') {
    report?.('no_voucher');
    return refuse('no_voucher');
  }
  const a = req.auth;
  // MUTATION-ANCHOR: M-DISPATCH-VERIFIER-REQUIRED
  if (
    a === undefined ||
    a === null ||
    typeof d.verifier?.verify !== 'function' ||
    !d.verifier.verify(a)
  ) {
    report?.('no_authorization');
    return refuse('no_authorization');
  }
  // MUTATION-ANCHOR: M-AUTH-PURPOSE-BIND
  if (a.purpose !== req.purpose) {
    report?.('no_authorization');
    return refuse('no_authorization');
  }
  // MUTATION-ANCHOR: M-AUTH-ADAPTER-BIND
  if (a.destination.adapter !== d.adapterId) {
    report?.('no_authorization');
    return refuse('no_authorization');
  }
  // MUTATION-ANCHOR: M-DISPATCH-CONSUME-LAST
  const c = d.vouchers.claim(v, {
    call_id: req.call_id as string,
    input_upper: d.inputUpperBound({ system: req.system as string, user: req.user as string }),
    output_cap: req.max_output_tokens as number,
  });
  if (c === 'ok') return null;
  if (c === 'reused') {
    report?.('voucher_reused');
    return refuse('voucher_reused');
  }
  report?.('no_voucher');
  return refuse(c === 'mismatch' ? 'voucher_mismatch' : 'no_voucher');
}
