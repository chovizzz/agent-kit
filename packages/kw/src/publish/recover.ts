import { readSmallFile, writeNewFile } from '../fs/util.js';
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import { FsExistsError, FsNotFoundError } from '../ports/fs.js';
import { bytesEqual } from '../util/bytes.js';
import { utf8 } from '../util/hash.js';
import { appendRow, readJournal, tupleEq } from './journal.js';
import { layout } from './layout.js';
import type { Layout } from './layout.js';
import { assertConsistent, loadState } from './state.js';
import type { StoreState } from './state.js';
import { classifyTmp, removeTree } from './tmp.js';
import type { InspectReport, JournalRow, RepairReport, StoreEnv } from './types.js';

export type RecoverEnv = StoreEnv & { fs: FsPort; root: string };

const dec = new TextDecoder();

/** C5:撕裂行复制到 `journal.jsonl.torn-<ts>`(同内容已存在则复用),再 ftruncate 到最后完整行末;可重入。 */
async function healTornJournal(env: RecoverEnv, l: Layout): Promise<boolean> {
  const j = await readJournal(env.fs, l.journal);
  const tornBytes = j.tornBytes ?? utf8(j.torn);
  if (tornBytes.length === 0) return false;
  const dh = await env.fs.opendir(l.root);
  let names: string[];
  try {
    names = (await dh.readdir())
      .map((e) => e.name)
      .filter((n) => n.startsWith('journal.jsonl.torn-'));
  } finally {
    await dh.close();
  }
  let have: string | null = null;
  for (const n of names) {
    const b = await readSmallFile(env.fs, `${l.root}/${n}`);
    if (b !== null && bytesEqual(b, tornBytes)) have = n;
  }
  if (have !== null) {
    // 复用备份:不假定上轮已落盘,先 fsync 备份文件与目录项
    const bf = await env.fs.open(`${l.root}/${have}`, 'append');
    try {
      await env.fs.fsync(bf);
    } finally {
      await env.fs.close(bf);
    }
    await env.fs.fsyncDir(l.root);
  } else {
    const stamp = env.clock.now().toISOString().replace(/[-:.]/g, '');
    for (let i = 0; ; i++) {
      try {
        await writeNewFile(
          env.fs,
          `${l.root}/journal.jsonl.torn-${stamp}${i === 0 ? '' : `-${i}`}`,
          tornBytes,
        );
        break;
      } catch (e) {
        if (!(e instanceof FsExistsError)) throw e;
      }
    }
    await env.fs.fsyncDir(l.root);
  }
  const fd = await env.fs.open(l.journal, 'append');
  try {
    await env.fs.ftruncate(fd, j.goodBytes);
    await env.fs.fsync(fd);
  } finally {
    await env.fs.close(fd);
  }
  return true;
}

/**
 * C2 / C3:journal 末条 intent 无 done / abort。
 *  - current 的整组元组等于 intent -> 追加 done(C3);
 *  - current.release_id ≠ intent.release_id -> 追加 abort(C2);
 *  - 其余(同 release_id 但字段不符)-> E_STORE_CORRUPT,不按 release_id 猜。
 */
export async function resolveIntent(
  env: RecoverEnv,
  l: Layout,
  st: StoreState,
): Promise<'none' | 'done' | 'abort'> {
  // MUTATION-ANCHOR: M-RECOVER
  const p = st.pending;
  if (p === null) return 'none';
  let t: 'done' | 'abort';
  if (st.pointer !== null && tupleEq(st.pointer, p)) t = 'done';
  else if (st.pointer === null || st.pointer.release_id !== p.release_id) t = 'abort';
  else throw new KwError('E_STORE_CORRUPT', { reason: 'intent_partial_match' });
  const row: JournalRow = { ...p, t };
  // C3(KW1h #11):done 之前先 fsync current 的目录项,与正常提交的 ⑤→⑥ 同序;fsync 失败则不写 done
  // MUTATION-ANCHOR: M-C3-FSYNC-ORDER
  if (t === 'done') await env.fs.fsyncDir(env.root);
  await appendRow(env.fs, l.root, l.journal, row);
  return t;
}

/** 持 S/.lock 调用:store 的 compareAndSet 与 repair() 共用(崩溃持有者被回收后,先收拾它的残局)。 */
export async function repairLocked(env: RecoverEnv): Promise<RepairReport> {
  const l = layout(env.root);
  const torn = await healTornJournal(env, l);
  const st = await loadState(env.fs, l, { checkRelease: true });
  assertConsistent(st, { allowPending: true, checkRelease: true });
  const intent = await resolveIntent(env, l, st);
  const { items, currentTmps } = await classifyTmp(env.fs, l, env);
  for (const n of currentTmps) await env.fs.unlink(`${l.root}/${n}`);
  const removed: string[] = [];
  for (const it of items) {
    if (it.cls !== 'dead') continue;
    await removeTree(env.fs, `${l.root}/${it.name}`);
    removed.push(it.name);
  }
  if (torn || intent !== 'none' || currentTmps.length > 0 || removed.length > 0)
    await env.fs.fsyncDir(l.root);
  return {
    torn_journal_moved: torn,
    intent_resolved: intent,
    current_tmp_removed: currentTmps.length,
    tmp_removed: removed,
  };
}

async function listDir(fs: FsPort, p: string): Promise<string[]> {
  let dh;
  try {
    dh = await fs.opendir(p);
  } catch (e) {
    if (e instanceof FsNotFoundError) return [];
    throw e;
  }
  try {
    return (await dh.readdir()).map((e) => e.name).sort();
  } finally {
    await dh.close();
  }
}

/** 只读检查(§11.5):不持锁、不写任何东西。损坏不抛,以 status=corrupt 报告。 */
export async function inspectStore(env: RecoverEnv): Promise<InspectReport> {
  const l = layout(env.root);
  const base: InspectReport = {
    status: 'ok',
    current: null,
    pending: 'none',
    torn_journal: false,
    orphan_releases: [],
    quarantined: [],
    tmp: [],
    stale_lock: false,
    lock_unclassified: false,
  };
  try {
    const st = await loadState(env.fs, l, { checkRelease: true });
    base.current = st.pointer;
    base.torn_journal = st.journal.torn !== '';
    if (st.pending !== null)
      base.pending = st.pointer !== null && tupleEq(st.pointer, st.pending) ? 'c3' : 'c2';
    assertConsistent(st, { allowPending: true, checkRelease: true });
    const committed = new Set<string>(
      st.journal.rows.filter((r) => r.t === 'done').map((r) => r.release_id),
    );
    if (st.pointer !== null) committed.add(st.pointer.release_id);
    const rel = await listDir(env.fs, l.releases);
    base.quarantined = rel.filter((n) => n.startsWith('.quarantine-'));
    base.orphan_releases = rel.filter((n) => !n.startsWith('.') && !committed.has(n));
  } catch (e) {
    if (e instanceof KwError && e.code === 'E_STORE_CORRUPT') {
      base.status = 'corrupt';
      base.corrupt_reason = String(e.detail['reason'] ?? '');
    } else throw e;
  }
  try {
    const { items } = await classifyTmp(env.fs, l, env);
    base.tmp = items.map((i) => ({ name: i.name, cls: i.cls }));
  } catch (e) {
    if (!(e instanceof FsNotFoundError)) throw e;
  }
  try {
    const b = await readSmallFile(env.fs, l.lock);
    if (b !== null) {
      try {
        const o = JSON.parse(dec.decode(b)) as { pid?: unknown; host?: unknown };
        if (typeof o.pid === 'number' && typeof o.host === 'string') {
          base.stale_lock = o.host === env.host && !env.isPidAlive(o.pid);
        } else base.lock_unclassified = true;
      } catch {
        base.lock_unclassified = true;
      }
    }
  } catch {
    base.lock_unclassified = true;
  }
  return base;
}
