/**
 * `GitObjects` 的真实现:经既有 `ProcessRunner`(不新增子进程驱动、不扩 NET_ALLOW)只跑 `git cat-file <type> <oid>`。
 * 不用 archive / show / checkout / ls-tree:属性、eol、textconv、路径引用都会改变或遮蔽字节;树由调用方从原始树对象解析并复核对象号。
 */
import { KwError } from '../ports/errors.js';
import type { ProcessRunner } from '../ports/process.js';
import type { GitObjects } from './git-port.js';

export type GitProcessOpts = {
  runner: ProcessRunner;
  /** 对象库目录(`<repo>/.git` 或裸仓库目录)的绝对规范路径:经 `--git-dir` 显式给出,不向上搜索、不碰工作树。 */
  gitDir: string;
  /** 解析 `git` 可执行文件用的 PATH 值(由组合根从宿主环境取;本模块不读环境)。 */
  pathEnv: string;
  timeoutMs?: number;
};

export function createGitObjects(o: GitProcessOpts): GitObjects {
  void o;
  throw new KwError('E_INTERNAL', { stub: true });
}
