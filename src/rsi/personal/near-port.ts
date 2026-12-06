/**
 * 否决批次 `near_fp` 来源的**端口类型**(D3c;W0-35第 1 条):`effects-adapter.ts`(在命令装配与 worker 装配的生产闭包里)只依赖这里,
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

/**
 * 锁类错误:任何 `RsiLockError`(与 `FactsProvider` 同口径:锁错误一律原样传播)与个人锁丢失(按 `code` 识别,不 import stage/)。
 * **本谓词自身绝不抛**:被分类的是跨信任边界的拒绝值,`instanceof`(代理的 getPrototypeOf 陷阱)与读 `.code`(getter / 代理 get 陷阱)都可能执行对方的代码;
 * 无法安全识别 = 视为非丢锁(调用方按普通来源失败 `deferred`),不让分类时的二次异常绕过延后、连带阻断撤销凭据的写入。
 */
export function isLockLoss(e: unknown): boolean {
  try {
    if (e instanceof RsiLockError) return true;
    return (e as { code?: unknown } | null)?.code === PERSONAL_LOCK_LOST_CODE;
  } catch {
    return false;
  }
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

/**
 * 跨信任边界取一份「有界普通数组」副本并校验**这份副本**(校验的就是交付的):`length` 只读一次(> 64 直接拒,不按其长度循环)、
 * 按索引逐项读一次(不走对方的迭代器 / 展开),再过 {@link isValidNearFp}。形状不对 = `null`;读元素 / `length` 抛错则**原样抛**——调用方须在 try 内(丢锁原样抛,其余 = `deferred`)。
 */
export function copyNearFp(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const len: unknown = raw.length;
  if (typeof len !== 'number' || !Number.isInteger(len) || len < 0 || len > 64) return null;
  const out: unknown[] = [];
  for (let i = 0; i < len; i++) out.push(raw[i]);
  return isValidNearFp(out) ? [...out] : null;
}
