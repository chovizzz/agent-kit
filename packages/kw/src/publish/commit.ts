import { isKwError } from '../ports/errors.js';
import { keyOf, staleCheck } from './order.js';
import type { Pointer, PointerStore, PublishOutcome, VerifiedRelease } from './types.js';

export type CommitResult =
  { kind: 'ok'; pointer: Pointer } | { kind: 'stale' } | { kind: 'exhausted' };

export const MAX_CAS_TRIES = 5;

/**
 * 提交循环(§11.4,最多 5 次):读 current 与高水位 -> 预检 -> compareAndSet;条件失败则重读重比(旧快照在此被拒)。
 * 预检与锁内复核共用 `staleCheck`(order.ts)。`PostLinearizationError` 不在此处理,向上抛给 Publisher 归类。
 */
export async function commitLoop(
  store: PointerStore,
  next: Omit<Pointer, 'commit_seq'>,
  proof: VerifiedRelease,
): Promise<CommitResult> {
  for (let i = 0; i < MAX_CAS_TRIES; i++) {
    const cur = await store.read();
    const hwm = await store.highWaterMark();
    if (staleCheck(keyOf(next), cur === null ? null : keyOf(cur)) || staleCheck(keyOf(next), hwm)) {
      return { kind: 'stale' };
    }
    const pointer: Pointer = { ...next, commit_seq: (cur?.commit_seq ?? 0) + 1 };
    try {
      const r = await store.compareAndSet(
        cur === null ? { absent: true } : { commit_seq: cur.commit_seq },
        pointer,
        proof,
      );
      if (r.ok) return { kind: 'ok', pointer };
    } catch (e) {
      if (isKwError(e, 'E_STALE_REJECTED')) return { kind: 'stale' };
      throw e;
    }
  }
  return { kind: 'exhausted' };
}

/**
 * 线性化点之后的任何失败(⑤⑥、回读、build_close、返回途中)一律对外表达为 committed_unconfirmed,
 * 禁止返回「失败且指针不变」(§11.4)。Publisher 里所有线性化点之后的失败都经过这一个函数。
 */
export function afterCommitPoint(releaseId: string, _cause: unknown): PublishOutcome {
  // MUTATION-ANCHOR: M-COMMIT-UNKNOWN
  void _cause;
  return { kind: 'committed_unconfirmed', release_id: releaseId };
}
