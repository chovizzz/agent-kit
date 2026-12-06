/**
 * D3b(契约 W0-34)fd 复核时序分支:经仅测试缝 `onOpened`(open 之后、fstat 之前)直接调 `tightenPersonalGitDir`。
 * 放在 `test/io/home-fs*.test.ts`:home-fs 出口的导入闸只放行这里与 `src/rsi/personal/**`(见 eslint.config.js);
 * 其余 D3b 用例仍在 `test/rsi/d3b/git-dir-tight.test.ts`(变异锚点 ↔ 用例见 `test/rsi/v1-d3b-mutation-table.ts`)。
 */
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createHomeFsContext,
  tightenPersonalGitDir,
  type TightenTestSeam,
} from '../../src/io/home-fs.js';
import { runSync } from '../../src/io/exec.js';
import { lstat, readText } from '../../src/io/read-fs.js';
import * as safe from '../../src/io/safe-fs.js';
import { makeWorld, setupRepo, slowTests, type World } from '../rsi/personal/repo-helpers.js';
import { REPO_ROOT } from '../helpers/tmp.js';

slowTests();

type Stats = Awaited<ReturnType<typeof lstat>>;
type FileHandle = Parameters<NonNullable<TightenTestSeam['onOpened']>>[0];

const gitDirOf = (w: World): string => path.join(w.h.repoDir, '.git');
const modeOf = async (p: string): Promise<number> => (await lstat(p)).mode & 0o777;

afterEach(() => {
  vi.restoreAllMocks();
});

/** 与生产 `tightenRepoGitDir` 同款上下文,只多了收集写审计与测试缝(`onOpened`:open 成功后、fstat 之前) */
const seamRun = async (
  w: World,
  onOpened: (fh: FileHandle) => Promise<void>,
): Promise<{ r: Awaited<ReturnType<typeof tightenPersonalGitDir>>; audit: string[] }> => {
  const audit: string[] = [];
  const ctx = createHomeFsContext({
    home: w.h.home,
    planScope: [],
    tmpDir: w.h.io.tmpDir,
    writeAudit: (op: string) => void audit.push(op),
  });
  const r = await tightenPersonalGitDir(ctx, true, { onOpened });
  return { r, audit };
};
/** 把 fh.stat() 的返回改成 over(真实结果):fstat 结果层面的注入,路径层检查(lstat)已先行通过 */
const patchFstat = (fh: FileHandle, over: (s: Stats) => Stats): void => {
  const orig = fh.stat.bind(fh) as () => Promise<Stats>;
  (fh as unknown as { stat: () => Promise<Stats> }).stat = async () => over(await orig());
};

describe('fd 复核时序分支(测试缝 onOpened:open 之后、fstat 之前)', () => {
  const wideWorld = async (id: string): Promise<World> => {
    const w = await makeWorld(id);
    await setupRepo(w);
    await safe.chmod(w.io, gitDirOf(w), 0o755);
    return w;
  };

  it('fd_seam_noop_still_tightens_once — 对照:缝不做任何事 = 与生产同路径,收紧到 0700 且审计恰一次', async () => {
    const w = await wideWorld('d3b-fd-noop-');
    const { r, audit } = await seamRun(w, async () => {});
    expect(r).toEqual({ result: 'tightened', applied: true, from: 0o755 });
    expect(await modeOf(gitDirOf(w))).toBe(0o700);
    expect(audit.filter((a) => a === 'home.tightenPersonalGitDir')).toHaveLength(1);
  });

  it('fd_identity_mismatch_rejects — fstat 的 dev:ino 与路径 lstat 不符:skipped_unsafe,不 chmod、零审计', async () => {
    const w = await wideWorld('d3b-fd-ino-');
    const { r, audit } = await seamRun(w, async (fh) =>
      patchFstat(fh, (s) => ({ ...s, ino: s.ino + 1 })),
    );
    expect(r).toEqual({ result: 'skipped_unsafe' });
    expect(await modeOf(gitDirOf(w))).toBe(0o755);
    expect(audit).toEqual([]);
  });

  it('fd_dev_mismatch_rejects — 同一 inode、fstat 的 dev 与路径 lstat 不符:skipped_unsafe,不 chmod、零审计', async () => {
    const w = await wideWorld('d3b-fd-dev-');
    const { r, audit } = await seamRun(w, async (fh) =>
      patchFstat(fh, (s) => ({ ...s, dev: s.dev + 1 })),
    );
    expect(r).toEqual({ result: 'skipped_unsafe' });
    expect(await modeOf(gitDirOf(w))).toBe(0o755);
    expect(audit).toEqual([]);
  });

  it('fd_owner_mismatch_rejects — 路径 lstat 属主通过,fstat 属主不是当前 uid:skipped_foreign_owner,不 chmod、零审计', async () => {
    const w = await wideWorld('d3b-fd-owner-');
    const { r, audit } = await seamRun(w, async (fh) =>
      patchFstat(fh, (s) => ({ ...s, uid: s.uid + 1 })),
    );
    expect(r).toEqual({ result: 'skipped_foreign_owner' });
    expect(await modeOf(gitDirOf(w))).toBe(0o755);
    expect(audit).toEqual([]);
  });

  it('fd_recheck_already_narrow_is_ok_untouched — 两次取样之间已被收窄(真实 chmod 0500):返回 ok,不再 chmod 成 0700、零审计', async () => {
    const w = await wideWorld('d3b-fd-narrow-');
    try {
      const { r, audit } = await seamRun(w, async () => {
        await safe.chmod(w.io, gitDirOf(w), 0o500);
      });
      expect(r).toEqual({ result: 'ok' });
      expect(await modeOf(gitDirOf(w))).toBe(0o500); // 没被我们改成 0700
      expect(audit).toEqual([]);
    } finally {
      await safe.chmod(w.io, gitDirOf(w), 0o700); // 让临时目录能被清理
    }
  });

  it('seam_not_passed_by_production_callers — 架构:测试缝只在 home-fs.ts 出现;生产调用方 tightenRepoGitDir 以 (ctx, true) 调用、不传缝', async () => {
    const w = await makeWorld('d3b-fd-arch-');
    const hs = await readText(path.join(REPO_ROOT, 'src/rsi/personal/home-state.ts'));
    expect(hs).not.toMatch(/onOpened|TightenTestSeam/);
    expect(hs.match(/tightenPersonalGitDir\(/g)).toHaveLength(1);
    expect(hs).toContain('return tightenPersonalGitDir(ctx, true);');
    const r = runSync(w.io, 'git', ['grep', '-lE', 'onOpened|TightenTestSeam', '--', 'src'], {
      cwd: REPO_ROOT,
    });
    expect(r.status).toBe(0);
    const hits = r.stdout.split('\n').filter((l) => l !== '');
    expect(hits).toEqual(['src/io/home-fs.ts']);
  });
});
