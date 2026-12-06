/**
 * D3a:R6 的根集合含 reflog 条目**两侧**(验收 1 中):`git log -g` 只显示条目的新侧,若某个含 F 的提交只出现在某条 reflog 的旧侧(`A → B` 里的 `A`),
 * 只收新侧的快照会漏掉它。真 git 造出这种状态:`rsi` 的 reflog 条目 `T → Z`、`Z → T`,再删掉前一条,`Z` 只剩在后一条的旧侧。
 */
import { describe, expect, it } from 'vitest';
import { openPersonalRepo } from '../../../src/rsi/personal/commit.js';
import {
  checkCriteria,
  discover,
  snapshotRecord,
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
  type World,
} from '../personal/repo-helpers.js';
import { BAD_RUN, X, drive, realPort, seedHistory, tipOf } from './git-fixture.js';

slowTests();

async function withGit<T>(w: World, fn: (g: ClosedGit) => T): Promise<T> {
  return withLock(w, async (locks) => {
    const o = await openPersonalRepo(repoDeps(w), locks, READ_OPTS);
    if (o.kind !== 'ready') throw new Error(`应为 ready:${o.kind}`);
    return fn(o.ctx.git);
  });
}

describe('R6 快照的根集合含 reflog 旧侧', () => {
  it('snapshot_roots_include_reflog_old_side:含 F 路径的提交 Z 只在某条 reflog 的旧侧 → roots 含 Z,判据报 reintroduced(path),roots 摘要随之变化', async () => {
    const w = await makeWorld('crs-old-');
    await seedHistory(w);
    const F = await withGit(
      w,
      (g) => discover(g, [git(w, ['rev-parse', 'refs/heads/rsi'])], [BAD_RUN]).frozen,
    );
    const fin = await drive(realPort(w), null);
    expect(fin.rec?.state).toBe('cleaned');
    const T = tipOf(w);
    const before = await withGit(w, (g) => takeSnapshot(g));
    expect(await withGit(w, (g) => checkCriteria(g, before, F, [BAD_RUN]))).toEqual({
      kind: 'ok',
      shared: [],
    });

    // Z:树里带回 F 的路径与 blob 的悬空提交
    const blob = git(w, ['hash-object', '-w', '--stdin'], { input: 'SECRET-CONTENT-OF-X\n' });
    const rules = git(w, ['mktree'], { input: `100644 blob ${blob}\t${X}.md\n` });
    const root = git(w, ['mktree'], { input: `040000 tree ${rules}\trules\n` });
    const Z = git(w, ['commit-tree', root, '-p', T, '-m', 'z']);
    git(w, ['update-ref', '--create-reflog', '-m', 'to-z', 'refs/heads/rsi', Z, T]);
    git(w, ['update-ref', '-m', 'back', 'refs/heads/rsi', T, Z]);
    git(w, ['reflog', 'delete', 'refs/heads/rsi@{1}']); // 删掉 `T → Z`,留下 `Z → T`
    git(w, ['reflog', 'delete', 'HEAD@{1}']);
    // 前提:`git log -g`(新侧视图)里没有 Z;reflog 两侧视图里有
    const newSide = git(w, ['log', '-g', '--format=%H', 'refs/heads/rsi', 'HEAD']);
    expect(newSide.split('\n')).not.toContain(Z);
    expect(git(w, ['rev-list', '--no-walk', '--reflog', T]).split('\n')).toContain(Z);
    expect(tipOf(w)).toBe(T);
    expect(
      gitRaw(w, ['for-each-ref'])
        .stdout.split('\n')
        .filter((x) => x !== ''),
    ).toHaveLength(1);

    const snap = await withGit(w, (g) => takeSnapshot(g));
    expect(snap.roots).toContain(Z);
    expect(snapshotRecord(snap).roots_sha256).not.toBe(snapshotRecord(before).roots_sha256);
    const c = await withGit(w, (g) => checkCriteria(g, snap, F, [BAD_RUN]));
    expect(c).toMatchObject({ kind: 'reintroduced', why: 'path' });
  });
});
