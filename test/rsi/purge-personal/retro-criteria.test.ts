/**
 * D3a 第 12 轮(W0-33 第 9 条):闭集判据的补充用例——reflog-only 的消息含 F 标识的提交、commit OID 在判据 c 里不适用共享豁免与类型封口、
 * 判据 b 看见目录 / 空子树条目、discover 沿用旧一代 content_sha256、因删除而变空的父目录仍消失。
 */
import { describe, expect, it } from 'vitest';
import { openPersonalRepo } from '../../../src/rsi/personal/commit.js';
import {
  checkCriteria,
  discover,
  PurgeHistoryError,
  takeSnapshot,
} from '../../../src/rsi/personal/purge-git.js';
import type { ClosedGit } from '../../../src/rsi/personal/repo-check.js';
import {
  READ_OPTS,
  git,
  gitRaw,
  makeWorld,
  repoDeps,
  slowTests,
  withLock,
  writeUserFile,
  type World,
} from '../personal/repo-helpers.js';
import {
  BAD_RUN,
  SHA_X,
  X,
  commitFiles,
  drive,
  objectExists,
  realPort,
  seedHistory,
  tipOf,
} from './git-fixture.js';
import { EMPTY_TREE, commitWithRootEntries, resetAndSync, syncBaseline } from './retro-fixture.js';

slowTests();

async function withGit<T>(w: World, fn: (g: ClosedGit) => T): Promise<T> {
  return withLock(w, async (locks) => {
    const o = await openPersonalRepo(repoDeps(w), locks, READ_OPTS);
    if (o.kind !== 'ready') throw new Error(`应为 ready:${o.kind}`);
    return fn(o.ctx.git);
  });
}

describe('R5 前补扫:reflog-only 的消息含 F 标识的提交', () => {
  it('reflog_only_marker_commit_kept_by_keep_pack_is_gc_incomplete:改写之后只被 reflog 持有、消息含 F 的 id 的提交被 .keep pack 留住 → 并入 F(换代),物理仍在 → gc_incomplete', async () => {
    const w = await makeWorld('rc-mk-');
    await seedHistory(w);
    const port = realPort(w);
    const rw = await drive(port, null, [BAD_RUN], 'rewritten');
    const target = (rw.rec as { target_tip: string }).target_tip;
    const d = await commitFiles(w, [{ path: 'rules/note.md', content: 'n\n' }], {
      message: `mention ${X}`,
    });
    await resetAndSync(w, target); // d 此后只剩 reflog 引用
    const packed = gitRaw(w, ['pack-objects', `${w.h.repoDir}/.git/objects/pack/pack`], {
      input: `${d}\n`,
    });
    expect(packed.status, '前提').toBe(0);
    await writeUserFile(w, `.git/objects/pack/pack-${packed.stdout.trim()}.keep`, '');
    const out = await drive(port, rw.rec);
    expect(objectExists(w, d), '前提:该提交仍在 .keep pack 里').toBe(true);
    expect(out.stay?.code).toBe('gc_incomplete');
  });
});

describe('判据 c 对 commit OID / 判据 b 对目录条目', () => {
  it('commit_oid_reachable_is_reintroduced_object_not_shared:F.oids 里的 commit OID 仍可达 → reintroduced(object)(可修复,无 unrepairable 标记),不进共享分类', async () => {
    const w = await makeWorld('rc-co-');
    const { c2 } = await seedHistory(w);
    const F = { ids: [], paths: [], oids: [c2], shas: [] };
    const r = await withGit(w, (g) => checkCriteria(g, takeSnapshot(g), F, []));
    expect(r).toEqual({ kind: 'reintroduced', why: 'object' });
  });

  it('alias_less_non_commit_oid_is_unclassifiable:F.oids 里既无路径别名又不是 commit(这里是根 tree)→ history_unclassifiable,不猜', async () => {
    const w = await makeWorld('rc-nt-');
    await seedHistory(w);
    const tree = git(w, ['rev-parse', 'HEAD^{tree}']);
    let err: unknown = null;
    try {
      await withGit(w, (g) =>
        checkCriteria(g, takeSnapshot(g), { ids: [], paths: [], oids: [tree], shas: [] }, []),
      );
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PurgeHistoryError);
    expect((err as PurgeHistoryError).code).toBe('history_unclassifiable');
  });

  it('criteria_b_sees_empty_tree_on_frozen_path:改写之后后继提交把冻结路径写成空子树 → reintroduced(path)', async () => {
    const w = await makeWorld('rc-bt-');
    await seedHistory(w);
    const F = await withGit(w, (g) => discover(g, [tipOf(w)], [BAD_RUN]).frozen);
    const fin = await drive(realPort(w), null);
    expect(fin.rec?.state, '前提').toBe('cleaned');
    const empty = EMPTY_TREE(w);
    const pit = git(w, ['mktree'], { input: `040000 tree ${empty}\t${X}.md\n` });
    const d = commitWithRootEntries(w, tipOf(w), [`040000 tree ${pit}\tpitfalls`], 'again empty');
    await resetAndSync(w, d);
    const r = await withGit(w, (g) => checkCriteria(g, takeSnapshot(g), F, [BAD_RUN]));
    expect(r).toMatchObject({ kind: 'reintroduced', why: 'path' });
  });
});

describe('discover 沿用旧一代的 content_sha256;变空的父目录仍消失', () => {
  it('discover_keeps_prior_shas_for_marker_commits:记录已被改写移除后,消息只含旧 sha 的后继提交仍被识别(并入 oids)', async () => {
    const w = await makeWorld('rc-sh-');
    await seedHistory(w);
    const fin = await drive(realPort(w), null);
    expect(fin.rec?.state, '前提').toBe('cleaned');
    const d = await commitFiles(w, [{ path: 'rules/note.md', content: 'n\n' }], {
      message: `note ${SHA_X}`,
    });
    const kept = await withGit(
      w,
      (g) => discover(g, [tipOf(w)], [BAD_RUN], { ids: [X], paths: [], shas: [SHA_X] }).frozen,
    );
    expect(kept.oids).toContain(d);
    const lost = await withGit(
      w,
      (g) => discover(g, [tipOf(w)], [BAD_RUN], { ids: [X], paths: [] }).frozen,
    );
    expect(lost.oids, '没有旧 sha 就认不出这个提交(对照)').not.toContain(d);
  });

  it('emptied_parent_dir_still_vanishes:因删除 F 路径而变空的父目录改写后消失(区别于原本就是空树的条目)', async () => {
    const w = await makeWorld('rc-ep-');
    await seedHistory(w);
    await commitFiles(w, [{ path: `pitfalls/${X}.md`, content: 'P\n' }], { message: 'add pit' });
    await commitFiles(w, [{ path: 'rules/after.md', content: 'after\n' }]);
    await syncBaseline(w);
    const fin = await drive(realPort(w), null);
    expect(fin.rec?.state).toBe('cleaned');
    const c = git(w, ['log', '--format=%H', '--grep=add pit', 'refs/heads/rsi']);
    expect(c, '前提:该提交仍在').not.toBe('');
    expect(git(w, ['ls-tree', c, 'pitfalls'])).toBe('');
  });

  it('lifecycle_subtree_entry_unclassifiable:lifecycle/ 下出现(空)子树条目 → 扫描 history_unclassifiable(fail-closed)', async () => {
    const w = await makeWorld('rc-lt-');
    await seedHistory(w);
    const empty = EMPTY_TREE(w);
    const lc = git(w, ['rev-parse', `${tipOf(w)}:lifecycle`]);
    const ents = git(w, ['ls-tree', lc]);
    const lcTree = git(w, ['mktree'], { input: `${ents}\n040000 tree ${empty}\tsub\n` });
    const rootEnts = git(w, ['ls-tree', tipOf(w)])
      .split('\n')
      .filter((l) => !l.endsWith('\tlifecycle'));
    const root = git(w, ['mktree'], {
      input: `${rootEnts.join('\n')}\n040000 tree ${lcTree}\tlifecycle\n`,
    });
    const d = git(w, ['commit-tree', root, '-p', tipOf(w), '-m', 'lifecycle subtree']);
    await resetAndSync(w, d);
    let err: unknown = null;
    try {
      await withGit(w, (g) => discover(g, [tipOf(w)], [BAD_RUN]));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PurgeHistoryError);
    expect((err as PurgeHistoryError).code).toBe('history_unclassifiable');
  });
});
