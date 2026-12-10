import { readSmallFile } from '../fs/util.js';
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import { FsNotFoundError } from '../ports/fs.js';
import { isSafeId } from './layout.js';
import type { Layout } from './layout.js';
import { lastDoneOf, parseJournal, parsePointer, pendingOf, tupleEq } from './journal.js';
import type { Journal } from './journal.js';
import { cmpKey, keyOf, maxKey } from './order.js';
import type { JournalRow, Key, Pointer } from './types.js';

const corrupt = (reason: string): KwError => new KwError('E_STORE_CORRUPT', { reason });

export async function readPointer(fs: FsPort, l: Layout): Promise<Pointer | null> {
  let bytes: Uint8Array | null;
  try {
    bytes = await readSmallFile(fs, l.current);
  } catch {
    throw corrupt('pointer_not_regular');
  }
  return bytes === null ? null : parsePointer(bytes);
}

export type PointerRelease = 'ok' | 'missing' | 'mismatch';

export type StoreState = {
  pointer: Pointer | null;
  journal: Journal;
  lastDone: JournalRow | null;
  pending: JournalRow | null;
  /** max(journal.done 高水位, current)。 */
  hwm: Key | null;
  /** current 指向的版本目录核对结果(`checkRelease` 时才算)。 */
  pointerRelease: PointerRelease | null;
};

/** 版本清单的轻量核对:RELEASE.json 存在且其 release_sha256 字段与指针一致(完整校验在 VERIFIED / ReleaseReader)。 */
async function checkPointerRelease(fs: FsPort, l: Layout, p: Pointer): Promise<PointerRelease> {
  if (!isSafeId(p.release_id)) return 'mismatch';
  let bytes: Uint8Array | null;
  try {
    bytes = await readSmallFile(fs, `${l.release(p.release_id)}/RELEASE.json`);
  } catch (e) {
    if (e instanceof FsNotFoundError) return 'missing';
    return 'mismatch';
  }
  if (bytes === null) return 'missing';
  try {
    const j = JSON.parse(new TextDecoder().decode(bytes)) as { release_sha256?: unknown };
    return j.release_sha256 === p.release_sha256 ? 'ok' : 'mismatch';
  } catch {
    return 'mismatch';
  }
}

export async function loadState(
  fs: FsPort,
  l: Layout,
  opts: { checkRelease: boolean },
): Promise<StoreState> {
  const pointer = await readPointer(fs, l);
  let jb: Uint8Array | null;
  try {
    jb = await readSmallFile(fs, l.journal);
  } catch {
    throw corrupt('journal_not_regular');
  }
  const journal = parseJournal(jb);
  const lastDone = lastDoneOf(journal.rows);
  const pending = pendingOf(journal.rows);
  const hwm = maxKey(
    lastDone === null ? null : keyOf(lastDone),
    pointer === null ? null : keyOf(pointer),
  );
  const pointerRelease =
    opts.checkRelease && pointer !== null ? await checkPointerRelease(fs, l, pointer) : null;
  return { pointer, journal, lastDone, pending, hwm, pointerRelease };
}

/**
 * 存储一致性(§11.5 X1 / X2;§11.4 原子前置条件):`current` 缺失但 journal 有 done、current 与 journal 不符且不是 C3、
 * 指向的版本缺失 / 清单不符、current 的提交序小于高水位 -> E_STORE_CORRUPT(不自动修复,不当首次创建)。
 * repair 与 compareAndSet 锁内共用这一个函数。
 */
export function assertConsistent(
  st: StoreState,
  opts: { allowPending: boolean; checkRelease: boolean },
): void {
  // MUTATION-ANCHOR: M-STORE-CORRUPT
  // pending 先于「指针缺失」判定:首次发布中途崩溃(无指针、只有 intent)在 compareAndSet 里同样不得放行
  if (st.pending !== null && !opts.allowPending) throw corrupt('journal_pending');
  if (st.pointer === null) {
    if (st.lastDone !== null) throw corrupt('pointer_missing_with_history');
    return;
  }
  const viaPending = st.pending !== null && tupleEq(st.pointer, st.pending);
  const expected = viaPending ? st.pending : st.lastDone;
  if (expected === null || !tupleEq(st.pointer, expected))
    throw corrupt('pointer_journal_mismatch');
  if (st.lastDone !== null && cmpKey(st.pointer, st.lastDone) < 0)
    throw corrupt('pointer_below_hwm');
  if (opts.checkRelease && st.pointerRelease !== 'ok')
    throw corrupt(`release_${st.pointerRelease ?? 'unchecked'}`);
}
