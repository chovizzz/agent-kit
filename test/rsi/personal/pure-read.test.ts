/**
 * D3d 高 2(W0-40 第 17 条):`readPersonalFilesPure` = 闸 / 增影响读口事实源的**纯读入口**。
 * 钉住「读路径零写」:每个场景在持锁后对整个假 HOME 世界(含 `.git` 与状态目录)取快照——文件字节 / 大小 / mtime / 模式、目录模式 / mtime——
 * 调用前后必须逐项相等;并给每个「旧入口会写」的场景配**对照**(同一世界下 `readPersonalFiles` / `openPersonalRepo({mode:'read'})` 确实写了,证明场景有效,不是空转)。
 */
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { exists, lstat, readBytes, readDir } from '../../../src/io/read-fs.js';
import * as safe from '../../../src/io/safe-fs.js';
import {
  commitPersonal,
  openPersonalRepo,
  readPersonalFiles,
  readPersonalFilesPure,
  type PersonalLocks,
} from '../../../src/rsi/personal/commit.js';
import { readHead, readJournal } from '../../../src/rsi/personal/home-state.js';
import {
  BOOT_OPTS,
  crashAt,
  git,
  ID1,
  InjectedCrash,
  makeWorld,
  NEXT_FILES,
  repoDeps,
  setupRepo,
  slowTests,
  spec,
  withLock,
  writeUserFile,
  type World,
} from './repo-helpers.js';

slowTests();

/** 整个世界目录的指纹(不跟随链接):path → 类型 / 模式 / 大小 / mtime / 内容哈希 */
async function tree(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (rel: string): Promise<void> => {
    const abs = path.join(root, rel);
    const st = await lstat(abs);
    const mode = (st.mode & 0o7777).toString(8);
    if (st.isDirectory()) {
      out[rel === '' ? '.' : rel] = `d:${mode}:${st.mtimeMs}`;
      for (const n of (await readDir(abs)).map((e) => e.name).sort())
        await walk(rel === '' ? n : `${rel}/${n}`);
    } else if (st.isSymbolicLink()) {
      out[rel] = `l:${mode}`;
    } else {
      const sha = createHash('sha256')
        .update(await readBytes(abs))
        .digest('hex');
      out[rel] = `f:${mode}:${st.size}:${st.mtimeMs}:${sha}`;
    }
  };
  await walk('');
  return out;
}

const pureRead = (w: World, locks: PersonalLocks) =>
  readPersonalFilesPure(repoDeps(w), locks, ['lifecycle']);

/** 持锁后取快照 → 跑纯读 → 再取快照,必须相等(零写);返回读结果 */
async function zeroWrite(w: World) {
  return withLock(w, async (locks) => {
    const before = await tree(w.dir);
    const r = await pureRead(w, locks);
    expect(await tree(w.dir), '纯读前后整个世界逐项相等').toEqual(before);
    return r;
  });
}

describe('readPersonalFilesPure:读路径零写', () => {
  it('仓库从未建过 → absent,什么都没建(目录 / head.json 都不出现)', async () => {
    const w = await makeWorld('p-pure-absent-');
    expect(await zeroWrite(w)).toEqual({ status: 'absent' });
    expect(await exists(w.h.repoDir)).toBe(false);
  });

  it('正常仓库 → ok,返回 lifecycle 文件全集与 HEAD;零写', async () => {
    const w = await makeWorld('p-pure-ok-');
    const head = await setupRepo(w);
    const r = await zeroWrite(w);
    expect(r).toMatchObject({ status: 'ok', head });
    if (r.status !== 'ok') throw new Error('unreachable');
    expect(r.files.map((f) => f.path)).toEqual([`lifecycle/${ID1}.json`]);
  });

  it('HEAD 比 head.json 记录新(用户只新增了文件,情形①)→ ok(head = 新 HEAD),但 head.json 不被推进;对照:旧入口会推进', async () => {
    const w = await makeWorld('p-pure-stale-');
    const old = await setupRepo(w);
    await writeUserFile(w, 'rules/user-added.md', 'mine\n');
    git(w, ['add', '-A']);
    git(w, ['commit', '-q', '-m', 'user adds']);
    const next = git(w, ['rev-parse', 'HEAD']);
    expect(next).not.toBe(old);
    const r = await zeroWrite(w);
    expect(r).toMatchObject({ status: 'ok', head: next });
    expect(await readHead(w.h), '纯读之后记录仍是旧值').toMatchObject({
      kind: 'ok',
      value: { head: old },
    });
    // 对照:同一世界,旧读入口(`mode:'read'`)把记录推进到新 HEAD = 它确实写
    await withLock(w, (locks) => readPersonalFiles(repoDeps(w), locks, ['lifecycle']));
    expect(await readHead(w.h)).toMatchObject({ kind: 'ok', value: { head: next } });
  });

  it('`.git` 目录过宽 → invalid(git_dir_mode),模式不被收紧;对照:旧入口把它收紧到 0700', async () => {
    const w = await makeWorld('p-pure-wide-');
    await setupRepo(w);
    const dotGit = path.join(w.h.repoDir, '.git');
    await safe.chmod(w.io, dotGit, 0o755);
    const r = await zeroWrite(w);
    expect(r).toMatchObject({ status: 'invalid' });
    expect((r as { why: string }).why).toContain('git_dir_mode');
    expect((await lstat(dotGit)).mode & 0o777, '纯读不收紧').toBe(0o755);
    const ctl = await withLock(w, (locks) => readPersonalFiles(repoDeps(w), locks, ['lifecycle']));
    expect(ctl.status, '对照:旧入口先收紧再读 → ok').toBe('ok');
    expect((await lstat(dotGit)).mode & 0o777, '对照:旧入口收紧了 .git').toBe(0o700);
  });

  it('普通提交 journal 在场(崩溃于 objects_written)→ invalid(journal_pending),journal 不被恢复 / 删除;对照:旧入口恢复并删除它', async () => {
    const w = await makeWorld('p-pure-journal-');
    await setupRepo(w);
    await expect(
      withLock(w, (locks) =>
        commitPersonal(
          repoDeps(w, { onStep: crashAt('journal:objects_written') }),
          locks,
          spec('2', NEXT_FILES),
        ),
      ),
    ).rejects.toBeInstanceOf(InjectedCrash);
    expect((await readJournal(w.h)).kind).toBe('ok');
    const r = await zeroWrite(w);
    expect(r).toMatchObject({ status: 'invalid', why: 'journal_pending' });
    expect((await readJournal(w.h)).kind, '纯读之后 journal 仍在').toBe('ok');
    await withLock(w, (locks) => readPersonalFiles(repoDeps(w), locks, ['lifecycle']));
    expect(await readJournal(w.h), '对照:旧入口恢复并删除了 journal').toEqual({ kind: 'absent' });
  });

  it.each(['planned', 'initialized'] as const)(
    '合法 bootstrap journal(崩溃于 %s)→ bootstrap_pending{phase},不折叠成 invalid;零写;对照:旧入口(read)同样不动它但折叠成 invalid',
    async (phase) => {
      const w = await makeWorld(`p-pure-boot-${phase}-`);
      await expect(
        withLock(w, (locks) =>
          openPersonalRepo(repoDeps(w, { onStep: crashAt(`journal:${phase}`) }), locks, BOOT_OPTS),
        ),
      ).rejects.toBeInstanceOf(InjectedCrash);
      const r = await zeroWrite(w);
      expect(r).toEqual({ status: 'bootstrap_pending', phase });
      const old = await withLock(w, (locks) =>
        readPersonalFiles(repoDeps(w), locks, ['lifecycle']),
      );
      expect(old, '对照:旧读入口把同一状态折叠成 invalid(S3 因此无法续做)').toMatchObject({
        status: 'invalid',
        why: 'bootstrap_pending',
      });
      // 续做:bootstrap 模式能把它做完(纯读之后没有破坏现场)
      const o = await withLock(w, (locks) => openPersonalRepo(repoDeps(w), locks, BOOT_OPTS));
      expect(o.kind).toBe('ready');
    },
  );

  it('不合规 journal → invalid(journal_*),不删不改', async () => {
    const w = await makeWorld('p-pure-badjournal-');
    await setupRepo(w);
    await safe.writeFile(w.io, path.join(w.h.stateDir, 'commit-journal.json'), '{}');
    const r = await zeroWrite(w);
    expect(r.status).toBe('invalid');
    expect((r as { why: string }).why).toMatch(/^journal_/);
  });

  it('丢锁 → 抛(不降成读结果),且零写', async () => {
    const w = await makeWorld('p-pure-lost-');
    await setupRepo(w);
    const before = await tree(w.dir);
    const lost: PersonalLocks = {
      personal: {
        assertHeld: async () => {
          throw new Error('lock_lost');
        },
      },
    };
    await expect(pureRead(w, lost)).rejects.toThrow('lock_lost');
    expect(await tree(w.dir)).toEqual(before);
  });
});
