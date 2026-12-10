/**
 * D3b(契约 W0-34第 3、4 条):gitPath 接线与能力键。
 *  - `resolveWiredGitPath`:只在 `gitdir_tight` 为真时才解析(缺席 = null 且**不调**解析函数);
 *  - 能力键 `gitdir_tight` / `gitpath_wired` 在契约能力表与生产集合里同为真;
 *  - 生产读组装(`productionAutoPorts`)的 `recorded` 缺省接线:`.git` 收紧后读到真值,宽 `.git` 时适配器拒绝(读侧不修);
 *  - 生产写组装(`deps-write.ts`)把同一解析函数与 spawn 出口传给 `assembleWriteAdapters`(源码级锚点:没有行为级入口不起整套 `[rsi]` 配置)。
 */
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  RSI_ASSEMBLY_CAPS,
  RSI_PRODUCTION_WIRED_CAPS,
} from '../../../src/contracts/rsi-phase-caps.js';
import { createIoContext } from '../../../src/io/paths.js';
import { lstat, readText } from '../../../src/io/read-fs.js';
import * as safe from '../../../src/io/safe-fs.js';
import { productionAutoPorts } from '../../../src/rsi/auto/deps.js';
import { productionWritePorts } from '../../../src/rsi/auto/deps-write.js';
import { resolveGitPath, resolveWiredGitPath } from '../../../src/rsi/auto/git-path.js';
import { PRODUCTION_CAPABILITY_TABLE } from '../../../src/rsi/assemble-worker.js';
import { commitPersonal, openPersonalRepo } from '../../../src/rsi/personal/commit.js';
import { ownerRepoFingerprint, personalHome } from '../../../src/rsi/personal/home-state.js';
import type { RsiEarlyContext } from '../../../src/rsi/types.js';
import { baseCtx, REPO_ROOT } from '../../helpers/tmp.js';
import { ID } from '../auto/auto-fixture.js';
import {
  BOOT_OPTS,
  makeWorld,
  repoDeps,
  setupRepo,
  slowTests,
  spec,
  withLock,
  type World,
} from '../personal/repo-helpers.js';
import { rec } from '../personal/transition-fixture.js';
import { makeRoFx, type RoFx } from '../ro-fixture.js';

slowTests();

describe('resolveWiredGitPath', () => {
  it('gitdir_tight_absent_does_not_resolve — 能力集合缺 gitdir_tight → null,解析函数一次都不调(负向)', async () => {
    const resolve = vi.fn(async () => '/usr/bin/git');
    expect(await resolveWiredGitPath(new Set(['gitpath_wired', 'taint_scan']), resolve)).toBeNull();
    expect(await resolveWiredGitPath(new Set(), resolve)).toBeNull();
    expect(resolve).not.toHaveBeenCalled();
  });

  it('gitdir_tight_present_resolves_once — 能力在 → 恰调一次解析函数并原样返回(含 null = 解析不到)(正向对照)', async () => {
    const hit = vi.fn(async () => '/usr/bin/git');
    expect(await resolveWiredGitPath(new Set(['gitdir_tight']), hit)).toBe('/usr/bin/git');
    expect(hit).toHaveBeenCalledTimes(1);
    const miss = vi.fn(async () => null);
    expect(await resolveWiredGitPath(new Set(['gitdir_tight']), miss)).toBeNull();
    expect(miss).toHaveBeenCalledTimes(1);
  });

  it('production_default_equals_resolveGitPath — 缺省参数 = 契约生产集合 + 真解析', async () => {
    expect(await resolveWiredGitPath()).toBe(await resolveGitPath());
  });
});

describe('能力键', () => {
  it('capability_keys_gitdir_tight_and_gitpath_wired_true_in_table_and_set — 新键在全集里;表与生产集合逐项一致且为真', () => {
    for (const k of ['gitdir_tight', 'gitpath_wired'] as const) {
      expect(RSI_ASSEMBLY_CAPS).toContain(k);
      expect(PRODUCTION_CAPABILITY_TABLE[k]).toBe(true);
      expect(RSI_PRODUCTION_WIRED_CAPS.has(k)).toBe(true);
    }
    // fp_key 不在 D3b(调用点归 D3d):D3b 合并时不得出现;D3d(W0-40第 7 条)作为独立键加入,真假由 c1b-assemble 的 pin 列表钉住
    expect([...RSI_ASSEMBLY_CAPS].filter((k) => k === 'fp_key')).toEqual(['fp_key']);
  });
});

describe('生产读组装的 recorded 缺省接线', () => {
  const ctxFor = (
    home: string,
    tmp: string,
    cwd: string,
    writeAudit?: (op: string, p: string) => void,
  ): RsiEarlyContext =>
    ({
      argv: [],
      overlayPath: undefined,
      explicitRoot: undefined,
      env: { KIT_TMP: tmp, KIT_REAL_HOME_OVERRIDE: home, PATH: '/usr/bin:/bin' },
      cwd,
      stdout: () => undefined,
      stderr: () => undefined,
      isTty: true,
      ...(writeAudit !== undefined ? { writeAudit } : {}),
    }) as RsiEarlyContext;

  it('recorded_read_wired_after_tight — 收紧后的私有仓库:缺省组装读到真值;.git 被放宽 → 适配器拒绝(读侧不修,不 chmod)', async () => {
    const w = await makeWorld('d3b-wired-');
    const head = await setupRepo(w); // 经 bootstrap:.git 已是 0700
    const audit: string[] = [];
    const ports = await productionAutoPorts(
      ctxFor(w.home, w.dir, w.dir, (op) => void audit.push(op)),
    );
    const resolved = await resolveGitPath();
    const r = await ports.recorded.readCommit(head);
    if (resolved === null) {
      // 这台机器的固定候选里没有合规 git:保持未装配(fail-closed),不假装成功
      expect(r).toEqual({ kind: 'unreadable', why: 'not_wired' });
      return;
    }
    expect(r).toMatchObject({ kind: 'ok' });
    await safe.chmod(w.io, path.join(w.h.repoDir, '.git'), 0o755);
    const r2 = await ports.recorded.readCommit(head);
    expect(r2.kind).toBe('unreadable');
    expect(r2).not.toEqual({ kind: 'unreadable', why: 'not_wired' }); // 是适配器的预检拒绝,不是没接线
    // 读侧不修:拒绝之后 .git 仍是 0755,且没有任何收紧审计(若适配器先 chmod 再拒绝,这里会红)
    expect((await lstat(path.join(w.h.repoDir, '.git'))).mode & 0o777).toBe(0o755);
    expect(audit.filter((a) => a.includes('tighten'))).toEqual([]);
  });
});

describe('生产写组装 productionWritePorts 的锁外预读(行为级)', () => {
  /** 在 makeRoFx 的假 HOME / 合规 `[rsi] repo` 之上建私有仓库,并提交一条真实的候选记录(经 bootstrap:.git 已是 0700) */
  const seedRecorded = async (f: RoFx): Promise<World> => {
    await safe.chmod(f.fx, f.home, 0o700);
    // 造数上下文的 KIT_TMP 取 f.dir:home-fs 要求假 HOME 严格位于 KIT_TMP 之下(生产入口仍用 f.env:home / tmp 为兄弟目录)
    const io = createIoContext({
      cwd: REPO_ROOT,
      env: { KIT_TMP: f.dir, KIT_STATE_DIR: path.join(f.dir, 'state'), PATH: baseCtx().execPath },
    });
    const w: World = {
      dir: f.dir,
      io,
      home: f.home,
      h: personalHome(io, f.home),
      rsiRepo: f.repo,
      ownerFp: await ownerRepoFingerprint(f.repo),
    };
    const r = await withLock(w, async (locks) => {
      const open = await openPersonalRepo(repoDeps(w), locks, BOOT_OPTS);
      if (open.kind !== 'ready') throw new Error(`bootstrap 后应为 ready:${JSON.stringify(open)}`);
      return commitPersonal(
        repoDeps(w),
        locks,
        spec(
          '1',
          [{ path: `lifecycle/${ID}.json`, content: JSON.stringify(rec('canary')) }],
          'transition',
          [ID],
        ),
      );
    });
    if (r.status !== 'committed') throw new Error(`首次提交失败:${JSON.stringify(r)}`);
    return w;
  };

  it('write_pre_read_wired_after_tight — 收紧后:peekRecord 读到记录;.git 被放宽 → 拒绝且不改盘(零收紧审计);复原后又读到(正向对照)', async () => {
    const f = await makeRoFx('d3b-wired-w-');
    const w = await seedRecorded(f);
    const audit: string[] = [];
    const ctx = {
      argv: [],
      overlayPath: undefined,
      explicitRoot: undefined,
      env: f.env,
      cwd: f.dir,
      stdout: () => undefined,
      stderr: () => undefined,
      isTty: true,
      writeAudit: (op: string) => void audit.push(op),
    } as unknown as RsiEarlyContext;
    const ports = await productionWritePorts(ctx);
    const peek = ports.peekRecord;
    if (peek === undefined) throw new Error('[rsi] 开启时写组装应接入 peekRecord');
    const gitDir = path.join(w.h.repoDir, '.git');
    const modeOf = async (): Promise<number> => (await lstat(gitDir)).mode & 0o777;
    expect(await modeOf()).toBe(0o700);
    const r = await peek(ID);
    if ((await resolveGitPath()) === null) {
      // 这台机器的固定候选里没有合规 git:保持未装配(fail-closed,恒 invalid),不假装成功
      expect(r.kind).toBe('invalid');
      return;
    }
    expect(r).toMatchObject({ kind: 'ok', record: { id: ID } });
    await safe.chmod(w.io, gitDir, 0o755);
    const r2 = await peek(ID);
    expect(r2.kind).toBe('invalid'); // 适配器预检拒绝宽 .git:绝不当成 missing / absent
    expect(await modeOf()).toBe(0o755); // 读侧不修
    expect(audit.filter((a) => a.includes('tighten'))).toEqual([]);
    await safe.chmod(w.io, gitDir, 0o700);
    expect(await peek(ID)).toMatchObject({ kind: 'ok', record: { id: ID } }); // 对照:拒绝只因 .git 宽
  });
});

describe('生产写组装接线(源码锚点)', () => {
  it('deps_write_passes_resolveWiredGitPath_and_production_spawn', async () => {
    const src = await readText(path.join(REPO_ROOT, 'src/rsi/auto/deps-write.ts'));
    expect(src).toMatch(/gitPath:\s*\(\)\s*=>\s*resolveWiredGitPath\(\)/);
    expect(src).toMatch(/gitSpawn:\s*productionGitSpawn/);
  });
});
