/**
 * `GitObjects` 的真实现:经既有 `ProcessRunner`(不新增子进程驱动、不扩 NET_ALLOW)只跑 `git cat-file <type> <oid>`。
 * 不用 archive / show / checkout / ls-tree:属性、eol、textconv、路径引用都会改变或遮蔽字节;树由调用方从原始树对象解析并复核对象号。
 * 真 `git` 路径的行为由 `test/corpus/git-drill.test.ts`(临时仓库、真 spawn)演练。
 */
import { KwError } from '../ports/errors.js';
import type { ProcessRunner } from '../ports/process.js';
import { GitObjectError } from './git-port.js';
import type { GitObjects } from './git-port.js';

export type GitProcessOpts = {
  runner: ProcessRunner;
  /** 对象库目录(`<repo>/.git` 或裸仓库目录)的绝对规范路径:经 `--git-dir` 显式给出,不向上搜索、不碰工作树。 */
  gitDir: string;
  /** 解析 `git` 可执行文件用的 PATH 值(由组合根从宿主环境取;本模块不读环境)。 */
  pathEnv: string;
  /** 单次读取的超时(毫秒),缺省 30 秒。 */
  timeoutMs?: number;
};

const HEX40 = /^[0-9a-f]{40}$/;

export function createGitObjects(o: GitProcessOpts): GitObjects {
  // 绝对且规范(无 `.` / `..` 段):字符串级的路径判断不会被绕过
  if (!o.gitDir.startsWith('/') || o.gitDir.split('/').some((c) => c === '.' || c === '..'))
    throw new KwError('E_REAL_CORPUS_GATE', { reason: 'repo' });
  // 完整环境(不继承宿主):系统 / 全局配置关闭(防 textconv、别名、凭据助手、replace 之外的行为改变),
  // 不取 replace 对象(否则字节可被替换引用换掉)、不触发懒取(部分克隆会联网)、不提示、不抢可选锁
  const env: Record<string, string> = {
    PATH: o.pathEnv,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    // 零联网:旧版 git 会忽略 GIT_NO_LAZY_FETCH,故再禁用全部传输协议(部分克隆的 promisor 懒取也要走传输)
    // 空白名单 = 不允许任何传输(注意不是名为 none 的协议)
    GIT_ALLOW_PROTOCOL: '',
    GIT_PROTOCOL_FROM_USER: '0',
  };
  const timeoutMs = o.timeoutMs ?? 30_000;
  return {
    async readObject(type, oid, maxBytes) {
      // 对象号形状先于子进程:拒绝以 `-` 开头的参数注入与 ref 名(`HEAD`、`main:path`)
      if (!HEX40.test(oid)) throw new GitObjectError('failed');
      const r = await o.runner.run(
        {
          file: 'git',
          args: ['-c', 'protocol.allow=never', '--git-dir', o.gitDir, 'cat-file', type, oid],
          cwd: '/',
          env,
          stdin: '',
          maxStdoutBytes: maxBytes,
        },
        AbortSignal.timeout(timeoutMs),
      );
      switch (r.kind) {
        case 'exited':
          // 非 0 退出(对象不存在 / 类型不符 / 仓库不可读):stderr 已被端口丢弃,统一按「缺失」
          if (r.code !== 0) throw new GitObjectError('missing');
          return r.stdout;
        case 'output_too_large':
          throw new GitObjectError('too_large');
        default:
          throw new GitObjectError('failed');
      }
    },
  };
}
