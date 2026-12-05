/**
 * 否决批次 `near_fp` 来源的**端口类型**(D3c;W0-35〔占位号〕第 1 条):`effects-adapter.ts`(在命令装配与 worker 装配的生产闭包里)只依赖这里,
 * 不 import `fp/` 与 `facts/`(`test/rsi/d1a/inert.test.ts` 钉住「别的源文件不得 import 它们」)。工厂 `makeNearFpSource` 在 `fp/near-source.ts`。
 * 约定:`forVeto` **除丢锁外一律不抛**,失败 = `deferred`;`deferred` = 本批次**整体**不写账(含同批的墓碑 / 冷却 / 保护标记),也**不写 `[]` 占位**。
 */
import type { PersonalLifecycleRecord } from '../../contracts/rsi-personal.js';
import { RsiLockError } from '../lock-error.js';
import { PERSONAL_LOCK_LOST_CODE } from './commit-reasons.js';

export const NEAR_DEFER_WHYS = [
  'source_unwired',
  'capability_unwired',
  'capability_key_unavailable',
  'capability_algo_unfrozen',
  'capability_failed',
  'head_unreadable',
  'head_absent',
  'head_unparseable',
  'head_content_mismatch',
  'producer_failed',
  'producer_invalid',
  'source_threw',
  'verdict_invalid',
] as const;
export type NearDeferWhy = (typeof NEAR_DEFER_WHYS)[number];

export type NearVerdict =
  | { readonly kind: 'ready'; readonly near: readonly string[] }
  | { readonly kind: 'deferred'; readonly why: NearDeferWhy };

export interface NearFpSource {
  forVeto(rec: PersonalLifecycleRecord): Promise<NearVerdict>;
}

/** 缺省来源:一律 `deferred`(fail-closed;**绝不**回落 `[]`)。适配器缺省 `near` 依赖时用它 */
export const DEFERRING_NEAR_SOURCE: NearFpSource = Object.freeze({
  forVeto: (): Promise<NearVerdict> => Promise.resolve({ kind: 'deferred', why: 'source_unwired' }),
});

/** 锁类错误:任何 `RsiLockError`(与 `FactsProvider` 同口径:锁错误一律原样传播)与个人锁丢失(按 `code` 识别,不 import stage/) */
export function isLockLoss(e: unknown): boolean {
  if (e instanceof RsiLockError) return true;
  return (e as { code?: unknown } | null)?.code === PERSONAL_LOCK_LOST_CODE;
}

const HEX8 = /^[0-9a-f]{8}$/;

/** `near_fp` 的形状校验(与账写入层 `checkMeta` 同口径,另加「升序无重复」):≤ 64 项、8 位小写十六进制 */
export function isValidNearFp(near: unknown): near is readonly string[] {
  if (!Array.isArray(near) || near.length > 64) return false;
  for (let i = 0; i < near.length; i++) {
    const n: unknown = near[i];
    if (typeof n !== 'string' || !HEX8.test(n)) return false;
    if (i > 0 && (near[i - 1] as string) >= n) return false;
  }
  return true;
}
