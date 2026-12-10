import { createHmac } from 'node:crypto';
import type { DispatchVoucher, VoucherClaimer } from '../ports/model.js';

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

export type VoucherIssuer = VoucherClaimer & {
  /** 同一 (build_id, call_id, attempt, tokens) 重复签发返回**同一个**凭证对象(消费状态共享)。 */
  issue(
    buildId: string,
    callId: string,
    attempt: number,
    tokens: number,
    inputUpper: number,
    outputCap: number,
  ): DispatchVoucher;
};

type Issued = {
  buildId: string;
  callId: string;
  inputUpper: number;
  outputCap: number;
  st: { used: boolean };
};

/**
 * voucher = HMAC(gate_key, build_id|call_id|attempt|tokens);gate_key 为进程内随机,不落盘。
 * KW1h #1:适配器不调 voucher 自带的 `consume`,而经 `claim` 按**对象身份**认领——签发时登记到 WeakMap,
 * 自造 / 克隆 / 别的 Gate 签发的对象一律 `forged`;认领同时核 call_id 与请求大小不得超过预留。
 * `consume()` 与 `claim` 共享同一个消费状态。
 */
export function createVoucherIssuer(
  gateKey: Uint8Array,
  onReuse: (buildId: string) => void,
): VoucherIssuer {
  const issued = new Map<string, DispatchVoucher>();
  const byObject = new WeakMap<object, Issued>();
  return {
    issue(buildId, callId, attempt, tokens, inputUpper, outputCap): DispatchVoucher {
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
      byObject.set(v, { buildId, callId, inputUpper, outputCap, st });
      return v;
    },
    claim(v, x): 'ok' | 'reused' | 'forged' | 'mismatch' {
      // MUTATION-ANCHOR: M-VOUCHER-ORIGIN
      const m = typeof v === 'object' && v !== null ? byObject.get(v) : undefined;
      if (m === undefined) return 'forged';
      // MUTATION-ANCHOR: M-VOUCHER-CALLID
      if (x.call_id !== m.callId) return 'mismatch';
      if (!(x.input_upper <= m.inputUpper) || !(x.output_cap <= m.outputCap)) return 'mismatch';
      return consumeOnce(m.st, () => onReuse(m.buildId));
    },
  };
}
