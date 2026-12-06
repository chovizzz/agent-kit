/**
 * D3a 第 11 轮验收评审中「空子树」(先于修复写成的真 git 失败用例,修复后全绿;W0-33 第 9 条⑤):冻结空子树拒绝、无关空子树保留。
 */
import { describe, expect, it } from 'vitest';
import { openPersonalRepo } from '../../../src/rsi/personal/commit.js';
import { discover, PurgeHistoryError, rebuild } from '../../../src/rsi/personal/purge-git.js';
import type { ClosedGit } from '../../../src/rsi/personal/repo-check.js';
import {
  READ_OPTS,
  git,
  makeWorld,
  repoDeps,
  slowTests,
  withLock,
  type World,
} from '../personal/repo-helpers.js';
import {
  BAD_RUN,
  X,
  commitFiles,
  drive,
  realPort,
  refsOf,
  seedHistory,
  tipOf,
} from './git-fixture.js';
import { EMPTY_TREE, commitWithRootEntries, syncBaseline } from './retro-fixture.js';

slowTests();

async function withGit<T>(w: World, fn: (g: ClosedGit) => T): Promise<T> {
  return withLock(w, async (locks) => {
    const o = await openPersonalRepo(repoDeps(w), locks, READ_OPTS);
    if (o.kind !== 'ready') throw new Error(`应为 ready:${o.kind}`);
    return fn(o.ctx.git);
  });
}

describe('中:空 git 子树', () => {
  async function midHistoryWith(w: World, entry: (empty: string) => string, msg: string) {
    await seedHistory(w);
    const empty = EMPTY_TREE(w);
    const d = commitWithRootEntries(w, tipOf(w), [entry(empty)], msg);
    git(w, ['reset', '--hard', d]);
    await syncBaseline(w);
    await commitFiles(w, [{ path: 'rules/after.md', content: 'after\n' }]); // 压一个普通提交:tip 的树不再含空子树
    return d;
  }

  it('frozen_empty_subtree_rejected:空子树恰是冻结路径 → history_unclassifiable,refs 不动', async () => {
    const w = await makeWorld('rr-es1-');
    await seedHistory(w);
    const empty = EMPTY_TREE(w);
    const pit = git(w, ['mktree'], { input: `040000 tree ${empty}\t${X}.md\n` });
    const d = commitWithRootEntries(w, tipOf(w), [`040000 tree ${pit}\tpitfalls`], 'empty frozen');
    git(w, ['reset', '--hard', d]);
    await syncBaseline(w);
    await commitFiles(w, [{ path: 'rules/after.md', content: 'after\n' }]);
    expect(git(w, ['ls-tree', '-r', '-t', d]), '前提:冻结路径是一个空子树').toContain(
      `040000 tree ${empty}\tpitfalls/${X}.md`,
    );
    const before = refsOf(w);
    const out = await drive(realPort(w), null);
    expect(refsOf(w), '不得改写').toBe(before);
    expect(out.stay?.code).toBe('history_unclassifiable');
  });

  it('unrelated_empty_subtree_preserved:无关路径上的空子树改写后原样保留(逐提交)', async () => {
    const w = await makeWorld('rr-es2-');
    const d = await midHistoryWith(w, (e) => `040000 tree ${e}\temptydir`, 'keep empty subtree');
    const empty = EMPTY_TREE(w);
    expect(git(w, ['ls-tree', d, 'emptydir']), '前提').toBe(`040000 tree ${empty}\temptydir`);
    const out = await drive(realPort(w), null);
    expect(out.rec?.state, '前提:无关空子树不阻断').toBe('cleaned');
    const kept = git(w, ['log', '--format=%H', '--grep=keep empty subtree', 'refs/heads/rsi']);
    expect(git(w, ['ls-tree', kept, 'emptydir'])).toBe(`040000 tree ${empty}\temptydir`);
  });

  it('rebuild_direct_empty_subtrees:直测 rebuild()——冻结空子树抛 history_unclassifiable;无关空子树保留', async () => {
    const w = await makeWorld('rr-es3-');
    await seedHistory(w);
    const empty = EMPTY_TREE(w);
    const keep = commitWithRootEntries(
      w,
      tipOf(w),
      [`040000 tree ${empty}\temptydir`],
      'direct keep',
    );
    git(w, ['reset', '--hard', keep]);
    await syncBaseline(w);
    const frozenOf = (g: ClosedGit): ReturnType<typeof discover>['frozen'] =>
      discover(g, [tipOf(w)], [BAD_RUN]).frozen;
    const plan = await withGit(w, (g) => rebuild(g, tipOf(w), frozenOf(g)));
    expect(git(w, ['ls-tree', plan.targetTip, 'emptydir'])).toBe(`040000 tree ${empty}\temptydir`);

    const pit = git(w, ['mktree'], { input: `040000 tree ${empty}\t${X}.md\n` });
    const bad = commitWithRootEntries(
      w,
      tipOf(w),
      [`040000 tree ${pit}\tpitfalls`],
      'direct frozen',
    );
    git(w, ['reset', '--hard', bad]);
    await syncBaseline(w);
    let err: unknown = null;
    try {
      await withGit(w, (g) => rebuild(g, tipOf(w), frozenOf(g)));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PurgeHistoryError);
    expect((err as PurgeHistoryError).code).toBe('history_unclassifiable');
  });
});
