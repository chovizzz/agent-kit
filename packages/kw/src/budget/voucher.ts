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
  /**
   * 幂等 reserve 命中既有预留时取凭证:本 issuer 签发过则返回同一对象;否则预留来自别的进程 / 别的 issuer(重放所得),
   * 不重签可用凭证,而是给一张**已作废**的(认领 -> reused),以免重启后对同一预留再派发一次(KW1h #6 / Q2)。
   */
  reissue(
    buildId: string,
    callId: string,
    attempt: number,
    tokens: number,
    inputUpper: number,
    outputCap: number,
  ): DispatchVoucher;
  /** 预留结算后作废其凭证(静默:不计 violation;之后再认领才算 reused)。 */
  retire(buildId: string, callId: string, attempt: number, tokens: number): void;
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
  const idOf = (buildId: string, callId: string, attempt: number, tokens: number): string =>
    createHmac('sha256', gateKey).update(`${buildId}|${callId}|${attempt}|${tokens}`).digest('hex');
  const mint = (
    id: string,
    buildId: string,
    callId: string,
    inputUpper: number,
    outputCap: number,
    used: boolean,
  ): DispatchVoucher => {
    const st = { used };
    const v: DispatchVoucher = Object.freeze({
      id,
      consume: (): 'ok' | 'reused' => consumeOnce(st, () => onReuse(buildId)),
    });
    issued.set(id, v);
    byObject.set(v, { buildId, callId, inputUpper, outputCap, st });
    return v;
  };
  return {
    issue(buildId, callId, attempt, tokens, inputUpper, outputCap): DispatchVoucher {
      const id = idOf(buildId, callId, attempt, tokens);
      const hit = issued.get(id);
      if (hit) return hit;
      return mint(id, buildId, callId, inputUpper, outputCap, false);
    },
    reissue(buildId, callId, attempt, tokens, inputUpper, outputCap): DispatchVoucher {
      const id = idOf(buildId, callId, attempt, tokens);
      const hit = issued.get(id);
      if (hit) return hit;
      // MUTATION-ANCHOR: M-VOUCHER-FOREIGN-SPENT
      return mint(id, buildId, callId, inputUpper, outputCap, true);
    },
    retire(buildId, callId, attempt, tokens): void {
      const v = issued.get(idOf(buildId, callId, attempt, tokens));
      const m = v ? byObject.get(v) : undefined;
      // MUTATION-ANCHOR: M-VOUCHER-RETIRE
      if (m) m.st.used = true;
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
