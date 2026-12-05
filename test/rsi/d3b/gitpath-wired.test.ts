/**
 * D3b(契约 W0-34〔占位号〕第 3、4 条):gitPath 接线与能力键。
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
import { readText } from '../../../src/io/read-fs.js';
import * as safe from '../../../src/io/safe-fs.js';
import { productionAutoPorts } from '../../../src/rsi/auto/deps.js';
import { resolveGitPath, resolveWiredGitPath } from '../../../src/rsi/auto/git-path.js';
import { PRODUCTION_CAPABILITY_TABLE } from '../../../src/rsi/assemble-worker.js';
import type { RsiEarlyContext } from '../../../src/rsi/types.js';
import { REPO_ROOT } from '../../helpers/tmp.js';
import { makeWorld, setupRepo, slowTests } from '../personal/repo-helpers.js';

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
    // fp_key 不在本块(调用点归 D3d):不得被顺手加进来
    expect([...RSI_ASSEMBLY_CAPS]).not.toContain('fp_key');
  });
});

describe('生产读组装的 recorded 缺省接线', () => {
  const ctxFor = (home: string, tmp: string, cwd: string): RsiEarlyContext =>
    ({
      argv: [],
      overlayPath: undefined,
      explicitRoot: undefined,
      env: { KIT_TMP: tmp, KIT_REAL_HOME_OVERRIDE: home, PATH: '/usr/bin:/bin' },
      cwd,
      stdout: () => undefined,
      stderr: () => undefined,
      isTty: true,
    }) as RsiEarlyContext;

  it('recorded_read_wired_after_tight — 收紧后的私有仓库:缺省组装读到真值;.git 被放宽 → 适配器拒绝(读侧不修,不 chmod)', async () => {
    const w = await makeWorld('d3b-wired-');
    const head = await setupRepo(w); // 经 bootstrap:.git 已是 0700
    const ports = await productionAutoPorts(ctxFor(w.home, w.dir, w.dir));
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
  });
});

describe('生产写组装接线(源码锚点)', () => {
  it('deps_write_passes_resolveWiredGitPath_and_production_spawn', async () => {
    const src = await readText(path.join(REPO_ROOT, 'src/rsi/auto/deps-write.ts'));
    expect(src).toMatch(/gitPath:\s*\(\)\s*=>\s*resolveWiredGitPath\(\)/);
    expect(src).toMatch(/gitSpawn:\s*productionGitSpawn/);
  });
});
