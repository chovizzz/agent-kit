/**
 * 额度已计额的只读视图(CONTRACT §19.24a,S5.2c-1a):`createBatchQuotaBudgetPort` 的「额度尚余」从这里取数。
 * 实现 = 主账本的一次持锁重放(同一把主锁、同一份重放状态,与 `tryReserve` 的额度层同源);**不追加任何行**。
 * 读取失败(锁忙 / 账本损坏)原样上抛,由调用方 fail-closed(不得当 0)。
 * 可选 `ledgerDirExists`(首次运行):账本目录**确不存在** = 尚无任何记账 = 已计额 0(不建目录、不写任何东西);
 * 目录存在则走持锁重放,锁 / 文件损坏 / 不可读仍原样上抛;探测本身抛错也上抛(不当 0)。不给探测 = 行为不变。
 */
import { quotaCharged } from './accounting.js';
import type { LedgerPort } from './types.js';

export interface QuotaChargedView {
  charged(quotaId: string): Promise<number>;
}

export function createQuotaChargedView(
  ledger: LedgerPort,
  opts: { readonly ledgerDirExists?: () => Promise<boolean> } = {},
): QuotaChargedView {
  return {
    charged: async (quotaId) => {
      // MUTATION-ANCHOR: M-WIRE-QUOTA-FIRST-RUN(探测恒真 / 目录在也当 0 -> 首次运行用例与「目录在但账本不可读」对照用例红)
      if (opts.ledgerDirExists !== undefined && !(await opts.ledgerDirExists())) return 0;
      return ledger.withLock((tx) => Promise.resolve(quotaCharged(tx.replay(), quotaId)));
    },
  };
}
