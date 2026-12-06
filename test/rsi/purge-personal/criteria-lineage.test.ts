/**
 * D3a 自查第 3 轮两条遗留的真 git 复现:
 *  1 E2 换代时旧冻结路径上后继提交写入的新 blob,其 OID 必须进新一代 F 的 oids(判据 e 只查 `frozen.oids`);
 *  2 `checkCriteria` 的共享别名只用 `ls-tree -z` 的精确路径,不解析 `rev-list --objects` 的有损显示名(在第一个换行处截断)。
 */
import { describe, expect, it } from 'vitest';
import { openPersonalRepo, rewritePersonalHead } from '../../../src/rsi/personal/commit.js';
import {
  checkCriteria,
  discover,
  takeSnapshot,
  uncoveredFrozenPathOids,
} from '../../../src/rsi/personal/purge-git.js';
import type { ClosedGit } from '../../../src/rsi/personal/repo-check.js';
import { rec } from '../personal/transition-fixture.js';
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
  K,
  SHA_X,
  X,
  commitFiles,
  drive,
  objectExists,
  pathsAtTip,
  realPort,
  seedHistory,
  step,
  userCommit,
} from './git-fixture.js';

slowTests();

async function withGit<T>(w: World, fn: (g: ClosedGit) => T): Promise<T> {
  return withLock(w, async (locks) => {
    const o = await openPersonalRepo(repoDeps(w), locks, READ_OPTS);
    if (o.kind !== 'ready') throw new Error(`应为 ready:${o.kind}`);
    return fn(o.ctx.git);
  });
}

/** reset --hard 之后让 head.json 与分支同步(与经 commitPersonal 写入等价),并确认入口是 ready:拦截只能来自 rewritten 内的判定 */
async function resetAndSync(w: World, to: string): Promise<void> {
  git(w, ['reset', '--hard', to]);
  await withLock(w, (locks) =>
    rewritePersonalHead(repoDeps(w), locks, 'baseline', git(w, ['rev-parse', 'refs/heads/rsi'])),
  );
  const open = await withLock(w, (locks) => openPersonalRepo(repoDeps(w), locks, READ_OPTS));
  expect(open.kind, '前提:入口是 ready').toBe('ready');
}

const EXTRA = 'rules/x-extra.md'; // 记录的 target_paths 里非 `rules/<id>.md` 的那一条:只有记录本身能说出它
const blobOid = (w: World, content: string): string =>
  git(w, ['hash-object', '--stdin'], { input: content });

describe('E2 换代沿用旧冻结路径', () => {
  it('e2_successor_blob_on_frozen_path_enters_oids:记录已被改写掉后,后继提交写到它独有 target_path 上的新 blob,OID 进新一代 F;再次改写后物理清除', async () => {
    const w = await makeWorld('lin-e2-');
    await seedHistory(w);
    // X 的第三个版本:target_paths 多出 EXTRA(只有 lifecycle 记录知道它);同提交写入 EXTRA 的旧内容
    const withExtra = rec('rejected', {
      id: X,
      target_paths: [`rules/${X}.md`, EXTRA],
      content_sha256: SHA_X,
      source_proposal: { run_id: BAD_RUN, proposal_id: 'p-1' },
      cluster_id: 'cluster-3',
    });
    await commitFiles(w, [
      { path: `lifecycle/${X}.json`, content: `${JSON.stringify(withExtra)}\n` },
      { path: EXTRA, content: 'EXTRA-OLD\n' },
    ]);
    const port = realPort(w);
    const rw = await drive(port, null, [BAD_RUN], 'rewritten');
    expect(rw.rec?.state).toBe('rewritten');
    // 此时历史里已没有 X 的记录;后继提交把新内容写回冻结路径 EXTRA
    await commitFiles(w, [{ path: EXTRA, content: 'EXTRA-NEW-SECRET\n' }]);
    const newOid = blobOid(w, 'EXTRA-NEW-SECRET\n');
    const next = await step(port, rw.rec);
    if (next.kind !== 'edge' || next.next.state !== 'frozen')
      throw new Error(`应回 frozen:${JSON.stringify(next)}`);
    expect(next.next.frozen.paths).toContain(EXTRA);
    expect(next.next.frozen.oids).toContain(newOid);
    const fin = await drive(port, next.next);
    expect(fin.rec?.state).toBe('cleaned');
    expect(pathsAtTip(w)).not.toContain(EXTRA);
    expect(objectExists(w, newOid)).toBe(false);
  });

  it('reflog_only_successor_blob_enters_oids_before_cleanup:后继提交只被 reflog 引用(分支已回到 target_tip)时,其冻结路径上的新 blob 也在 R5 清掉 reflog 之前并入 F(换代),不直接进 verified', async () => {
    const w = await makeWorld('lin-rl-');
    await seedHistory(w);
    const port = realPort(w);
    const rw = await drive(port, null, [BAD_RUN], 'rewritten');
    expect(rw.rec?.state).toBe('rewritten');
    const target = (rw.rec as { target_tip: string }).target_tip;
    await commitFiles(w, [{ path: `rules/${X}.md`, content: 'REFLOG-ONLY-SECRET\n' }]);
    const newOid = blobOid(w, 'REFLOG-ONLY-SECRET\n');
    await resetAndSync(w, target); // 该提交此后只剩 reflog 引用
    const next = await step(port, rw.rec);
    if (next.kind !== 'edge' || next.next.state !== 'frozen')
      throw new Error(`应回 frozen:${JSON.stringify(next)}`);
    expect(next.next.frozen.oids).toContain(newOid);
    expect(next.next.old_head).toBe(target);
    const fin = await drive(port, next.next);
    expect(fin.rec?.state).toBe('cleaned');
    expect(objectExists(w, newOid)).toBe(false);
  });

  // 契约 W0-33 第 9 条②订正(owner 诊断决定 2,2026-12-06):补扫不再排除 tip 里仍活着的 OID——「tip 里活着」不能代替共享分类。
  // 本用例原断言「不换代、照常走到 verified」正是被订正的行为(别名是另一个候选的合法 lifecycle 记录,契约明令不允许的共享别名被判为完成),改为新口径;
  // 新口径的完整对照见 retro-live-alias.test.ts(reflog_only_blob_alive_at_*)。
  it('reflog_only_copy_of_live_blob_replans:reflog-only 提交把 tip 里仍活着的 blob(保留候选的记录)写到冻结路径 → 并入 F(换代,old_head=现读 tip),随后因不可修复别名固定停留,不走到 verified', async () => {
    const w = await makeWorld('lin-live-');
    await seedHistory(w);
    const port = realPort(w);
    const rw = await drive(port, null, [BAD_RUN], 'rewritten');
    const target = (rw.rec as { target_tip: string }).target_tip;
    const keptRecord = git(w, ['show', `${target}:lifecycle/${K}.json`]);
    await commitFiles(w, [{ path: `rules/${X}.md`, content: `${keptRecord}\n` }]);
    // 前提:复制出的 blob 与 tip 里保留记录是同一个对象
    expect(blobOid(w, `${keptRecord}\n`)).toBe(
      git(w, ['rev-parse', `${target}:lifecycle/${K}.json`]),
    );
    await resetAndSync(w, target);
    const next = await step(port, rw.rec);
    if (next.kind !== 'edge' || next.next.state !== 'frozen')
      throw new Error(`应回 frozen:${JSON.stringify(next)}`);
    expect(next.next.frozen.oids).toContain(blobOid(w, `${keptRecord}\n`));
    expect(next.next.old_head).toBe(target);
    const fin = await drive(port, next.next);
    expect(fin.rec?.state).not.toBe('cleaned');
    expect(fin.stay?.code).toBe('history_unclassifiable');
    expect(pathsAtTip(w)).toContain(`lifecycle/${K}.json`);
  });

  it('uncovered_scan_skips_gitlinks_lossy_paths_and_empty_frozen:只取 blob、跳过无法无损表示的路径、tip 里仍活着的 OID 也算(第 9 条②)、冻结路径为空时不跑任何 git', () => {
    const o = (c: string): string => c.repeat(40);
    const other = o('8');
    const calls: string[] = [];
    const fake = {
      run: (args: readonly string[]) => {
        calls.push(args[0] as string);
        if (args[0] === 'rev-list') return { status: 0, stdout: `${other}\n`, stderr: '' };
        const rows = [
          `100644 blob ${o('1')}\trules/a.md`,
          `100644 blob ${o('2')}\trules/a.md`,
          `160000 commit ${o('3')}\trules/a.md`,
          `100644 blob ${o('4')}\tru\uFFFDle.md`,
          `100644 blob ${o('5')}\trules/other.md`,
        ];
        return { status: 0, stdout: `${rows.join('\0')}\0`, stderr: '' };
      },
    } as unknown as ClosedGit;
    const frozen = { ids: [], paths: ['rules/a.md'], oids: [], shas: [] };
    expect(uncoveredFrozenPathOids(fake, [other], frozen)).toEqual([o('1'), o('2')]);
    calls.length = 0;
    expect(uncoveredFrozenPathOids(fake, [other], { ...frozen, paths: [] })).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('discover_keeps_prior_paths:keep.paths 里的路径即使当前历史没有任何记录引用它,也收集其全部 blob OID', async () => {
    const w = await makeWorld('lin-disc-');
    await seedHistory(w);
    await commitFiles(w, [{ path: EXTRA, content: 'ONLY-ON-KEPT-PATH\n' }]);
    const oid = blobOid(w, 'ONLY-ON-KEPT-PATH\n');
    const tip = git(w, ['rev-parse', 'refs/heads/rsi']);
    const d = await withGit(w, (g) => discover(g, [tip], [BAD_RUN], { ids: [], paths: [EXTRA] }));
    expect(d.frozen.paths).toContain(EXTRA);
    expect(d.frozen.oids).toContain(oid);
    const none = await withGit(w, (g) => discover(g, [tip], [BAD_RUN]));
    expect(none.frozen.oids).not.toContain(oid);
  });
});

describe('共享别名不解析有损显示名', () => {
  it('shared_alias_with_newline_path_not_reintroduced:保留路径名含换行(截断后恰是 F 路径)→ 不误判 reintroduced,shared 列出精确路径', async () => {
    const w = await makeWorld('lin-nl-');
    await seedHistory(w);
    const weird = `rules/${X}.md\nkept`; // rev-list --objects 把它显示成 `rules/<X>.md`(F 路径)
    userCommit(w, weird, 'SECRET-CONTENT-OF-X\n', 'user: keep a copy');
    const tip = git(w, ['rev-parse', 'refs/heads/rsi']);
    const F = await withGit(w, (g) => discover(g, [tip], [BAD_RUN]).frozen);
    const fin = await drive(realPort(w), null);
    expect(fin.stay).toBeNull();
    expect(fin.rec?.state).toBe('cleaned');
    const r = await withGit(w, (g) => checkCriteria(g, takeSnapshot(g), F, [BAD_RUN]));
    expect(r.kind).toBe('ok');
    if (r.kind === 'ok') expect(r.shared.map((s) => s.path)).toEqual([weird]);
  });

  it('shared_alias_with_leading_newline_path:保留路径以换行开头(显示名为空)→ 同样不误判', async () => {
    const w = await makeWorld('lin-nl0-');
    await seedHistory(w);
    const weird = '\nrules-copy.md';
    userCommit(w, weird, 'SECRET-CONTENT-OF-X\n', 'user: keep a copy');
    const tip = git(w, ['rev-parse', 'refs/heads/rsi']);
    const F = await withGit(w, (g) => discover(g, [tip], [BAD_RUN]).frozen);
    const fin = await drive(realPort(w), null);
    expect(fin.rec?.state).toBe('cleaned');
    const r = await withGit(w, (g) => checkCriteria(g, takeSnapshot(g), F, [BAD_RUN]));
    expect(r.kind).toBe('ok');
    if (r.kind === 'ok') expect(r.shared.map((s) => s.path)).toEqual([weird]);
  });
});
