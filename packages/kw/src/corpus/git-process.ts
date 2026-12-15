/**
 * `GitObjects` 的真实现:经既有 `ProcessRunner`(不新增子进程驱动、不扩 NET_ALLOW)只跑 `git cat-file <type> <oid>`。
 * 不用 archive / show / checkout / ls-tree:属性、eol、textconv、路径引用都会改变或遮蔽字节;树由调用方从原始树对象解析并复核对象号。
 * 真 `git` 路径的行为由 `test/corpus/git-drill.test.ts`(临时仓库、真 spawn)演练。
 */
import { KwError } from '../ports/errors.js';
import { FsNotFoundError } from '../ports/fs.js';
import type { FsPort } from '../ports/fs.js';
import type { ProcessRunner } from '../ports/process.js';
import { GitObjectError } from './git-port.js';
import type { GitObjects } from './git-port.js';
import { isStrictAbsPath } from './path-shape.js';

export type GitProcessOpts = {
  runner: ProcessRunner;
  /** 只用 `lstat`(不跟随链接)核对对象库布局;不读对象、不写。 */
  fs: FsPort;
  /** 对象库目录(`<repo>/.git` 或裸仓库目录)的绝对规范路径:经 `--git-dir` 显式给出,不向上搜索、不碰工作树。 */
  gitDir: string;
  /** 解析 `git` 可执行文件用的 PATH 值(由组合根从宿主环境取;本模块不读环境)。 */
  pathEnv: string;
  /** 单次读取的超时(毫秒),缺省 30 秒。 */
  timeoutMs?: number;
};

const HEX40 = /^[0-9a-f]{40}$/;

/**
 * 仓库本地配置里「能让 git 读工作树 / 读任意文件 / 起外部程序」的键(`git config --get-regexp` 对完整键名做 ERE 匹配,段名与变量名已小写):
 * include / includeIf(被包含的文件可在工作树里)、filter.*(smudge / clean / process)、diff.*.textconv / command、
 * core.fsmonitor / hooksPath / worktree / attributesFile / excludesFile / sshCommand / gitProxy / askPass / pager / editor / alternateRefsCommand、
 * extensions.worktreeConfig(会再读 config.worktree)、credential.*、uploadpack.packObjectsHook、remote.*.uploadpack / receivepack / vcs。
 * 本地配置本身允许存在(普通仓库都有 core.* / remote.*),只拒这一类键(CONTRACT §19.13)。
 */
export const DENIED_LOCAL_CONFIG_KEYS =
  '^(include|includeif)\\.|^filter\\.|^diff\\..*\\.(textconv|command)$|^credential\\.|' +
  '^core\\.(fsmonitor|hookspath|worktree|attributesfile|excludesfile|sshcommand|gitproxy|askpass|pager|editor|alternaterefscommand)$|' +
  '^extensions\\.worktreeconfig$|^uploadpack\\.packobjectshook$|^remote\\..*\\.(uploadpack|receivepack|vcs)$';

export function createGitObjects(o: GitProcessOpts): GitObjects {
  // 严格绝对形状(无空段 / `.` / `..` / 尾斜杠):尾斜杠会让 lstat 跟随目录链接,使下面的布局检查失效
  if (!isStrictAbsPath(o.gitDir))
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
  // 首次启动 git 之前:对象库布局只能是「自包含的普通目录」。commondir(链接 worktree / 共享公共目录)与 alternates / http-alternates(外部对象库)
  // 会让 git 从所选对象库目录**之外**读配置或对象,对象号复核只能证明返回字节正确,限制不了 git 去哪里读;gitDir / objects 是符号链接同理。
  // 一律 lstat(不跟随):悬空链接、目录、文件都算「存在」;lstat 出现非「缺失」错误也拒(fail-closed)。成功后缓存;拒绝不缓存。
  // MUTATION-ANCHOR: M-RC-REPO-LAYOUT
  let layoutChecked = false;
  const checkLayout = async (): Promise<void> => {
    if (layoutChecked) return;
    const kindOf = async (p: string): Promise<string | null> => {
      try {
        return (await o.fs.lstat(p)).kind;
      } catch (e) {
        if (e instanceof FsNotFoundError) return null;
        throw new KwError('E_REAL_CORPUS_GATE', { reason: 'repo_layout' });
      }
    };
    const refuse = (): never => {
      throw new KwError('E_REAL_CORPUS_GATE', { reason: 'repo_layout' });
    };
    if ((await kindOf(o.gitDir)) !== 'dir') refuse();
    if ((await kindOf(`${o.gitDir}/objects`)) !== 'dir') refuse();
    // `<gitDir>/config` 存在则必须是普通文件:链接(含悬空)/ 目录 / 其它一律拒(git 打开 config 时会跟随链接,`--no-includes` 不管这个);
    // 缺失放行(git 把缺失的 config 当空配置,不会去别处读;已在真 git 上核对:探测退出码 1、cat-file 正常)
    const cfg = await kindOf(`${o.gitDir}/config`);
    if (cfg !== null && cfg !== 'file') refuse();
    for (const rel of ['commondir', 'objects/info/alternates', 'objects/info/http-alternates'])
      if ((await kindOf(`${o.gitDir}/${rel}`)) !== null) refuse();
    // objects 的两个固定子目录若存在也必须是目录(不是指向库外的链接);扇出目录与单个 pack 文件不枚举(见 CONTRACT §19.13 的已知限制)
    for (const rel of ['objects/pack', 'objects/info']) {
      const k = await kindOf(`${o.gitDir}/${rel}`);
      if (k !== null && k !== 'dir') refuse();
    }
    layoutChecked = true;
  };
  // 首次读取前、cat-file 之前:仓库本地配置不得含 include / 外部程序类键;读取失败也拒(fail-closed)。成功后缓存(同一对象库不重复探测)
  let configChecked = false;
  const checkLocalConfig = async (): Promise<void> => {
    if (configChecked) return;
    const r = await o.runner.run(
      {
        file: 'git',
        args: [
          '-c',
          'protocol.allow=never',
          '--git-dir',
          o.gitDir,
          'config',
          '--no-includes',
          '--local',
          '--get-regexp',
          DENIED_LOCAL_CONFIG_KEYS,
        ],
        cwd: '/',
        env,
        stdin: '',
        maxStdoutBytes: 4096,
      },
      AbortSignal.timeout(timeoutMs),
    );
    // 只有「退出码 1 = 无匹配」放行;0(有命中)、超限、中止、无法启动、其它退出码一律拒
    if (r.kind !== 'exited' || r.code !== 1 || r.stdout.length !== 0)
      throw new KwError('E_REAL_CORPUS_GATE', { reason: 'repo_config' });
    configChecked = true;
  };
  return {
    async readObject(type, oid, maxBytes) {
      // 对象号形状先于子进程:拒绝以 `-` 开头的参数注入与 ref 名(`HEAD`、`main:path`)
      if (!HEX40.test(oid)) throw new GitObjectError('failed');
      await checkLayout();
      await checkLocalConfig();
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
