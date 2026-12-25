// 上架材料查仓库 tag 用的 git 适配层(CONTRACT §21.8)。固定 URL 不等于固定来源:`url.*.insteadOf` 能改写
// 显式给出的地址,所以每次都在仓库外的一次性空目录里跑,系统、全局、仓库与环境变量里的 git 配置一律不读。
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HUB_REPO_URL, lsRemoteArgs, tagCommitFromLsRemote } from './hub-material.mjs';

/** @typedef {(file: string, args: string[], options: import('node:child_process').ExecFileSyncOptions) => Buffer | string} GitExec */

/**
 * 在隔离目录里执行一组 git 命令,结束即删。`GIT_` 开头的环境变量全部丢弃后只放回下面几项。
 * @template T
 * `exec` 是执行端口,只为离线测试可换,生产调用不传。
 * @param {{ env?: NodeJS.ProcessEnv; tmpRoot?: string; exec?: GitExec }} options
 * @param {(git: (args: readonly string[]) => string) => T} use
 * @returns {T}
 */
export function withIsolatedGit(
  { env = process.env, tmpRoot = tmpdir(), exec = execFileSync },
  use,
) {
  const root = realpathSync(tmpRoot);
  // GIT_CEILING_DIRECTORIES 按 `:` 拆列表:路径里带 `:` 就表达不了真正的上界,宁可拒绝也不放行
  // MUTATION-ANCHOR: M-HUB-GIT-CEILING-COLON
  if (root.includes(':')) throw new Error('hub-git:tmp-root-colon');
  const dir = mkdtempSync(join(root, 'kw-hub-git-'));
  try {
    const empty = join(dir, 'gitconfig');
    writeFileSync(empty, '');
    const clean = {
      ...Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith('GIT_'))),
      HOME: dir,
      XDG_CONFIG_HOME: dir,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: empty,
      // 临时目录本身落在某个检出里时,也不向上发现它的仓库配置
      GIT_CEILING_DIRECTORIES: root,
      GIT_TERMINAL_PROMPT: '0',
    };
    return use((args) =>
      exec('git', [...args], {
        cwd: dir,
        env: clean,
        stdio: ['ignore', 'pipe', 'pipe'],
      }).toString('utf8'),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * 仓库里该版本 tag 指向的提交;tag 缺失、或指向的不是提交对象 = null;查询失败一律抛。
 * `url` 只为离线测试可换,生产调用不传。
 * @param {string} version
 * @param {{ url?: string; env?: NodeJS.ProcessEnv; tmpRoot?: string; exec?: GitExec }} [options]
 */
export function remoteTagCommit(version, { url = HUB_REPO_URL, ...options } = {}) {
  const args = lsRemoteArgs(version).map((a) => (a === HUB_REPO_URL ? url : a));
  return withIsolatedGit(options, (git) => {
    const sha = tagCommitFromLsRemote(git(args), version);
    if (sha === null) return null;
    // ls-remote 不给对象类型:取回这个 ref 再问。期间 tag 被移走则对象不存在,cat-file 抛错
    git(['init', '-q', '--bare', 'probe']);
    git(['-C', 'probe', 'fetch', '-q', '--depth=1', '--no-tags', url, args[2]]);
    return git(['-C', 'probe', 'cat-file', '-t', sha]).trim() === 'commit' ? sha : null;
  });
}
