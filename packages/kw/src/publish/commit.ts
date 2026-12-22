import { KwError, isKwError } from '../ports/errors.js';
import type { CondToken, ConditionalPointer, Head } from '../ports/remote.js';
import { keyOf, staleCheck } from './order.js';
import type {
  Expect,
  Pointer,
  PointerStore,
  PublishOutcome,
  PublishRequest,
  VerifiedRelease,
} from './types.js';

export type CommitResult =
  | { kind: 'ok'; pointer: Pointer }
  | { kind: 'stale'; reason?: 'base_moved' | 'stale_key' }
  | { kind: 'exhausted' }
  | { kind: 'unknown' };

export const MAX_CAS_TRIES = 5;

/**
 * 条件令牌的实例私有登记(§20.14 第 1 条)。`mint` 发出冻结的空对象;`redeem` 只按对象身份查本登记,
 * 查不到(手造、展开复制、另一登记签发)-> `E_INTERNAL{reason:'cond_token'}`。一个条件指针实例一份登记。
 */
export function createCondTokens<T>(): { mint(v: T): CondToken; redeem(t: unknown): T } {
  const issued = new WeakMap<object, T>();
  return {
    mint(v) {
      const t = Object.freeze({});
      issued.set(t, v);
      return t as unknown as CondToken;
    },
    redeem(t) {
      const v = typeof t === 'object' && t !== null ? issued.get(t) : undefined;
      // MUTATION-ANCHOR: M-PORT-TOKEN-OWN
      if (v === undefined) throw new KwError('E_INTERNAL', { reason: 'cond_token' });
      return v;
    },
  };
}

/** `PointerStore` -> 条件指针端口:令牌背后是本次读到的 CAS 期望,只存在本实例登记里,适配层不留「上次读到的」状态。 */
export function conditionalPointerOf(store: PointerStore): ConditionalPointer {
  const tokens = createCondTokens<Expect>();
  return {
    async read() {
      const pointer = await store.read();
      // MUTATION-ANCHOR: M-PORT-TOKEN
      const expect: Expect =
        pointer === null ? { absent: true } : { commit_seq: pointer.commit_seq };
      return Object.freeze({ pointer, cond: tokens.mint(Object.freeze(expect)) });
    },
    highWater: () => store.highWaterMark(),
    async commit(head, next, proof) {
      const expect = tokens.redeem(head.cond);
      const r = await store.compareAndSet(expect, next, proof);
      return { fact: r.ok ? 'applied' : 'not_applied' };
    },
  };
}

/** 提交策略(§20.1):`reread_retry`(local)= `commitWithReread`;`base_bound` 由远端编排注入。 */
export type CommitStrategy<H extends Head = Head> = (
  target: ConditionalPointer<H>,
  next: Omit<Pointer, 'commit_seq'>,
  proof: VerifiedRelease,
  req: PublishRequest,
) => Promise<CommitResult>;

/**
 * 提交策略 `reread_retry`(§11.4,最多 5 次):读指针与高水位 -> 预检 -> 条件写;条件失败则重读重比(旧快照在此被拒)。
 * 预检与锁内复核共用 `staleCheck`(order.ts)。`PostLinearizationError` 不在此处理,向上抛给 Publisher 归类。
 */
export async function commitWithReread(
  target: ConditionalPointer,
  next: Omit<Pointer, 'commit_seq'>,
  proof: VerifiedRelease,
): Promise<CommitResult> {
  for (let i = 0; i < MAX_CAS_TRIES; i++) {
    const head = await target.read();
    const cur = head.pointer;
    const hwm = await target.highWater();
    if (staleCheck(keyOf(next), cur === null ? null : keyOf(cur)) || staleCheck(keyOf(next), hwm)) {
      return { kind: 'stale' };
    }
    const pointer: Pointer = { ...next, commit_seq: (cur?.commit_seq ?? 0) + 1 };
    try {
      const r = await target.commit(head, pointer, proof);
      if (r.fact === 'applied') return { kind: 'ok', pointer };
      // MUTATION-ANCHOR: M-PORT-UNKNOWN-NORETRY
      if (r.fact === 'unknown') return { kind: 'unknown' };
    } catch (e) {
      if (isKwError(e, 'E_STALE_REJECTED')) return { kind: 'stale' };
      throw e;
    }
  }
  return { kind: 'exhausted' };
}

/** 同上,直接作用在 `PointerStore` 上。 */
export function commitLoop(
  store: PointerStore,
  next: Omit<Pointer, 'commit_seq'>,
  proof: VerifiedRelease,
): Promise<CommitResult> {
  return commitWithReread(conditionalPointerOf(store), next, proof);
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
