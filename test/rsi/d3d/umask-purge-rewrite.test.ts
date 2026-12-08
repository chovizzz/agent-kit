/**
 * ED1 E1-f `umask_x_purge_rewrite_git_dir_stays_0700`(W0-40 第 11 条;D3b W0-34 的 `.git` 0700 写侧收紧 × D3a 的真 git 改写):
 * 在 umask 077 / 022 下,建仓、三个提交、purge 改写 R0–R7 驱动到 `cleaned`(真 git:rewrite / `update-ref` CAS / `reflog expire` / `gc --prune=now`)之后,
 * 私有仓库的 `.git` 仍是 0700、结构校验通过;改写确实发生(tip 变了、F 路径已清);对照(umask 022 下 `git init` 的默认 `.git` 对组 / 其他人开放,证明收紧确实起作用)已由 `d3b/git-dir-tight.test.ts` 钉住,这里不重复。
 * umask 0277(属主无写位):git 可能根本无法工作——fail-closed:改写要么完成且 `.git` 0700,要么停留 / 抛错;任何结局都不留下对组 / 其他人开放的 `.git`。
 * 与 ED1 同一组测试缝约束:不加任何新缝;被测代码(purge-git / purge-port / commitPersonalRewrite)一律是真的,git 命令只用于测试自己的观察。
 * 只用 `underUmask`(`test/helpers/umask.ts`;进程级、同文件内串行)。
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { lstat } from '../../../src/io/read-fs.js';
import { checkRepoStructure, createClosedGit } from '../../../src/rsi/personal/repo-check.js';
import { ensureEmptyDir } from '../../../src/rsi/personal/home-state.js';
import { underUmask } from '../../helpers/umask.js';
import { openPersonalRepo } from '../../../src/rsi/personal/commit.js';
import {
  BOOT_OPTS,
  makeWorld,
  NOW,
  repoDeps,
  slowTests,
  withLock,
  type World,
} from '../personal/repo-helpers.js';
import { allPaths, drive, realPort, seedHistory, tipOf, X } from '../purge-personal/git-fixture.js';

slowTests();

const gitDirOf = (w: World): string => path.join(w.h.repoDir, '.git');
const modeOf = async (p: string): Promise<number> => (await lstat(p)).mode & 0o777;

describe('umask_x_purge_rewrite_git_dir_stays_0700', () => {
  it.each([0o077, 0o022])(
    'umask %s:建仓 + 提交 + purge 改写驱动到 cleaned → 改写已发生、.git 0700、结构校验通过',
    async (mask) => {
      const w = await makeWorld(`ed1f-umask-${mask.toString(8)}-`);
      const { oldTip, out } = await underUmask(mask, async () => {
        await seedHistory(w);
        const before = tipOf(w);
        return { oldTip: before, out: await drive(realPort(w), null) };
      });
      expect(out.stay, `不应停留:${JSON.stringify(out.stay)}`).toBeNull();
      expect(out.rec?.state).toBe('cleaned');
      expect(tipOf(w), '改写应已推进 tip').not.toBe(oldTip);
      expect(
        allPaths(w).some((p) => p.includes(X)),
        'F 路径应已从全部历史清除',
      ).toBe(false);
      expect(await modeOf(gitDirOf(w)), '.git 必须是 0700').toBe(0o700);
      const closed = createClosedGit(w.h, await ensureEmptyDir(w.h), () => NOW);
      expect(await checkRepoStructure(w.h, closed)).toEqual({ ok: true });
    },
  );

  it('git_dir_0700_at_initialized_journal:umask 022 下建仓,写 initialized journal 的那一刻 `.git` 已是 0700(收紧点①:`git init` 之后、写 initialized 之前;不靠后续体检补)', async () => {
    const w = await makeWorld('ed1f-umask-init-');
    const seen: number[] = [];
    await underUmask(0o022, () =>
      withLock(w, async (locks) => {
        const open = await openPersonalRepo(
          {
            ...repoDeps(w),
            onStep: async (step) => {
              if (step === 'journal:initialized') seen.push(await modeOf(gitDirOf(w)));
            },
          },
          locks,
          BOOT_OPTS,
        );
        expect(open.kind).toBe('ready');
      }),
    );
    expect(seen, 'initialized 步骤点恰到一次').toHaveLength(1);
    expect((seen[0] ?? -1) & 0o777, '该刻 .git 必须已收紧到 0700').toBe(0o700);
  });

  it('umask 0277(属主无写位):fail-closed——改写完成则 .git 0700,停留 / 抛错则不留下对组 / 其他人开放的 .git', async () => {
    const w = await makeWorld('ed1f-umask-277-');
    await seedHistory(w); // 默认 umask 下建好历史;只有改写在 0277 下做
    const res = await underUmask(0o277, () =>
      drive(realPort(w), null).then(
        (r) => ({ r }),
        (e: unknown) => ({ e }),
      ),
    );
    if ('r' in res && res.r.rec?.state === 'cleaned') {
      expect(await modeOf(gitDirOf(w))).toBe(0o700);
    } else {
      expect((await modeOf(gitDirOf(w))) & 0o077).toBe(0);
    }
  });
});
