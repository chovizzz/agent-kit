/**
 * KW7 7a 安装形态下的 `ToolRepoRoot`(CONTRACT §21.4,订正 §1.3 规则 2)。
 * 判定只经 `resolveToolRepoRoot`;`cli/bin.ts` 只调它(静态断言)。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RecordingFs } from '../../src/fs/recording-fs.js';
import { PathGuard, resolveToolRepoRoot } from '../../src/paths/guard.js';
import { KwError } from '../../src/ports/errors.js';
import { PKG_ROOT } from '../helpers/deps.js';
import { MemFs } from '../helpers/mem-fs.js';

const USER_REPO = '/work/app';
const INSTALLED = `${USER_REPO}/node_modules/@chovizzz/kw`;

function world(): { mem: MemFs; rec: RecordingFs } {
  const mem = new MemFs(1000);
  mem.mkdirp(`${USER_REPO}/.git`);
  mem.writeFile(`${USER_REPO}/src/secret.md`, 'user file');
  mem.mkdirp(`${INSTALLED}/dist/cli`);
  mem.mkdirp(`${INSTALLED}/examples/synthetic`);
  mem.mkdirp('/repo/.git');
  mem.mkdirp('/repo/packages/kw/dist/cli');
  return { mem, rec: new RecordingFs(mem) };
}

describe('M-DIST-TOOLROOT-INSTALLED:安装形态 ToolRepoRoot = 包目录', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-TOOLROOT-INSTALLED
  it('外层有 .git 的 node_modules/@chovizzz/kw -> installed,根 = 包目录;使用者仓库里零访问', async () => {
    const { rec } = world();
    expect(await resolveToolRepoRoot(rec, INSTALLED)).toEqual({
      form: 'installed',
      root: INSTALLED,
    });
    // 只对包目录做了一次 realpath;没有向上找 .git(使用者仓库的 .git 与文件都未被触及)
    expect(rec.events).toEqual([{ op: 'realpath', path: INSTALLED }]);
    expect(rec.touching(`${USER_REPO}/.git`)).toEqual([]);
    expect(rec.touching(`${USER_REPO}/src`)).toEqual([]);
  });

  it('安装形态下夹具根在 ToolRepoRoot 内,输出目标仍受规则 3 约束(使用者仓库里的输出 -> E_PATH_IN_GIT_TREE)', async () => {
    const { mem, rec } = world();
    const { root } = await resolveToolRepoRoot(rec, INSTALLED);
    const guard = new PathGuard({ fs: mem, uid: 1000, toolRepoRoot: root, allowInsideGit: false });
    let code = 'NO_ERROR';
    try {
      await guard.checkOutput(`${USER_REPO}/out`);
    } catch (e) {
      if (!(e instanceof KwError)) throw e;
      code = e.code;
    }
    expect(code).toBe('E_PATH_IN_GIT_TREE');
    expect(`${root}/examples/synthetic`.startsWith(`${root}/`)).toBe(true);
  });

  it('经符号链接指向 node_modules 内的包目录 -> 按 realpath 判为 installed,根为 realpath', async () => {
    const { mem, rec } = world();
    mem.symlink(INSTALLED, '/opt/kw');
    expect(await resolveToolRepoRoot(rec, '/opt/kw')).toEqual({
      form: 'installed',
      root: INSTALLED,
    });
  });

  it('组件恰为 node_modules 才算(node_modules_x / x-node_modules 不算)', async () => {
    const { mem, rec } = world();
    mem.mkdirp('/repo2/.git');
    mem.mkdirp('/repo2/node_modules_x/kw');
    expect(await resolveToolRepoRoot(rec, '/repo2/node_modules_x/kw')).toEqual({
      form: 'checkout',
      root: '/repo2',
    });
  });

  it('realpath 抛错 -> 启动失败(抛出),不退回包目录自身', async () => {
    const { rec } = world();
    await expect(resolveToolRepoRoot(rec, '/nowhere/kw')).rejects.toThrow();
  });

  it('检出形态:规则 2 原样(向上找第一个含 .git 的目录;找不到为包目录自身)', async () => {
    const { mem, rec } = world();
    expect(await resolveToolRepoRoot(rec, '/repo/packages/kw')).toEqual({
      form: 'checkout',
      root: '/repo',
    });
    mem.mkdirp('/loose/kw');
    expect(await resolveToolRepoRoot(rec, '/loose/kw')).toEqual({
      form: 'checkout',
      root: '/loose/kw',
    });
  });

  it('cli/bin.ts 只经 resolveToolRepoRoot 取工具根(不再直接调 findToolRepoRoot)', () => {
    const src = readFileSync(join(PKG_ROOT, 'src', 'cli', 'bin.ts'), 'utf8');
    expect(src).toContain('resolveToolRepoRoot(fs, pkgRoot)');
    expect(src).not.toMatch(/\bfindToolRepoRoot\b/);
  });
});
