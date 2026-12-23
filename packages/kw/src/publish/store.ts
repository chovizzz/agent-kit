import { acquireOwnedLock } from '../lock/owned-lock.js';
import type { LockHandle } from '../lock/owned-lock.js';
import { writeNewFile } from '../fs/util.js';
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import { FsExistsError } from '../ports/fs.js';
import { appendRow, pointerBytes } from './journal.js';
import { layout } from './layout.js';
import type { Layout } from './layout.js';
import { keyOf, maxKey, staleCheck } from './order.js';
import { repairLocked } from './recover.js';
import type { RecoverEnv } from './recover.js';
import { assertConsistent, checkReleaseTuple, loadState, readPointer } from './state.js';
import type {
  CasResult,
  Expect,
  JournalRow,
  Key,
  Pointer,
  PointerStore,
  StoreEnv,
  VerifiedRelease,
} from './types.js';
import { PostLinearizationError } from './types.js';
import { proofMetaOf } from './verify.js';

export type StoreDeps = StoreEnv & { fs: FsPort; root: string };

/**
 * 取 S/.lock(§0 OwnedLock);超时 -> E_LOCK_TIMEOUT(退出码 7)。
 * 给了 `lockedCheck` 就在锁内先跑它:抛错则释放锁、抛原错误(此时调用方尚未写任何东西)。
 */
export async function acquireStoreLock(d: StoreDeps): Promise<LockHandle> {
  const lock = await lockOf(d);
  if (d.lockedCheck !== undefined) {
    try {
      await d.lockedCheck();
    } catch (e) {
      await lock.release().catch(() => undefined);
      throw e;
    }
  }
  return lock;
}

function lockOf(d: StoreDeps): Promise<LockHandle> {
  return acquireOwnedLock({
    fs: d.fs,
    clock: d.clock,
    path: layout(d.root).lock,
    host: d.host,
    pid: d.pid,
    timeoutMs: d.lockTimeoutMs ?? 60_000,
    isPidAlive: d.isPidAlive,
    sleep: d.sleep,
    newNonce: d.newNonce,
  });
}

/** CAS 的期望比较(§11.4 ①)。一个具名函数;删掉它就退化成无条件覆盖。 */
export function expectHolds(expect: Expect, actual: Pointer | null): boolean {
  // MUTATION-ANCHOR: M-UNCOND-CURRENT
  if ('absent' in expect) return actual === null;
  return actual !== null && actual.commit_seq === expect.commit_seq;
}

const isNat = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

function assertNextShape(
  next: Pointer,
  cur: Pointer | null | undefined,
  proof: VerifiedRelease,
  l: Layout,
): void {
  if (
    next.v !== 1 ||
    !isNat(next.generation) ||
    !isNat(next.revision) ||
    !/^[0-9a-f]{64}$/.test(next.release_sha256) ||
    (cur !== undefined && next.commit_seq !== (cur?.commit_seq ?? 0) + 1)
  ) {
    throw new KwError('E_INTERNAL', { reason: 'next_pointer_shape' });
  }
  // §11.4:next 指向的版本必须已通过 VERIFIED
  if (proof.release_id !== next.release_id || proof.release_sha256 !== next.release_sha256) {
    throw new KwError('E_INTERNAL', { reason: 'proof_mismatch' });
  }
  // KW1h #10:证明必须是 verifyPrefix 签发的,且绑定本存储根下 next 的版本目录与 (generation, revision)
  const meta = proofMetaOf(proof);
  if (meta === undefined) throw new KwError('E_INTERNAL', { reason: 'proof_unissued' });
  // MUTATION-ANCHOR: M-PROOF-BIND-DIR
  if (
    meta.dir !== l.release(next.release_id) ||
    meta.release_id !== next.release_id ||
    meta.release_sha256 !== next.release_sha256 ||
    meta.generation !== next.generation ||
    meta.revision !== next.revision
  ) {
    throw new KwError('E_INTERNAL', { reason: 'proof_unbound' });
  }
}

export function createLocalPointerStore(d: StoreDeps): PointerStore {
  const l: Layout = layout(d.root);
  const renv: RecoverEnv = d;

  return {
    async read(): Promise<Pointer | null> {
      return readPointer(d.fs, l);
    },

    async highWaterMark(): Promise<Key | null> {
      const st = await loadState(d.fs, l, { checkRelease: false });
      return st.hwm;
    },

    async compareAndSet(expect, next, proof): Promise<CasResult> {
      assertNextShape(next, undefined, proof, l); // 与存储状态无关的前置校验:不取锁、不碰盘
      const lock = await acquireStoreLock(d);
      const mark: { linearized: boolean; tmp: string | null } = { linearized: false, tmp: null };
      let result: CasResult;
      try {
        result = await (async (): Promise<CasResult> => {
          // 崩溃持有者被回收后先收拾残局(C2 / C3 / C5),再做原子前置条件检查
          await repairLocked(renv);
          const st = await loadState(d.fs, l, { checkRelease: true });
          assertConsistent(st, { allowPending: false, checkRelease: true });
          const cur = st.pointer;
          if (!expectHolds(expect, cur)) return { ok: false, actual: cur };
          assertNextShape(next, cur, proof, l);
          const floor = maxKey(cur === null ? null : keyOf(cur), st.hwm);
          if (staleCheck(keyOf(next), floor)) {
            throw new KwError('E_STALE_REJECTED', {
              generation: next.generation,
              revision: next.revision,
            });
          }
          // Q8:锁内对 next 的 RELEASE.json 复算一次(验证→提交窗口内被换走则拒绝,不写 intent)
          const nx = await checkReleaseTuple(d.fs, l, next);
          if (nx !== 'ok') throw new KwError('E_RELEASE_TAMPERED', { reason: `cas_release_${nx}` });
          const intent: JournalRow = { t: 'intent', ...rowTuple(next) };
          await appendRow(d.fs, l.root, l.journal, intent);
          const t = `${l.root}/current.tmp-${d.newNonce()}`;
          mark.tmp = t;
          await writeNewFile(d.fs, t, pointerBytes(next));
          await lock.assertHeld(); // 围栏:外部可见写入前复核
          if ('absent' in expect) {
            try {
              await d.fs.link(t, l.current);
              mark.linearized = true;
            } catch (e) {
              if (!(e instanceof FsExistsError)) throw e;
              await d.fs.unlink(t);
              mark.tmp = null;
              await appendRow(d.fs, l.root, l.journal, { ...intent, t: 'abort' });
              return { ok: false, actual: await readPointer(d.fs, l) };
            }
          } else {
            await d.fs.rename(t, l.current);
            mark.linearized = true;
          }
          return { ok: true };
        })();
      } catch (e) {
        // 线性化点之前的失败:current 字节不变;能清的现场尽量清,其余交给 repair
        await bestEffort(async () => {
          if (mark.tmp !== null) await d.fs.unlink(mark.tmp);
        });
        await bestEffort(() => lock.release());
        throw e;
      }
      if (!mark.linearized) {
        await lock.release();
        return result;
      }
      // 线性化点之后:任何失败都是 committed_unconfirmed(调用方按 PostLinearizationError 归类)
      try {
        if (mark.tmp !== null && 'absent' in expect) await d.fs.unlink(mark.tmp);
        await d.fs.fsyncDir(l.root);
        await appendRow(d.fs, l.root, l.journal, { t: 'done', ...rowTuple(next) });
        await lock.release();
      } catch (e) {
        await bestEffort(() => lock.release());
        throw new PostLinearizationError(e);
      }
      return result;
    },
  };
}

const rowTuple = (p: Pointer): Omit<JournalRow, 't'> => ({
  commit_seq: p.commit_seq,
  release_id: p.release_id,
  generation: p.generation,
  revision: p.revision,
  release_sha256: p.release_sha256,
});

async function bestEffort(f: () => Promise<void>): Promise<void> {
  try {
    await f();
  } catch {
    /* 清理失败不掩盖原错误 */
  }
}
