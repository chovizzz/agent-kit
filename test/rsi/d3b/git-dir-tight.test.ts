/**
 * D3b(契约 W0-34):私有仓库 `.git` 0700 的三处写侧收紧点、`git_dir_mode` 结构校验、读侧零写入、umask 三值(真 git、假 HOME、`mode:'bootstrap'` + 测试放行的 `BootstrapAuth`,不依赖 S3)。
 * 每条不变量一个正向、一个负向(「变异锚点 ↔ 用例」见 `test/rsi/v1-d3b-mutation-table.ts`)。
 */
import { execFileSync } from 'node:child_process';
import type { Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHomeFsContext, tightenPersonalGitDir } from '../../../src/io/home-fs.js';
import { exists, lstat, readText } from '../../../src/io/read-fs.js';
import * as safe from '../../../src/io/safe-fs.js';
import { REPO_ROOT } from '../../helpers/tmp.js';
import { underUmask } from '../../helpers/umask.js';
import { RsiLockError } from '../../../src/rsi/lock-error.js';
import {
  commitPersonal,
  inspectPersonalRepo,
  openPersonalRepo,
  readRecordedPersonalFiles,
} from '../../../src/rsi/personal/commit.js';
import {
  ensureEmptyDir,
  readJournal,
  tightenRepoGitDir,
} from '../../../src/rsi/personal/home-state.js';
import { checkRepoStructure, createClosedGit } from '../../../src/rsi/personal/repo-check.js';
import {
  BASE_FILES,
  BOOT_OPTS,
  crashAt,
  git,
  gitRaw,
  InjectedCrash,
  makeWorld,
  NOW,
  READ_OPTS,
  repoDeps,
  setupRepo,
  slowTests,
  spec,
  withLock,
  type World,
} from '../personal/repo-helpers.js';

slowTests();

const gitDirOf = (w: World): string => path.join(w.h.repoDir, '.git');
const modeOf = async (p: string): Promise<number> => (await lstat(p)).mode & 0o777;

const boot = (w: World, onStep?: (s: string) => void | Promise<void>) =>
  withLock(w, (locks) =>
    openPersonalRepo(repoDeps(w, onStep === undefined ? {} : { onStep }), locks, BOOT_OPTS),
  );

afterEach(() => {
  vi.restoreAllMocks();
});

describe('收紧点①:git init 之后、写 initialized 之前', () => {
  it('bootstrap_after_git_init_tightens_before_initialized — init 刚完成时 .git 是宽的(0755 / 对照),写 initialized 时已是 0700', async () => {
    const w = await makeWorld('d3b-p1-');
    const seen: Record<string, number> = {};
    await underUmask(0o022, async () => {
      await expect(
        boot(w, async (s) => {
          if (s === 'bootstrap:git_init_done' || s === 'journal:initialized') {
            seen[s] = await modeOf(gitDirOf(w));
          }
          if (s === 'journal:initialized') throw new InjectedCrash(s);
        }),
      ).rejects.toBeInstanceOf(InjectedCrash);
    });
    expect((seen['bootstrap:git_init_done'] ?? 0) & 0o077).not.toBe(0); // 对照:umask 022 下 init 的默认 .git 对组 / 其他人开放(否则本用例证明不了任何事)
    expect(seen['journal:initialized']).toBe(0o700);
  });

  it('bootstrap_full_ends_ready_with_tight_git_dir — 完整建仓后 .git 0700,且通过 R21-3.4', async () => {
    const w = await makeWorld('d3b-p1-full-');
    const o = await underUmask(0o022, () => boot(w));
    expect(o.kind).toBe('ready');
    expect(await modeOf(gitDirOf(w))).toBe(0o700);
    const closed = createClosedGit(w.h, await ensureEmptyDir(w.h), () => NOW);
    expect(await checkRepoStructure(w.h, closed)).toEqual({ ok: true });
  });
});

describe('收紧点②:planned + 非空目录(git init 已完成、journal 仍是 planned)', () => {
  it('bootstrap_planned_nonempty_git_loose_tightens_then_resumes — init 之后被杀,.git 仍宽;重启后收紧并完成(不被 git_dir_mode 卡死)', async () => {
    const w = await makeWorld('d3b-p2-');
    await expect(boot(w, crashAt('bootstrap:git_init_done'))).rejects.toBeInstanceOf(InjectedCrash);
    // 与 umask 无关地构造「宽 .git」
    await safe.chmod(w.io, gitDirOf(w), 0o755);
    const j = await readJournal(w.h);
    expect(j).toMatchObject({ kind: 'ok', value: { phase: 'planned' } }); // 尚未写 initialized
    expect(await modeOf(gitDirOf(w))).toBe(0o755);

    const o = await boot(w);
    expect(o.kind).toBe('ready');
    expect(await modeOf(gitDirOf(w))).toBe(0o700);
    expect(git(w, ['rev-parse', '--verify', '-q', 'refs/heads/rsi'])).toMatch(/^[0-9a-f]{40}$/);
    expect(await readJournal(w.h)).toEqual({ kind: 'absent' });
  });

  it('planned_nonempty_symlinked_git_is_not_followed — .git 被换成指向外部目录的链接:不 chmod 目标,结论 git_symlink', async () => {
    const w = await makeWorld('d3b-p2-link-');
    await expect(boot(w, crashAt('bootstrap:git_init_done'))).rejects.toBeInstanceOf(InjectedCrash);
    const moved = path.join(w.dir, 'moved-git');
    await safe.rename(w.io, gitDirOf(w), moved);
    await safe.chmod(w.io, moved, 0o755);
    await safe.symlink(w.io, moved, gitDirOf(w));
    const o = await boot(w);
    expect(o).toMatchObject({ kind: 'invalid', why: 'git_symlink' });
    expect(await modeOf(moved)).toBe(0o755); // 链接目标没被动过
  });
});

describe('锁与续做', () => {
  it('lock_lost_before_tighten_does_not_chmod — 收紧前复核锁:丢锁 → 抛 lock_lost,.git 保持原样(不在无锁时写)', async () => {
    const w = await makeWorld('d3b-lock-');
    const state = { lost: false };
    const locks = {
      personal: {
        assertHeld: async (): Promise<void> => {
          if (state.lost) throw new RsiLockError('lock_lost');
        },
      },
    };
    await expect(
      openPersonalRepo(
        repoDeps(w, {
          onStep: async (s) => {
            if (s !== 'bootstrap:git_init_done') return;
            await safe.chmod(w.io, gitDirOf(w), 0o755); // 与 umask 无关地构造宽 .git
            state.lost = true;
          },
        }),
        locks,
        BOOT_OPTS,
      ),
    ).rejects.toMatchObject({ kind: 'lock_lost' });
    expect(await modeOf(gitDirOf(w))).toBe(0o755);
  });

  it('complete_only_resume_tightens_wide_git_dir — committed 阶段被杀且 .git 被放宽:complete_only 续做先收紧再校验,完成并 0700', async () => {
    const w = await makeWorld('d3b-co-');
    await expect(boot(w, crashAt('journal:committed'))).rejects.toBeInstanceOf(InjectedCrash);
    await safe.chmod(w.io, gitDirOf(w), 0o755);
    const o = await withLock(w, (locks) =>
      openPersonalRepo(repoDeps(w), locks, { mode: 'complete_only' }),
    );
    expect(o.kind).toBe('ready');
    expect(await modeOf(gitDirOf(w))).toBe(0o700);
  });
});

describe('收紧点③:体检(openPersonalRepo / commitPersonal,写侧)', () => {
  it('open_tightens_wide_git_dir_then_ready — 宽 .git 的既有仓库:写侧打开先收紧再校验', async () => {
    const w = await makeWorld('d3b-p3-open-');
    await setupRepo(w);
    await safe.chmod(w.io, gitDirOf(w), 0o755);
    const o = await withLock(w, (locks) => openPersonalRepo(repoDeps(w), locks, READ_OPTS));
    expect(o.kind).toBe('ready');
    expect(await modeOf(gitDirOf(w))).toBe(0o700);
  });

  it('commit_tightens_wide_git_dir — commitPersonal 同样先收紧(并且提交成功)', async () => {
    const w = await makeWorld('d3b-p3-commit-');
    await setupRepo(w);
    await safe.chmod(w.io, gitDirOf(w), 0o755);
    const r = await withLock(w, (locks) =>
      commitPersonal(
        repoDeps(w),
        locks,
        spec('2', [...BASE_FILES, { path: 'rules/x.md', content: 'x\n' }]),
      ),
    );
    expect(r.status).toBe('committed');
    expect(await modeOf(gitDirOf(w))).toBe(0o700);
  });

  it('already_tight_git_dir_is_not_written — 已是 0700:体检零写入(不 chmod、不进写审计)', async () => {
    const w = await makeWorld('d3b-p3-noop-');
    await setupRepo(w);
    const audit: string[] = [];
    const w2: World = {
      ...w,
      h: { ...w.h, io: { ...w.h.io, writeAudit: (op: string) => void audit.push(op) } },
    };
    const o = await withLock(w2, (locks) => openPersonalRepo(repoDeps(w2), locks, READ_OPTS));
    expect(o.kind).toBe('ready');
    expect(audit.filter((a) => a.includes('tightenPersonalGitDir'))).toEqual([]);
  });

  it('wide_git_dir_chmod_is_audited_once — 对照:确实收紧时写审计恰记一次', async () => {
    const w = await makeWorld('d3b-p3-audit-');
    await setupRepo(w);
    await safe.chmod(w.io, gitDirOf(w), 0o755);
    const audit: string[] = [];
    const w2: World = {
      ...w,
      h: { ...w.h, io: { ...w.h.io, writeAudit: (op: string) => void audit.push(op) } },
    };
    await withLock(w2, (locks) => openPersonalRepo(repoDeps(w2), locks, READ_OPTS));
    expect(audit.filter((a) => a === 'home.tightenPersonalGitDir')).toHaveLength(1);
  });

  it('unopenable_wide_git_dir_is_not_audited — 属主本人、模式 0311(lstat 宽、O_RDONLY 打开失败):不 chmod、零审计(审计只记确实要 chmod 的那一次)', async () => {
    const w = await makeWorld('d3b-p3-noopen-');
    await setupRepo(w);
    // root 不受属主读位限制,打得开 0311:这个分支在 root 下造不出来。不静默 return(那会把「没执行」记成通过):前置条件不满足就显式失败(验证机都是普通用户)
    expect(process.getuid?.(), '本用例须以非特权用户运行(root 打得开 0311)').not.toBe(0);
    await safe.chmod(w.io, gitDirOf(w), 0o311);
    const audit: string[] = [];
    const h2 = { ...w.h, io: { ...w.h.io, writeAudit: (op: string) => void audit.push(op) } };
    try {
      expect(await tightenRepoGitDir(h2)).toEqual({ result: 'skipped_unsafe' });
      expect(await modeOf(gitDirOf(w))).toBe(0o311);
      expect(audit.filter((a) => a.includes('tightenPersonalGitDir'))).toEqual([]);
    } finally {
      await safe.chmod(w.io, gitDirOf(w), 0o700); // 让临时目录能被清理
    }
  });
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
    const hs = await readText(path.join(REPO_ROOT, 'src/rsi/personal/home-state.ts'));
    expect(hs).not.toMatch(/onOpened|TightenTestSeam/);
    expect(hs.match(/tightenPersonalGitDir\(/g)).toHaveLength(1);
    expect(hs).toContain('return tightenPersonalGitDir(ctx, true);');
    const hits = execFileSync('grep', ['-rlE', 'onOpened|TightenTestSeam', 'src'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    })
      .split('\n')
      .filter((l) => l !== '');
    expect(hits).toEqual(['src/io/home-fs.ts']);
  });
});

describe('git_dir_mode 与读侧只读', () => {
  it('git_dir_mode_structure_check_fails_for_wide_git — 结构校验对宽 .git 失败(不改盘);0700 通过(正向对照)', async () => {
    const w = await makeWorld('d3b-mode-');
    await setupRepo(w);
    const closed = createClosedGit(w.h, await ensureEmptyDir(w.h), () => NOW);
    expect(await checkRepoStructure(w.h, closed)).toEqual({ ok: true });
    for (const wide of [0o755, 0o710, 0o701, 0o770, 0o777]) {
      await safe.chmod(w.io, gitDirOf(w), wide);
      expect(await checkRepoStructure(w.h, closed), wide.toString(8)).toEqual({
        ok: false,
        why: 'git_dir_mode',
        detail: wide.toString(8),
      });
      expect(await modeOf(gitDirOf(w))).toBe(wide); // 校验本身零写入
    }
  });

  it('read_side_loose_git_dir_reports_unreadable_zero_write — inspect / readRecorded 对宽 .git 只报告 git_dir_mode,不 chmod', async () => {
    const w = await makeWorld('d3b-read-');
    await setupRepo(w);
    await safe.chmod(w.io, gitDirOf(w), 0o755);
    expect(await inspectPersonalRepo(repoDeps(w))).toEqual({
      kind: 'invalid',
      why: 'git_dir_mode',
    });
    const r = await withLock(w, (locks) =>
      readRecordedPersonalFiles(repoDeps(w), locks, ['rules']),
    );
    expect(r).toMatchObject({ status: 'invalid', why: 'git_dir_mode' });
    expect(await modeOf(gitDirOf(w))).toBe(0o755);
  });

  it('foreign_owned_git_dir_not_touched — 属主不是当前 uid:不 chmod(返回 skipped_foreign_owner);结构校验仍报 git_dir_mode', async () => {
    const w = await makeWorld('d3b-foreign-');
    await setupRepo(w);
    await safe.chmod(w.io, gitDirOf(w), 0o755);
    const real = process.getuid?.() ?? 0;
    // 非 root 造不出他人所有的目录:只在此处替换 getuid,用后立即还原(先例:test/io/home-fs-state-dir.test.ts)
    // eslint-disable-next-line no-restricted-syntax
    const spy = vi.spyOn(process, 'getuid').mockReturnValue(real + 1);
    expect(await tightenRepoGitDir(w.h)).toEqual({ result: 'skipped_foreign_owner' });
    spy.mockRestore();
    expect(await modeOf(gitDirOf(w))).toBe(0o755);
    const closed = createClosedGit(w.h, await ensureEmptyDir(w.h), () => NOW);
    expect(await checkRepoStructure(w.h, closed)).toMatchObject({ ok: false, why: 'git_dir_mode' });
  });

  it('tighten_results_cover_absent_ok_tightened — 缺失 = absent;0700 = ok 且不动;宽 = tightened 一次后 ok(幂等)', async () => {
    const w = await makeWorld('d3b-results-');
    expect(await tightenRepoGitDir(w.h)).toEqual({ result: 'absent' });
    await setupRepo(w);
    expect(await tightenRepoGitDir(w.h)).toEqual({ result: 'ok' });
    await safe.chmod(w.io, gitDirOf(w), 0o775);
    expect(await tightenRepoGitDir(w.h)).toEqual({
      result: 'tightened',
      applied: true,
      from: 0o775,
    });
    expect(await tightenRepoGitDir(w.h)).toEqual({ result: 'ok' });
    expect(await modeOf(gitDirOf(w))).toBe(0o700);
  });
});

describe('umask 三值:init、commit、gc 之后 .git 仍 0700', () => {
  it.each([0o077, 0o022])('umask %s:建仓 + 提交 + gc → .git 0700、结构校验通过', async (mask) => {
    const w = await makeWorld(`d3b-umask-${mask.toString(8)}-`);
    await underUmask(mask, async () => {
      await setupRepo(w);
      const r = await withLock(w, (locks) =>
        commitPersonal(
          repoDeps(w),
          locks,
          spec('2', [...BASE_FILES, { path: 'rules/y.md', content: 'y\n' }]),
        ),
      );
      expect(r.status).toBe('committed');
      expect(gitRaw(w, ['gc', '-q']).status).toBe(0);
    });
    expect(await modeOf(gitDirOf(w))).toBe(0o700);
    const closed = createClosedGit(w.h, await ensureEmptyDir(w.h), () => NOW);
    expect(await checkRepoStructure(w.h, closed)).toEqual({ ok: true });
  });

  it('umask 0277(owner 无写位):git 可能无法建仓——fail-closed:要么建成且 .git 0700,要么失败;任何结局都不留下对组 / 其他人开放的 .git', async () => {
    const w = await makeWorld('d3b-umask-277-');
    const out = await underUmask(0o277, () =>
      boot(w).then(
        (r) => ({ r }),
        (e: unknown) => ({ e }),
      ),
    );
    if ('r' in out && out.r.kind === 'ready') {
      // 报告就绪 = 真有 0700 的 .git(不许「ready 但目录缺失 / 偏宽」)
      expect(await exists(gitDirOf(w))).toBe(true);
      expect(await modeOf(gitDirOf(w))).toBe(0o700);
    } else if (await exists(gitDirOf(w))) {
      // 失败(返回非 ready 或抛错)时才允许目录缺失;若留下了目录也不得对组 / 其他人开放
      expect((await modeOf(gitDirOf(w))) & 0o077).toBe(0);
    }
  });
});
