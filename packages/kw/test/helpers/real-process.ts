import {
  accessSync,
  constants as fsConstants,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { realSpawn } from '../setup/real-spawn.js';
import { DENIED_LOCAL_CONFIG_KEYS } from '../../src/corpus/git-process.js';
import { isStrictAbsPath } from '../../src/corpus/path-shape.js';
import { PKG_ROOT } from './deps.js';
import type { Spawned } from '../../src/remote/ssh-transport.js';

/** 临时目录:KIT_TMP 优先,否则 os.tmpdir()。 */
export const tmpRoot = (prefix: string): string =>
  mkdtempSync(join(process.env['KIT_TMP'] ?? tmpdir(), prefix));

function listTs(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? listTs(p) : p.endsWith('.ts') ? [p] : [];
  });
}

function transpileOne(f: string, out: string): void {
  mkdirSync(dirname(out), { recursive: true });
  const r = ts.transpileModule(readFileSync(f, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2023,
      verbatimModuleSyntax: true,
    },
  });
  writeFileSync(out, r.outputText);
}

const jsOut = (outDir: string, src: string, f: string): string =>
  join(outDir, 'src', f.slice(src.length + 1).replace(/\.ts$/, '.js'));

/** 把 src/** 用 typescript.transpileModule 转成 ESM JS(说明符本就是 .js),供子进程 import;不含 yaml 依赖链。 */
export function transpileSrc(outDir: string): string {
  const src = join(PKG_ROOT, 'src');
  for (const f of listTs(src)) transpileOne(f, jsOut(outDir, src, f));
  writeFileSync(join(outDir, 'package.json'), '{"type":"module"}');
  return join(outDir, 'src');
}

/**
 * 只转译入口(相对 src 的 .ts 路径)的相对导入闭包(import / export ... from / 动态 import 的相对说明符,`.js` 对应 `.ts`)。
 * 与 transpileSrc 同一份转译选项与输出布局;入口或任一相对导入找不到源文件时抛错(不静默跳过)。返回输出的 src 目录。
 * `src` 缺省是本包的 src/;只有闭包用例自己造的临时源码树传别的目录。
 */
export function transpileClosure(
  outDir: string,
  entry: string,
  src: string = join(PKG_ROOT, 'src'),
): string {
  const seen = new Set<string>();
  const todo = [join(src, entry)];
  while (todo.length > 0) {
    const f = todo.pop() as string;
    if (seen.has(f)) continue;
    seen.add(f);
    const text = readFileSync(f, 'utf8'); // 缺失即抛 ENOENT
    for (const m of ts.preProcessFile(text, true, true).importedFiles) {
      if (!m.fileName.startsWith('.')) continue;
      const target = join(dirname(f), m.fileName).replace(/\.js$/, '.ts');
      if (!target.startsWith(src + '/'))
        throw new Error(`transpileClosure: import escapes src: ${m.fileName}`);
      todo.push(target);
    }
  }
  for (const f of seen) transpileOne(f, jsOut(outDir, src, f));
  writeFileSync(join(outDir, 'package.json'), '{"type":"module"}');
  return join(outDir, 'src');
}

/** 子进程断网桩(与测试进程同一份实现);runNode 无条件带 `--import` 它,调用方不能选择不带。 */
export const OFFLINE_PRELOAD = join(PKG_ROOT, 'test', 'setup', 'offline-preload.mjs');

export function runNode(
  script: string,
  args: string[],
): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const c = realSpawn(
      process.execPath,
      ['--import', pathToFileURL(OFFLINE_PRELOAD).href, script, ...args],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let out = '';
    let err = '';
    c.stdout?.on('data', (d: Buffer) => (out += d.toString()));
    c.stderr?.on('data', (d: Buffer) => (err += d.toString()));
    c.on('close', (code) => resolve({ code, out, err }));
  });
}

/** 演练临时目录的统一前缀(与 `allocDrillRoot` 一致):演练根必须是 `<KIT_TMP 或 tmpdir>` 的直接子目录,名字以它开头。 */
export const drillRootPrefix = (): string => join(process.env['KIT_TMP'] ?? tmpdir(), 'kw-drill-');

/**
 * 已登记的演练根(本次实际分配 / 声明的目录):所有绝对路径参数与 cwd 必须位于其中之一**之内**(path.relative 判定),
 * 只靠名字前缀不够——`<根>-evil` 与 `kw-drill-other` 同样匹配前缀,却不是本次演练的目录。
 */
const drillRoots = new Set<string>();
/** 登记一个演练根(可尚不存在,供桩用例使用):须是严格绝对路径、`<KIT_TMP 或 tmpdir>` 的直接子目录、名字以 `kw-drill-` 开头。返回该路径。 */
export function registerDrillRoot(p: string): string {
  const prefix = drillRootPrefix();
  if (!isStrictAbsPath(p) || dirname(p) !== dirname(prefix) || !basename(p).startsWith('kw-drill-'))
    throw new Error('registerDrillRoot: not a drill root');
  drillRoots.add(p);
  return p;
}
/** 分配并登记一个新的演练根(真 `mkdtemp`)。 */
export function allocDrillRoot(): string {
  return registerDrillRoot(mkdtempSync(drillRootPrefix()));
}

const OID = /^[0-9a-f]{40}$/;
const REL_PATH = /^[A-Za-z0-9._][A-Za-z0-9._/-]*$/;
const COMMIT_MSG = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,31}$/;
const CONFIG_KEYS = new Set(['uploadpack.allowFilter', 'uploadpack.allowAnySHA1InWant']);
/**
 * 子进程环境的正向白名单(显式给出,不继承宿主):只有这些变量名可以出现;
 * `GIT_DIR` / `GIT_WORK_TREE` / `GIT_CONFIG*`(除 NOSYSTEM / GLOBAL)/ `GIT_EXEC_PATH` / `GIT_SSH*` / `LD_*` 等一律不在其中。
 */
const ALLOWED_ENV = new Set([
  'PATH',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_CONFIG_GLOBAL',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_NO_LAZY_FETCH',
  'GIT_TERMINAL_PROMPT',
  'GIT_OPTIONAL_LOCKS',
  'GIT_ALLOW_PROTOCOL',
  'GIT_PROTOCOL_FROM_USER',
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_AUTHOR_DATE',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
  'GIT_COMMITTER_DATE',
]);

/**
 * 隔离类变量必须存在且值固定(缺失即拒,不靠 git 的缺省):系统配置关、全局配置 /dev/null、`GIT_PROTOCOL_FROM_USER=0`。
 * `GIT_ALLOW_PROTOCOL` 按命令形状固定(见 `allowProtocolFor`)。`GIT_EXEC_PATH` 不在白名单内(不继承、不允许给出)。
 */
const FIXED_ENV: Record<string, string> = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_PROTOCOL_FROM_USER: '0',
};
/** 传输协议白名单:只有「本地 clone」形状放行 `file`;其余一律空(一个协议都不许,与适配器的环境一致)。 */
const allowProtocolFor = (info: ArgvInfo): string => (info.clone ? 'file' : '');

/**
 * 演练用的 git 只来自这份固定候选表(第一个存在的可执行普通文件),**不读继承的 `process.env.PATH`**:
 * 测试进程的 PATH 被改(前置假 `git`、相对项、空项)不影响选择。解析不到 git 即拒(fail-closed)。
 */
export const DRILL_GIT_CANDIDATES: readonly string[] = Object.freeze([
  '/usr/bin/git',
  '/opt/homebrew/bin/git',
  '/usr/local/bin/git',
]);
const defaultIsExecutableFile = (p: string): boolean => {
  try {
    if (!statSync(p).isFile()) return false;
    accessSync(p, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
};
/** 不带缓存的选择函数(`probe` 可注入以便用 spy 断言只探测候选表里的路径)。 */
export function resolveDrillGit(probe: (p: string) => boolean = defaultIsExecutableFile): string {
  for (const cand of DRILL_GIT_CANDIDATES) if (probe(cand)) return cand;
  throw new Error('spawnGitForDrill: git not found in the trusted candidate locations');
}
let fixedGit: string | null = null;
const resolveFixed = (): { path: string; git: string } => {
  fixedGit ??= resolveDrillGit();
  return { path: drillPathFor(fixedGit), git: fixedGit };
};
/** 固定 PATH:选中的 git 所在目录 + `/usr/bin:/bin`(全是绝对目录,与继承的 PATH 无关)。 */
function drillPathFor(git: string): string {
  return [...new Set([dirname(git), '/usr/bin', '/bin'])].join(':');
}
/** 演练里所有 git 调用必须使用的 PATH 值(测试构造 env / `pathEnv` 时取它)。 */
export const drillPath = (): string => resolveFixed().path;

const bad = (what: string): never => {
  throw new Error(`spawnGitForDrill: ${what}`);
};
/** 绝对路径参数:严格形状(无空段 / `.` / `..` / 尾斜杠),且按 `path.relative` 位于某个已登记的演练根之内(前缀伪装 `<根>-evil` 不算)。 */
function assertUnderRoot(p: string, what: string): void {
  if (!isStrictAbsPath(p)) return bad(`${what} outside drill root`);
  for (const root of drillRoots) {
    const rel = relative(root, p);
    if (rel === '' || (rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel))) return;
  }
  bad(`${what} outside drill root`);
}
/** 位置参数里的相对路径:不以 `-` 开头、不绝对、无 `..`、无 `:`(不会被当成选项 / 远端 / rev:path)。 */
function assertRel(p: string | undefined, what: string): void {
  if (p === undefined || !REL_PATH.test(p) || p.split('/').some((c) => c === '..' || c === ''))
    bad(`${what} not a safe relative path`);
}
const isOid = (p: string | undefined): boolean => p !== undefined && OID.test(p);
const shape = (rest: readonly string[], ok: boolean, sub: string): void => {
  if (!ok) bad(`${sub} argv shape not allowed (${rest.length} args)`);
};

/** 校验并复制 spawn 上下文:`cwd` 与 `env` 只读取一次;返回冻结的快照(之后只把它交给 spawn,不再使用调用方的对象)。 */
function checkContext(
  cwdIn: unknown,
  envIn: unknown,
  info: ArgvInfo,
): { cwd: string; env: Readonly<Record<string, string>> } {
  // cwd 与 env 都必须显式给出(缺省会继承宿主的工作目录 / 环境):
  // cwd 为 `/` 只配「带演练目录内 --git-dir 的只读适配器形状」(cat-file / 本地配置键探测),其余(含全部写命令)cwd 必须在演练目录下
  if (typeof cwdIn !== 'string') return bad('cwd must be explicit');
  const cwd = cwdIn;
  if (cwd === '/') {
    if (!info.gitDir || !info.readOnlyAdapter)
      bad('cwd / only for read-only adapter shapes with --git-dir');
  } else assertUnderRoot(cwd, 'cwd');
  if (typeof envIn !== 'object' || envIn === null || Array.isArray(envIn))
    return bad('env must be explicit');
  // 只收自有键(继承的可枚举键会被 Node 的 spawn 一并带入,一律拒);每个值只读一次,须是不含 NUL 的字符串;
  // 隔离变量的值固定;交给 spawn 的是新建并冻结的对象
  const src = envIn as Record<string, unknown>;
  const env: Record<string, string> = {};
  for (const k in src) {
    if (!Object.prototype.hasOwnProperty.call(src, k)) return bad(`env ${k} inherited`);
    const v = src[k];
    if (!ALLOWED_ENV.has(k)) return bad(`env ${k} not allowed`);
    if (typeof v !== 'string' || v.includes('\0')) return bad(`env ${k} value not a string`);
    if (FIXED_ENV[k] !== undefined && v !== FIXED_ENV[k]) return bad(`env ${k} value not allowed`);
    env[k] = v;
  }
  // 固定值必须存在(缺失即拒);协议白名单按形状固定;PATH 必须逐字等于固定 PATH
  for (const [k, v] of Object.entries(FIXED_ENV))
    if (env[k] !== v) bad(`env ${k} missing or not fixed`);
  if (env['GIT_ALLOW_PROTOCOL'] !== allowProtocolFor(info))
    bad('env GIT_ALLOW_PROTOCOL missing or not fixed for this command');
  if (env['PATH'] !== resolveFixed().path) bad('env PATH missing or not the fixed PATH');
  return { cwd, env: Object.freeze(env) };
}

type ArgvInfo = {
  /** 带了演练目录内的 `--git-dir`。 */
  gitDir: boolean;
  /** 适配器的只读形状(`cat-file` / 本地配置键探测):只有它们可以用 cwd `/`。 */
  readOnlyAdapter: boolean;
  /** 本地 clone 形状:唯一放行 `file` 传输的形状。 */
  clone: boolean;
};

function checkArgv(file: string, args: readonly string[]): ArgvInfo {
  const info: ArgvInfo = { gitDir: false, readOnlyAdapter: false, clone: false };
  checkShape(file, args, info);
  return info;
}

function checkShape(file: string, args: readonly string[], info: ArgvInfo): void {
  if (file !== 'git') bad('only git is allowed');
  let at = 0;
  let sawC = false;
  let sawGitDir = false;
  for (; at < args.length && (args[at] as string).startsWith('-'); at++) {
    const a = args[at] as string;
    if (a === '-c' && !sawC && args[at + 1] === 'protocol.allow=never') {
      sawC = true;
      at++;
    } else if (a === '--git-dir' && !sawGitDir && at + 1 < args.length) {
      assertUnderRoot(args[at + 1] as string, '--git-dir');
      sawGitDir = true;
      info.gitDir = true;
      at++;
    } else bad('leading option not allowed');
  }
  const sub = args[at];
  const rest = args.slice(at + 1);
  if (sub === undefined) return bad('no subcommand');
  switch (sub) {
    case 'init':
      shape(rest, rest.length === 2 && rest[0] === '-q', sub);
      return assertRel(rest[1], 'init target');
    case 'add':
      shape(rest, rest.length >= 1, sub);
      return rest.forEach((p) => assertRel(p, 'add path'));
    case 'rm':
      shape(rest, rest.length === 2 && rest[0] === '-q', sub);
      return assertRel(rest[1], 'rm path');
    case 'commit':
      return shape(
        rest,
        rest.length === 3 && rest[0] === '-q' && rest[1] === '-m' && COMMIT_MSG.test(rest[2] ?? ''),
        sub,
      );
    case 'rev-parse': {
      shape(rest, rest.length === 1, sub);
      const r = rest[0] as string;
      if (r === 'HEAD' || isOid(r)) return;
      const m = /^([0-9a-f]{40}):(.+)$/.exec(r);
      if (m === null) return bad('rev-parse operand not allowed');
      return assertRel(m[2], 'rev-parse path');
    }
    case 'rev-list':
      return shape(
        rest,
        rest.length === 3 &&
          rest[0] === '--objects' &&
          rest[1] === '--missing=print' &&
          isOid(rest[2]),
        sub,
      );
    case 'hash-object':
      return shape(rest, rest.length === 2 && rest[0] === '-w' && rest[1] === '--stdin', sub);
    case 'update-index': {
      if (rest.length === 2 && (rest[0] === '--force-remove' || rest[0] === '--chmod=+x'))
        return assertRel(rest[1], 'update-index path');
      shape(rest, rest.length === 3 && rest[0] === '--add' && rest[1] === '--cacheinfo', sub);
      const m = /^(100644|120000|160000),([0-9a-f]{40}),(.+)$/.exec(rest[2] ?? '');
      if (m === null) return bad('cacheinfo not allowed');
      return assertRel(m[3], 'cacheinfo path');
    }
    case 'replace':
      return shape(rest, rest.length === 2 && isOid(rest[0]) && isOid(rest[1]), sub);
    case 'count-objects':
      return shape(rest, rest.length === 1 && rest[0] === '-v', sub);
    case 'cat-file':
      shape(
        rest,
        rest.length === 2 && ['commit', 'tree', 'blob'].includes(rest[0] ?? '') && isOid(rest[1]),
        sub,
      );
      info.readOnlyAdapter = true;
      return;
    case 'config': {
      if (
        rest.length === 4 &&
        rest[0] === '--no-includes' &&
        rest[1] === '--local' &&
        rest[2] === '--get-regexp' &&
        rest[3] === DENIED_LOCAL_CONFIG_KEYS
      ) {
        info.readOnlyAdapter = true;
        return;
      }
      return shape(
        rest,
        rest.length === 2 && CONFIG_KEYS.has(rest[0] ?? '') && rest[1] === 'true',
        sub,
      );
    }
    case 'clone': {
      shape(
        rest,
        rest.length === 5 &&
          rest[0] === '-q' &&
          rest[1] === '--no-checkout' &&
          rest[2] === '--filter=blob:none' &&
          (rest[3] as string).startsWith('file:///'),
        sub,
      );
      // git 把 file:// 后面按 URL 解释(百分号解码、查询 / 片段):含 `%` `?` `#` 的源一律拒,使「闸看到的路径 = git 打开的路径」
      const src = (rest[3] as string).slice('file://'.length);
      if (/[%?#]/.test(src)) bad('clone source not a plain path');
      assertUnderRoot(src, 'clone source');
      assertUnderRoot(rest[4] as string, 'clone target');
      info.clone = true;
      return;
    }
    default:
      return bad(`subcommand not allowed: ${sub}`);
  }
}

/**
 * 正向放行(**spawn 之前**,按子命令校验完整 argv;任何不符一律抛错,不触发真实 spawn):
 * - 只允许 `git`;子命令之前只允许 `-c protocol.allow=never` 与 `--git-dir <演练目录下的绝对路径>`(各至多一次);
 * - 每个子命令一个固定形状(下面的 switch),路径参数只能是安全相对路径(不以 `-` 开头、无 `..`)或演练目录下的绝对路径;
 *   不存在「其余参数放行」:`--filters` / `--textconv` / `-p` / `--upload-pack` / `--exec` / `--template` / `--ssh` 等都因形状不符被拒;
 * - `clone` 只放行 `clone -q --no-checkout --filter=blob:none file://<演练目录下> <演练目录下>`;
 * - `config` 只放行两个 uploadpack 键 = `true`,或适配器的本地配置键探测(`--no-includes --local --get-regexp <键集>`);
 * - 校验与 spawn 用同一份输入:file / args / cwd / env 各读一次并冻结成快照;
 * - 路径参数须位于**已登记的演练根**之内(`path.relative` 判定;`<根>-evil` 这类前缀伪装被拒);git 来自固定候选表,不读继承的 PATH;
 * - `cwd` 与 `env` 必须显式给出:`cwd` 为 `/`(适配器)或演练目录下;`env` 的键只能在白名单内(不含 `GIT_DIR` / `GIT_WORK_TREE` / `GIT_EXEC_PATH` / `GIT_SSH*` / `LD_*` 等)。
 */
export type DrillCall = Readonly<{
  argv: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
}>;

/**
 * 先把调用方给的 file / args / options **各读取一次**,冻结成快照(访问器 / Proxy 第二次读取返回别的值也无效),
 * 校验只看快照,返回的也是这份快照:调用方必须只把返回值交给 spawn。
 */
export function assertGitDrillArgs(file: unknown, args: unknown, options: unknown = {}): DrillCall {
  if (typeof file !== 'string') return bad('file must be a string');
  if (typeof args !== 'object' || args === null) return bad('args must be an array');
  const argv = Array.from(args as ArrayLike<unknown>);
  for (const a of argv) if (typeof a !== 'string' || a.includes('\0')) return bad('argv entry');
  Object.freeze(argv);
  if (typeof options !== 'object' || options === null) return bad('options must be explicit');
  const o = options as { cwd?: unknown; env?: unknown };
  const cwdIn = o.cwd;
  const envIn = o.env;
  const info = checkArgv(file, argv as string[]);
  const ctx = checkContext(cwdIn, envIn, info);
  return Object.freeze({ argv: argv as string[], cwd: ctx.cwd, env: ctx.env });
}

type SpawnFn = typeof realSpawn;

/** 构造演练用 spawn:`inner` 只在 `assertGitDrillArgs` 通过后才被调用(测试可注入桩,断言拒绝时一次都没调);强制 `shell: false`。 */
export function makeDrillSpawn(inner: SpawnFn): SpawnFn {
  return ((file: string, args: readonly string[], options: object) => {
    const call = assertGitDrillArgs(file, args, options);
    // 只把校验过的快照(argv / cwd / env)与固定选项交给 spawn,不再碰调用方的对象;可执行文件用固定候选表里的绝对路径
    return (inner as (f: string, a: readonly string[], o: object) => ReturnType<SpawnFn>)(
      resolveFixed().git,
      call.argv,
      {
        cwd: call.cwd,
        env: call.env,
        shell: false,
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      },
    );
  }) as unknown as SpawnFn;
}

/** 真 git 演练(test/corpus/git-drill.test.ts)用的窄 spawn:不是原始 spawn(与 offline.test 钉住的「谁引用 real-spawn」配合)。 */
export const spawnGitForDrill: SpawnFn = makeDrillSpawn(realSpawn);

/**
 * KW5 S5.5-c1:采集适配器真子进程用例用的窄 spawn:**只能**启动 `process.execPath`(启动助手 / 受控的测试子进程脚本),
 * 强制 `shell: false`;不是通用 spawn(与 offline.test 钉住的「谁引用 real-spawn」配合,不新增引用文件)。
 */
export const spawnNodeForCapture: SpawnFn = ((
  file: string,
  args: readonly string[],
  options: object,
) => {
  if (file !== process.execPath)
    throw new Error('spawnNodeForCapture: only process.execPath may be started');
  return (realSpawn as unknown as (f: string, a: readonly string[], o: object) => unknown)(
    file,
    args,
    { ...options, shell: false },
  );
}) as unknown as SpawnFn;

/** 启动脚本用例(test/ops/launch-script.test.ts)允许启动的 shell 与 ps(固定绝对路径,不查 PATH)。 */
export const LAUNCH_SHELL_CANDIDATES: readonly string[] = Object.freeze([
  '/bin/sh',
  '/bin/dash',
  '/usr/bin/dash',
  '/bin/bash',
  '/usr/bin/bash',
]);
export const LAUNCH_PS_CANDIDATES: readonly string[] = Object.freeze(['/bin/ps', '/usr/bin/ps']);

/**
 * KW5 W8:启动脚本真子进程用例用的窄 spawn:**只能**启动上面两张固定表里的程序(shell 跑脚本;ps 抓进程表),
 * 强制 `shell: false`;不是通用 spawn(与 offline.test 钉住的「谁引用 real-spawn」配合,不新增引用文件)。
 */
export const spawnForLaunchTest: SpawnFn = ((
  file: string,
  args: readonly string[],
  options: object,
) => {
  if (!LAUNCH_SHELL_CANDIDATES.includes(file) && !LAUNCH_PS_CANDIDATES.includes(file))
    throw new Error('spawnForLaunchTest: program not in the fixed launch-test table');
  return (realSpawn as unknown as (f: string, a: readonly string[], o: object) => unknown)(
    file,
    args,
    { ...options, shell: false },
  );
}) as unknown as SpawnFn;

/**
 * KW7 7h:上架材料 git 隔离用例的窄出口:只跑固定的 git,`cwd` 须在 tmp 根之下,`shell: false`,环境由调用方给全。
 * 返回去掉首尾空白的 stdout;非零退出即拒绝。
 */
export async function gitForHubTest(
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<string> {
  const rel = relative(realpathSync(tmpdir()), realpathSync(options.cwd));
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel))
    throw new Error('gitForHubTest: cwd must be under the tmp root');
  return new Promise((resolve, reject) => {
    const c = realSpawn(resolveFixed().git, [...args], {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const out: Buffer[] = [];
    c.stdout!.on('data', (b: Buffer) => out.push(b));
    c.once('error', reject);
    c.once('close', (code) =>
      code === 0
        ? resolve(Buffer.concat(out).toString('utf8').trim())
        : reject(new Error(`gitForHubTest: git exited with ${String(code)}`)),
    );
  });
}

const MKFIFO_CANDIDATES = ['/usr/bin/mkfifo', '/bin/mkfifo'] as const;

/**
 * 在**测试专用的临时目录**里建一个命名管道(Node 没有 mkfifo 的 API)。窄出口:只跑固定候选表里的 `mkfifo`,
 * 参数只有一个路径(绝对、无 NUL、必须落在 tmp 根之下、父目录已存在),`shell: false`、空环境;
 * 不是通用 spawn,不放开离线桩(桩仍拦 child_process;原始 spawn 只经 real-spawn 模块导出取用)。
 */
export async function makeFifoForTest(path: string): Promise<void> {
  const roots = [process.env['KIT_TMP'], tmpdir()].flatMap((r) => {
    if (r === undefined || r === '') return [];
    try {
      return [realpathSync(r)];
    } catch {
      return [];
    }
  });
  const under_ = (r: string, p: string): boolean => {
    const rel = relative(r, p);
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  };
  const under = (r: string): boolean => under_(r, path);
  if (typeof path !== 'string' || path.includes('\0') || !isAbsolute(path) || !roots.some(under))
    throw new Error(`makeFifoForTest: path must be an absolute path under the tmp root: ${path}`);
  // 父目录必须已存在且其 realpath 仍在 tmp 根之下(父目录是指向根外的符号链接则拒),并用解析后的父目录构造目标
  let realParent: string;
  try {
    realParent = realpathSync(dirname(path));
  } catch {
    throw new Error(`makeFifoForTest: parent directory must exist: ${path}`);
  }
  const target = join(realParent, basename(path));
  if (!roots.some((r) => relative(r, realParent) === '' || under_(r, realParent)))
    throw new Error(`makeFifoForTest: parent resolves outside the tmp root: ${path}`);
  const exe = MKFIFO_CANDIDATES.find((c) => {
    try {
      accessSync(c, fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
  if (exe === undefined) throw new Error('makeFifoForTest: no mkfifo executable found');
  await new Promise<void>((resolve, reject) => {
    const c = realSpawn(exe, [target], {
      shell: false,
      env: {},
      stdio: 'ignore',
      windowsHide: true,
    });
    c.once('error', reject);
    c.once('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`mkfifo exited with ${String(code)}`)),
    );
  });
}

/**
 * KW6 6a3:ssh 用例的字节流子进程(`remote/ssh-transport.ts` 的 `Spawned` 形状)。stderr 丢弃,`shell: false`。
 * 不是通用 spawn:只有下面三个窄出口用它。
 */
function piped(c: ReturnType<typeof realSpawn>): Spawned {
  let exited = false;
  const cbs: Array<(code: number | null) => void> = [];
  const fire = (code: number | null): void => {
    if (exited) return;
    exited = true;
    for (const cb of cbs) cb(code);
  };
  c.on('error', () => fire(null));
  c.on('close', (code) => fire(code));
  c.stdin?.on('error', () => undefined);
  return {
    write: (b) => void c.stdin?.write(b),
    end: () => void c.stdin?.end(),
    kill: () => void c.kill('SIGKILL'),
    onData: (cb) => void c.stdout?.on('data', (d: Uint8Array) => cb(new Uint8Array(d))),
    onExit: (cb) => {
      if (exited) cb(null);
      else cbs.push(cb);
    },
  };
}

/** 只能启动 `process.execPath`,且无条件带断网桩(与 runNode 同):ssh-loopback 的远端助手子进程。 */
export function spawnNodePiped(script: string, args: readonly string[]): Spawned {
  return piped(
    realSpawn(
      process.execPath,
      ['--import', pathToFileURL(OFFLINE_PRELOAD).href, script, ...args],
      {
        stdio: ['pipe', 'pipe', 'ignore'],
        shell: false,
      },
    ),
  );
}

/** ssh-sshd 用例允许启动的 ssh(固定绝对路径,不查 PATH)。 */
export const SSH_CANDIDATES: readonly string[] = Object.freeze([
  '/usr/bin/ssh',
  '/opt/homebrew/bin/ssh',
  '/usr/local/bin/ssh',
]);

/** 只能启动固定表里的 ssh,环境由调用方完整给出:ssh-sshd 的真连接。 */
export function spawnSshPiped(args: readonly string[], env: Record<string, string>): Spawned {
  const file = SSH_CANDIDATES.find((p) => defaultIsExecutableFile(p));
  if (file === undefined) throw new Error('spawnSshPiped: ssh not found in the fixed table');
  return piped(
    realSpawn(file, [...args], { stdio: ['pipe', 'pipe', 'ignore'], env, shell: false }),
  );
}

/** ssh-sshd 用例允许启动的 docker 客户端(固定绝对路径,不查 PATH)。 */
export const DOCKER_CANDIDATES: readonly string[] = Object.freeze([
  '/usr/bin/docker',
  '/usr/local/bin/docker',
  '/opt/homebrew/bin/docker',
  join(homedir(), '.local', 'bin', 'docker'),
]);
/** docker 客户端只继承这几个环境变量(找守护进程与客户端配置所需)。 */
const DOCKER_ENV_KEYS: readonly string[] = Object.freeze([
  'HOME',
  'PATH',
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
  'DOCKER_CONFIG',
  'DOCKER_CERT_PATH',
  'DOCKER_TLS_VERIFY',
]);
/** run.sh 起的一次性容器名(`kw-sshd-<小写字母数字>-<进程号>`)。 */
export const SSHD_CONTAINER = /^kw-sshd-[a-z0-9]{1,32}-[0-9]{1,10}$/;

/**
 * 只能在 run.sh 起的一次性 sshd 容器里,以 `kwpub` 身份启动镜像内固定的原始存储读写进程
 * (`/opt/kw/raw-store-serve.mjs /srv/kw`):argv 除容器名外全部固定,容器名须合 `SSHD_CONTAINER`。
 * 只供 test/sshd/ 的原始存储断言用;src/** 引用 test/** 由隔离闸拒绝。
 */
export function spawnDockerExecPiped(container: string): Spawned {
  if (!SSHD_CONTAINER.test(container)) throw new Error('spawnDockerExecPiped: container name');
  const file = DOCKER_CANDIDATES.find((p) => defaultIsExecutableFile(p));
  if (file === undefined)
    throw new Error('spawnDockerExecPiped: docker not found in the fixed table');
  const env: Record<string, string> = {};
  for (const k of DOCKER_ENV_KEYS) {
    const v = process.env[k];
    if (typeof v === 'string' && v !== '') env[k] = v;
  }
  return piped(
    realSpawn(
      file,
      [
        'exec',
        '-i',
        '-u',
        'kwpub',
        container,
        '/usr/local/bin/node',
        '/opt/kw/raw-store-serve.mjs',
        '/srv/kw',
      ],
      { stdio: ['pipe', 'pipe', 'ignore'], env, shell: false },
    ),
  );
}
