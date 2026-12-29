import { KwError } from '../ports/errors.js';
import type { SourceCurrency } from '../ports/types.js';

/**
 * `stated` 的解除点(CONTRACT §22 第 7 条)。签发护栏与合并规则(C2 / C3)接完之前,`stated` 一律拒。
 * 只有两个调用点:配置校验(`config/validate.ts`)与重建入口(`pipeline/pipeline.ts` 的 `openRebuildSnapshot`)。
 * 没有参数、环境变量或装配依赖能绕过它;解除时删掉本文件与那两处调用(依赖闸用例同步删)。
 */
export function assertCurrencyWired(currency: SourceCurrency, path: string): void {
  // MUTATION-ANCHOR: M-CUR-NOT-WIRED(去掉 -> 护栏未接时 stated 可从配置或旧快照进入构建)
  if (currency === 'stated') throw new KwError('E_CONFIG', { path, reason: 'not_wired' });
}
