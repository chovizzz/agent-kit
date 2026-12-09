import type { Key } from './types.js';

export function cmpKey(a: Key, b: Key): number {
  if (a.generation !== b.generation) return a.generation < b.generation ? -1 : 1;
  if (a.revision !== b.revision) return a.revision < b.revision ? -1 : 1;
  return 0;
}

export function maxKey(a: Key | null, b: Key | null): Key | null {
  if (a === null) return b;
  if (b === null) return a;
  return cmpKey(a, b) >= 0 ? a : b;
}

export const keyOf = (x: Key): Key => ({ generation: x.generation, revision: x.revision });

/**
 * 回退拒绝(§11.6):提交序必须严格大于已提交高水位 / current。
 * commitLoop 的预检与 LocalPointerStore.compareAndSet 的锁内复核**共用这一个函数**。
 */
export function staleCheck(next: Key, floor: Key | null): boolean {
  // MUTATION-ANCHOR: M-STALE-CHECK
  return floor !== null && cmpKey(next, floor) <= 0;
}
