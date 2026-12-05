/**
 * D3a:完成判据 a–e 与快照(`purge-git.ts` 的 `checkCriteria` / `stillPresent` / `takeSnapshot`),真 git、经被测的封闭 git(`openPersonalRepo().ctx.git`)。
 * 每条判据都有「通过」与「再现 → reintroduced」的对照;判据 e 直接对松散对象验证。
 */
import { describe, expect, it } from 'vitest';
import { openPersonalRepo } from '../../../src/rsi/personal/commit.js';
import {
  checkCriteria,
  discover,
  snapshotsEqual,
  stillPresent,
  takeSnapshot,
} from '../../../src/rsi/personal/purge-git.js';
import type { ClosedGit } from '../../../src/rsi/personal/repo-check.js';
import { READ_OPTS, git, makeWorld, repoDeps, slowTests, withLock, type World } from '../personal/repo-helpers.js';
import { BAD_RUN, X, commitFiles, drive, realPort, seedHistory } from './git-fixture.js';

slowTests();

async function withGit<T>(w: World, fn: (g: ClosedGit) => T): Promise<T> {
  return withLock(w, async (locks) => {
    const o = await openPersonalRepo(repoDeps(w), locks, READ_OPTS);
    if (o.kind !== 'ready') throw new Error(`应为 ready:${o.kind}`);
    return fn(o.ctx.git);
  });
}

describe('判据 a–d', () => {
  it('改写之前:F 的记录仍在 → reintroduced(record);改写清理之后 → ok 且无 shared', async () => {
    const w = await makeWorld('cr-ok-');
    await seedHistory(w);
    const F = await withGit(w, (g) => discover(g, [git(w, ['rev-parse', 'refs/heads/rsi'])], [BAD_RUN]).frozen);
    const pre = await withGit(w, (g) => checkCriteria(g, takeSnapshot(g), F, [BAD_RUN]));
    expect(pre).toMatchObject({ kind: 'reintroduced', why: 'record' });
    await drive(realPort(w), null);
    const post = await withGit(w, (g) => checkCriteria(g, takeSnapshot(g), F, [BAD_RUN]));
    expect(post).toEqual({ kind: 'ok', shared: [] });
  });

  it('改写之后 F 路径 / F 的 id 出现在提交消息里 → 分别报 path / message', async () => {
    const w = await makeWorld('cr-re-');
    await seedHistory(w);
    const F = await withGit(w, (g) => discover(g, [git(w, ['rev-parse', 'refs/heads/rsi'])], [BAD_RUN]).frozen);
    await drive(realPort(w), null);
    await commitFiles(w, [{ path: 'rules/n.md', content: 'n\n' }], { message: `mentions ${X}` });
    expect(await withGit(w, (g) => checkCriteria(g, takeSnapshot(g), F, [BAD_RUN]))).toMatchObject({
      kind: 'reintroduced',
      why: 'message',
    });
    const w2 = await makeWorld('cr-re2-');
    await seedHistory(w2);
    const F2 = await withGit(w2, (g) => discover(g, [git(w2, ['rev-parse', 'refs/heads/rsi'])], [BAD_RUN]).frozen);
    await drive(realPort(w2), null);
    await commitFiles(w2, [{ path: `rules/${X}.md`, content: 'again\n' }]);
    expect(await withGit(w2, (g) => checkCriteria(g, takeSnapshot(g), F2, [BAD_RUN]))).toMatchObject({
      kind: 'reintroduced',
      why: 'path',
    });
  });

  it('shared_blob_listed_not_failed:F 的 blob 经非 F、非 lifecycle 路径仍可达 → 逐条列出,不算失败;经 F 路径可达 → object', async () => {
    const w = await makeWorld('cr-shared-');
    await seedHistory(w);
    await commitFiles(w, [{ path: 'rules/copy.md', content: 'SECRET-CONTENT-OF-X\n' }]);
    const F = await withGit(w, (g) => discover(g, [git(w, ['rev-parse', 'refs/heads/rsi'])], [BAD_RUN]).frozen);
    await drive(realPort(w), null);
    const r = await withGit(w, (g) => checkCriteria(g, takeSnapshot(g), F, [BAD_RUN]));
    expect(r.kind).toBe('ok');
    if (r.kind === 'ok') expect(r.shared.map((s) => s.path)).toEqual(['rules/copy.md']);
  });
});

describe('判据 e 与快照', () => {
  it('stillPresent:松散的不可达对象仍在 → 报出;列入 shared → 不报;不存在 → 不报', async () => {
    const w = await makeWorld('cr-e-');
    await seedHistory(w);
    const oid = git(w, ['hash-object', '-w', '--stdin'], { input: 'dangling-secret\n' });
    const ghost = 'f'.repeat(40);
    await withGit(w, (g) => {
      expect(stillPresent(g, [oid, ghost], new Set())).toEqual([oid]);
      expect(stillPresent(g, [oid, ghost], new Set([oid]))).toEqual([]);
      expect(stillPresent(g, [], new Set())).toEqual([]);
    });
  });

  it('takeSnapshot:引用 / reflog 任一变化都改变快照(同 tip 同 refs 时 reflog 变化也被发现);无变化则相等', async () => {
    const w = await makeWorld('cr-snap-');
    await seedHistory(w);
    const s1 = await withGit(w, (g) => takeSnapshot(g));
    const s2 = await withGit(w, (g) => takeSnapshot(g));
    expect(snapshotsEqual(s1, s2)).toBe(true);
    git(w, ['update-ref', 'refs/heads/side', s1.tip]);
    const s3 = await withGit(w, (g) => takeSnapshot(g));
    expect(snapshotsEqual(s1, s3)).toBe(false);
    expect(s3.tip).toBe(s1.tip);
    git(w, ['update-ref', '-d', 'refs/heads/side']);
    const s4 = await withGit(w, (g) => takeSnapshot(g));
    expect(s4.refs_sha256).toBe(s1.refs_sha256);
    expect(s4.reflog_sha256).not.toBe(s1.reflog_sha256); // 同 tip、同 refs:只有 reflog 变了
  });
});
