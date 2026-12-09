import { createHmac } from 'node:crypto';
import type { DispatchVoucher } from '../ports/model.js';

/** 一次性消费(§7.3):第二次消费返回 'reused' 并通知 Gate 记 violation(double_dispatch)。M-BUDGET-BYPASS:变异后永远放行。 */
export function consumeOnce(st: { used: boolean }, onReuse: () => void): 'ok' | 'reused' {
  // MUTATION-ANCHOR: M-BUDGET-BYPASS
  if (st.used) {
    onReuse();
    return 'reused';
  }
  st.used = true;
  return 'ok';
}

export type VoucherIssuer = {
  /** 同一 (build_id, call_id, attempt, tokens) 重复签发返回**同一个**凭证对象(消费状态共享)。 */
  issue(buildId: string, callId: string, attempt: number, tokens: number): DispatchVoucher;
};

/** voucher = HMAC(gate_key, build_id|call_id|attempt|tokens);gate_key 为进程内随机,不落盘。 */
export function createVoucherIssuer(
  gateKey: Uint8Array,
  onReuse: (buildId: string) => void,
): VoucherIssuer {
  const issued = new Map<string, DispatchVoucher>();
  return {
    issue(buildId, callId, attempt, tokens): DispatchVoucher {
      const id = createHmac('sha256', gateKey)
        .update(`${buildId}|${callId}|${attempt}|${tokens}`)
        .digest('hex');
      const hit = issued.get(id);
      if (hit) return hit;
      const st = { used: false };
      const v: DispatchVoucher = Object.freeze({
        id,
        consume: (): 'ok' | 'reused' => consumeOnce(st, () => onReuse(buildId)),
      });
      issued.set(id, v);
      return v;
    },
  };
}
