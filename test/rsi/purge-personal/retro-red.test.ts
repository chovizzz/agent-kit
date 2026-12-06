/**
 * D3a 第 11 轮验收评审的失败用例(先于修复写成;契约订正见 W0-33 第 9 条,修复后全部变绿):
 *  高 1 记录缺失不是终态证明 / 高 2 reflog-only 提交写到冻结路径的 blob 在 tip 里仍活着 / 中 空子树 / 中 E2 不可修复别名空转 / 中 旧提交消息经 .keep pack 留存。
 * 每个用例先断言「前提」(带说明),目标断言排在后面。
 */
import { describe, expect, it } from 'vitest';
import { openPersonalRepo } from '../../../src/rsi/personal/commit.js';
import { discover, PurgeHistoryError, rebuild } from '../../../src/rsi/personal/purge-git.js';
import type { PurgeInfo } from '../../../src/rsi/personal/purge-port.js';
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
  K,
  KEEP_RUN,
  SHA_K,
  SHA_X,
  X,
  commitFiles,
  drive,
  objectExists,
  pathsAtTip,
  realPort,
  recordJson,
  refsOf,
  seedHistory,
  step,
  tipOf,
} from './git-fixture.js';
import {
  EMPTY_TREE,
  blobOid,
  commitWithRootEntries,
  driveBounded,
  resetAndSync,
  syncBaseline,
} from './retro-fixture.js';

slowTests();

async function withGit<T>(w: World, fn: (g: ClosedGit) => T): Promise<T> {
  return withLock(w, async (locks) => {
    const o = await openPersonalRepo(repoDeps(w), locks, READ_OPTS);
    if (o.kind !== 'ready') throw new Error(`应为 ready:${o.kind}`);
    return fn(o.ctx.git);
  });
}

describe('高 1:权威记录缺失不是「已到终态」的证明', () => {
  it('missing_record_with_nonterminal_history_not_rewritten:历史里最后一个版本非终态,tip 只删了记录(候选文件仍在,基线已重定)→ rollback_pending,refs 不动', async () => {
    const w = await makeWorld('rr-h1-');
    await seedHistory(w);
    await commitFiles(w, [
      { path: `lifecycle/${X}.json`, content: recordJson(X, BAD_RUN, SHA_X, 'shadow', 3) },
    ]);
    const pre = await drive(realPort(w), null);
    expect(pre.stay?.code, '前提:删记录之前,非终态候选停在 rollback_pending').toBe(
      'rollback_pending',
    );
    git(w, ['rm', '-q', '--', `lifecycle/${X}.json`]);
    git(w, ['commit', '-q', '-m', 'user: drop record']);
    await syncBaseline(w); // `rsi auto rebase-baseline` 的写入等价
    expect(pathsAtTip(w), '前提:候选文件仍在、记录没了').toContain(`rules/${X}.md`);
    expect(pathsAtTip(w)).not.toContain(`lifecycle/${X}.json`);
    const before = refsOf(w);
    const out = await drive(realPort(w), null);
    expect(refsOf(w), '不得改写').toBe(before);
    expect(out.stay?.code).toBe('rollback_pending');
  });
});

describe('高 2:reflog-only 提交写到冻结路径的 blob,tip 里仍有别名', () => {
  it('reflog_only_blob_alive_at_ordinary_path_reported_shared:别名在普通保留路径 → 完成,sharedBlobRetained 列出该 oid 与路径', async () => {
    const w = await makeWorld('rr-h2a-');
    await seedHistory(w);
    const rw = await drive(realPort(w), null, [BAD_RUN], 'rewritten');
    const target = (rw.rec as { target_tip: string }).target_tip;
    const LEAK = 'LEAK-ONLY-IN-REFLOG\n';
    const d = await commitFiles(w, [{ path: `rules/${X}.md`, content: LEAK }]);
    await resetAndSync(w, target); // d 此后只剩 reflog 引用
    await commitFiles(w, [{ path: 'rules/keep-copy.md', content: LEAK }]);
    const leak = blobOid(w, LEAK);
    expect(gitRaw(w, ['merge-base', '--is-ancestor', d, tipOf(w)]).status, '前提').toBe(1);
    expect(git(w, ['rev-parse', `${tipOf(w)}:rules/keep-copy.md`]), '前提:tip 里有别名').toBe(leak);
    const infos: PurgeInfo[] = [];
    const fin = await drive(
      realPort(w, (i) => infos.push(i)),
      rw.rec,
    );
    expect(fin.rec?.state, '前提:普通别名不阻断完成').toBe('cleaned');
    expect(infos.flatMap((i) => [...(i.sharedBlobRetained ?? [])])).toContainEqual({
      oid: leak,
      path: 'rules/keep-copy.md',
    });
    expect(objectExists(w, leak), '共享 blob 保留').toBe(true);
  });

  it('reflog_only_blob_alive_at_lifecycle_path_not_completed:别名是另一个候选的合法 lifecycle 记录 → 不得宣告完成', async () => {
    const w = await makeWorld('rr-h2b-');
    await seedHistory(w);
    const rw = await drive(realPort(w), null, [BAD_RUN], 'rewritten');
    const target = (rw.rec as { target_tip: string }).target_tip;
    const kRec = recordJson(K, KEEP_RUN, SHA_K);
    await commitFiles(w, [{ path: `rules/${X}.md`, content: kRec }]);
    await resetAndSync(w, target);
    expect(blobOid(w, kRec), '前提:复制出的 blob 与 tip 里 K 的记录是同一对象').toBe(
      git(w, ['rev-parse', `${tipOf(w)}:lifecycle/${K}.json`]),
    );
    const fin = await drive(realPort(w), rw.rec);
    expect(fin.rec?.state, '不得完成').not.toBe('cleaned');
    expect(fin.stay).not.toBeNull();
    expect(pathsAtTip(w), 'K 的记录原样保留').toContain(`lifecycle/${K}.json`);
  });
});

describe('中:E2 不可修复的别名不空转', () => {
  it('e2_unrepairable_lifecycle_alias_stays_without_new_generation:待清除候选的规则路径上放着 K 的合法记录字节 → 固定停留,plan_gen 不再上涨,K 的记录保留', async () => {
    const w = await makeWorld('rr-e2u-');
    await seedHistory(w);
    const kRec = recordJson(K, KEEP_RUN, SHA_K);
    await commitFiles(w, [{ path: `rules/${X}.md`, content: kRec }]);
    expect(blobOid(w, kRec), '前提:两个路径是同一个 blob').toBe(
      git(w, ['rev-parse', `${tipOf(w)}:lifecycle/${K}.json`]),
    );
    const r = await driveBounded(w, null, 24);
    expect(r.stay, '应固定停留(现状:一直换代)').not.toBeNull();
    expect(Math.max(...r.gens), 'plan_gen 停在进入 rewritten 时的值').toBe(1);
    expect(r.stay?.code).not.toBe('history_unstable');
    const again = await step(realPort(w), r.rec);
    expect(again).toMatchObject({ kind: 'stay', code: r.stay?.code });
    expect(pathsAtTip(w)).toContain(`lifecycle/${K}.json`);
  });
});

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
    let d = '';
    await seedHistory(w);
    const empty = EMPTY_TREE(w);
    const pit = git(w, ['mktree'], { input: `040000 tree ${empty}\t${X}.md\n` });
    d = commitWithRootEntries(w, tipOf(w), [`040000 tree ${pit}\tpitfalls`], 'empty frozen');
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

describe('中:旧提交消息经 .keep pack 留存', () => {
  it('redacted_commit_kept_by_keep_pack_is_gc_incomplete:消息含候选 id 的旧提交被 .keep pack 留住 → gc_incomplete(对象库声明不能只覆盖 blob)', async () => {
    const w = await makeWorld('rr-keep-');
    const { c2 } = await seedHistory(w); // c2 的消息含 X 的 id
    const packed = gitRaw(w, ['pack-objects', `${w.h.repoDir}/.git/objects/pack/pack`], {
      input: `${c2}\n`,
    });
    expect(packed.status, '前提').toBe(0);
    await writeUserFile(w, `.git/objects/pack/pack-${packed.stdout.trim()}.keep`, '');
    expect(git(w, ['log', '-1', '--format=%B', c2])).toContain(X);
    const out = await drive(realPort(w), null);
    expect(objectExists(w, c2), '前提:旧提交仍在 .keep pack 里').toBe(true);
    expect(out.stay?.code).toBe('gc_incomplete');
  });
});
