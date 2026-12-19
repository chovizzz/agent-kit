/**
 * 额度已计额的只读视图(CONTRACT §19.24a,S5.2c-1a):`createBatchQuotaBudgetPort` 的「额度尚余」从这里取数。
 * 实现 = 主账本的一次持锁重放(同一把主锁、同一份重放状态,与 `tryReserve` 的额度层同源);**不追加任何行**。
 * 读取失败(锁忙 / 账本损坏)原样上抛,由调用方 fail-closed(不得当 0)。
 */
import { quotaCharged } from './accounting.js';
import type { LedgerPort } from './types.js';

export interface QuotaChargedView {
  charged(quotaId: string): Promise<number>;
}

export function createQuotaChargedView(ledger: LedgerPort): QuotaChargedView {
  return {
    charged: (quotaId) =>
      ledger.withLock((tx) => Promise.resolve(quotaCharged(tx.replay(), quotaId))),
  };
}
