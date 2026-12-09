import { mkdirs, writeNewFile } from '../fs/util.js';
import { checkLinks } from '../render/check.js';
import { verifySnapshot } from '../source/snapshot.js';
import { KwError } from '../ports/errors.js';
import type { KwErrorCode } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import { FsNotFoundError } from '../ports/fs.js';
import { canonicalJson, utf8 } from '../util/hash.js';
import { afterCommitPoint, commitLoop } from './commit.js';
import { isSafeId, layout } from './layout.js';
import type { Layout } from './layout.js';
import { inspectStore, repairLocked } from './recover.js';
import type { RecoverEnv } from './recover.js';
import { assertSameFs } from './samefs.js';
import { acquireStoreLock, createLocalPointerStore } from './store.js';
import { removeTree } from './tmp.js';
import type {
  Inspector,
  Pointer,
  PointerStore,
  PublishBudget,
  PublishOutcome,
  PublishRequest,
  Publisher,
  RepairReport,
  StoreEnv,
} from './types.js';
import { PostLinearizationError } from './types.js';
import { checkRendered, sealReadOnly, verifyPrefix } from './verify.js';

export type PublisherDeps = StoreEnv & {
  fs: FsPort;
  root: string;
  budget: PublishBudget;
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

function codeOf(e: unknown): KwErrorCode {
  return e instanceof KwError ? e.code : 'E_INTERNAL';
}

export function createInspector(d: StoreEnv & { fs: FsPort; root: string }): Inspector {
  return { inspect: () => inspectStore(d) };
}

export function createPublisher(d: PublisherDeps): Publisher {
  const l: Layout = layout(d.root);
  const renv: RecoverEnv = d;
  const store = d.store ?? createLocalPointerStore(d);

  async function repair(): Promise<RepairReport> {
    await mkdirs(d.fs, l.root);
    const lock = await acquireStoreLock(d);
    try {
      return await repairLocked(renv);
    } finally {
      await lock.release();
    }
  }

  async function precheck(req: PublishRequest): Promise<void> {
    const rel = req.rendered.release;
    if (!isSafeId(rel.release_id))
      throw new KwError('E_RENDER_INCONSISTENT', { reason: 'release_id' });
    // ① 快照闸(T2.3 / T2.5:未封存 / 多文件 / 清单不符在发布入口同样被拒)
    const manifest = await verifySnapshot(req.snapshotDir, d.fs);
    if (manifest.snapshot_id !== rel.snapshot_id || manifest.generation !== rel.generation) {
      throw new KwError('E_SNAPSHOT_MISMATCH', { reason: 'release_vs_snapshot' });
    }
    // ② 否决发布:由 Publisher 自己调用 verdict(不信任调用方传入的结论)
    const v = await d.budget.verdict(req.buildId);
    if (!v.ok)
      throw new KwError('E_BUDGET_VETO', { violations: v.violations.map((x) => x.code).join(',') });
    // ③ 构建报告无「不完整」标记
    if (req.incomplete) throw new KwError('E_BUILD_INCOMPLETE');
    // ④ 渲染产物自洽
    checkRendered(req.rendered);
    // ⑤ 链接核对(对最终页面文本重新解析)
    const pages = new Map<string, string>();
    for (const f of req.rendered.files)
      if (f.path.endsWith('.md')) pages.set(f.path, new TextDecoder().decode(f.bytes));
    checkLinks(pages);
    // ⑥ storage 用途审批:local 豁免;其余本块不可用
    if (req.backend !== 'local')
      throw new KwError('E_BACKEND_UNAVAILABLE', { backend: req.backend });
    // ⑦ repair() 已完成(§11.5)
    await repair();
  }

  async function stage(
    req: PublishRequest,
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
    for (const f of [...req.rendered.files].sort((a, b) => (a.path < b.path ? -1 : 1))) {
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

  async function publish(req: PublishRequest): Promise<PublishOutcome> {
    const rel = req.rendered.release;
    const id = rel.release_id;
    const st: { tmp: string | null; owner: string | null; moved: boolean } = {
      tmp: null,
      owner: null,
      moved: false,
    };
    const abort = async (e: unknown): Promise<PublishOutcome> => {
      const code = codeOf(e);
      if (st.tmp !== null) {
        const t = st.tmp;
        await best(() => removeTree(d.fs, t));
      }
      if (st.owner !== null) {
        const o = st.owner;
        await best(() => d.fs.unlink(o));
      }
      await best(() =>
        d.budget.closeBuild(req.buildId, code === 'E_BUDGET_VETO' ? 'vetoed' : 'failed'),
      );
      return { kind: 'aborted', release_id: id, code };
    };
    try {
      await precheck(req);
      await stage(req, st);
    } catch (e) {
      return abort(e);
    }

    // PREFIX_WRITTEN:持锁,绝不覆盖已存在的版本目录
    const dst = l.release(id);
    try {
      const lock = await acquireStoreLock(d);
      try {
        if (await exists(d.fs, dst)) throw new KwError('E_RELEASE_EXISTS', { release_id: id });
        await d.fs.rename(st.tmp as string, dst);
        st.tmp = null;
        st.moved = true;
        await d.fs.fsyncDir(l.releases);
        await d.fs.fsyncDir(l.root);
      } finally {
        await best(() => lock.release());
      }
      if (st.owner !== null) await best(() => d.fs.unlink(st.owner as string));
      st.owner = null;
    } catch (e) {
      return abort(e);
    }

    // VERIFIED:从磁盘重读,通过后才设只读并有资格被指向
    let proof;
    try {
      proof = await verifyPrefix(d.fs, dst, rel);
      await sealReadOnly(d.fs, dst);
    } catch (e) {
      await best(() => d.fs.rename(dst, `${l.releases}/.quarantine-${id}-${d.newNonce()}`));
      return abort(e);
    }

    // COMMITTING
    let pointer: Pointer;
    try {
      const r = await commitLoop(
        store,
        {
          v: 1,
          release_id: id,
          generation: rel.generation,
          revision: rel.revision,
          release_sha256: rel.release_sha256,
        },
        proof,
      );
      if (r.kind === 'stale') {
        await best(() => d.budget.closeBuild(req.buildId, 'failed'));
        return { kind: 'rejected_stale', release_id: id, code: 'E_STALE_REJECTED' };
      }
      if (r.kind === 'exhausted') throw new KwError('E_CAS_EXHAUSTED');
      pointer = r.pointer;
    } catch (e) {
      if (e instanceof PostLinearizationError) return afterCommitPoint(id, e.cause);
      return abort(e);
    }

    // COMMITTED:此后任何失败都是 committed_unconfirmed
    try {
      const back = await store.read();
      if (back === null || back.commit_seq < pointer.commit_seq) throw new Error('readback');
      if (back.commit_seq === pointer.commit_seq && canonicalJson(back) !== canonicalJson(pointer))
        throw new Error('readback');
      await d.budget.closeBuild(req.buildId, 'published');
    } catch (e) {
      return afterCommitPoint(id, e);
    }
    return { kind: 'committed', release_id: id, pointer };
  }

  return { publish, repair };
}
