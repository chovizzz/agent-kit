/**
 * `PublishTarget` 的 `local` 实现:本地文件系统上的暂存、rename、重读核验、只读封存与指针 CAS。
 * 操作次序与抽取前逐一相同(崩溃恢复与故障注入都以此次序为准)。
 */
import { mkdirs, writeNewFile } from '../fs/util.js';
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import { FsNotFoundError } from '../ports/fs.js';
import type { PublishTarget } from '../ports/remote.js';
import type { RenderedRelease } from '../render/types.js';
import { canonicalJson, utf8 } from '../util/hash.js';
import { conditionalPointerOf } from './commit.js';
import { layout } from './layout.js';
import type { Layout } from './layout.js';
import { repairLocked } from './recover.js';
import type { RecoverEnv } from './recover.js';
import { assertSameFs } from './samefs.js';
import { acquireStoreLock, createLocalPointerStore } from './store.js';
import { removeTree } from './tmp.js';
import type { PointerStore, RepairReport, StoreEnv } from './types.js';
import { sealReadOnly, verifyPrefix } from './verify.js';

export type LocalTargetDeps = StoreEnv & {
  fs: FsPort;
  root: string;
  /** 测试注入点(包装 / 交错用);缺省为 LocalPointerStore。 */
  store?: PointerStore;
};

async function best(f: () => Promise<unknown>): Promise<void> {
  try {
    await f();
  } catch {
    /* 清理失败不掩盖原错误 */
  }
}

async function exists(fs: FsPort, p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch (e) {
    if (e instanceof FsNotFoundError) return false;
    throw e;
  }
}

export function createLocalPublishTarget(d: LocalTargetDeps): PublishTarget<RepairReport> {
  const l: Layout = layout(d.root);
  const renv: RecoverEnv = d;
  const store = d.store ?? createLocalPointerStore(d);
  /** 本实例 writePrefix 成功落位、尚未核验过的版本:只有它们可核验(核验失败会把目录挪去隔离)。 */
  const unverified = new Set<string>();

  async function stage(
    release: RenderedRelease,
    st: { tmp: string | null; owner: string | null },
  ): Promise<void> {
    await mkdirs(d.fs, l.releases);
    const nonce = d.newNonce();
    const tmp = `${l.root}/.tmp-${nonce}`;
    const owner = `${tmp}.owner`;
    const ownerTmp = `${l.root}/.ownertmp-${nonce}`;
    // owner 先于暂存目录创建,用 link 原子出现(内容完整才可见)
    await writeNewFile(
      d.fs,
      ownerTmp,
      utf8(canonicalJson({ pid: d.pid, host: d.host, ts: d.clock.now().toISOString() })),
    );
    st.owner = owner;
    await d.fs.link(ownerTmp, owner);
    await d.fs.unlink(ownerTmp);
    await d.fs.mkdir(tmp, 0o700);
    st.tmp = tmp;
    await assertSameFs(d.fs, [l.root, l.releases, tmp]);
    const dirs = new Set<string>();
    for (const f of [...release.files].sort((a, b) => (a.path < b.path ? -1 : 1))) {
      const parts = f.path.split('/');
      for (let i = 1; i < parts.length; i++) {
        const dir = parts.slice(0, i).join('/');
        if (dirs.has(dir)) continue;
        await d.fs.mkdir(`${tmp}/${dir}`, 0o700);
        dirs.add(dir);
      }
      await writeNewFile(d.fs, `${tmp}/${f.path}`, f.bytes);
    }
    const order = [...dirs].sort((a, b) => b.split('/').length - a.split('/').length);
    for (const dir of order) await d.fs.fsyncDir(`${tmp}/${dir}`);
    await d.fs.fsyncDir(tmp);
  }

  return {
    pointer: conditionalPointerOf(store),

    async repair() {
      await mkdirs(d.fs, l.root);
      const lock = await acquireStoreLock(d);
      try {
        return { diagnostics: await repairLocked(renv) };
      } finally {
        await lock.release();
      }
    },

    async writePrefix(release) {
      const id = release.release.release_id;
      const st: { tmp: string | null; owner: string | null } = { tmp: null, owner: null };
      try {
        await stage(release, st);
        // PREFIX_WRITTEN:持锁,绝不覆盖已存在的版本目录
        const dst = l.release(id);
        const lock = await acquireStoreLock(d);
        try {
          // MUTATION-ANCHOR: M-RS-PREFIX-NOCLOBBER
          if (await exists(d.fs, dst)) throw new KwError('E_RELEASE_EXISTS', { release_id: id });
          await d.fs.rename(st.tmp as string, dst);
          st.tmp = null;
          await d.fs.fsyncDir(l.releases);
          await d.fs.fsyncDir(l.root);
        } finally {
          await best(() => lock.release());
        }
        if (st.owner !== null) await best(() => d.fs.unlink(st.owner as string));
        unverified.add(id);
      } catch (e) {
        if (st.tmp !== null) {
          const t = st.tmp;
          await best(() => removeTree(d.fs, t));
        }
        if (st.owner !== null) {
          const o = st.owner;
          await best(() => d.fs.unlink(o));
        }
        throw e;
      }
    },

    // VERIFIED:从磁盘重读,通过后才设只读并有资格被指向
    async verify(releaseId, expected) {
      // 别人写的 / 已核验过的版本(可能已提交、正被指针指向)一律不碰
      // MUTATION-ANCHOR: M-PORT-VERIFY-OWN
      if (!unverified.delete(releaseId))
        throw new KwError('E_INTERNAL', { reason: 'verify_without_write' });
      const dst = l.release(releaseId);
      try {
        const proof = await verifyPrefix(d.fs, dst, expected);
        await sealReadOnly(d.fs, dst);
        return proof;
      } catch (e) {
        await best(() =>
          d.fs.rename(dst, `${l.releases}/.quarantine-${releaseId}-${d.newNonce()}`),
        );
        throw e;
      }
    },
  };
}
