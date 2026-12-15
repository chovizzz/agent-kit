import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { realSpawn } from '../setup/real-spawn.js';
import { DENIED_LOCAL_CONFIG_KEYS } from '../../src/corpus/git-process.js';
import { PKG_ROOT } from './deps.js';

/** 临时目录:KIT_TMP 优先,否则 os.tmpdir()。 */
export const tmpRoot = (prefix: string): string =>
  mkdtempSync(join(process.env['KIT_TMP'] ?? tmpdir(), prefix));

function listTs(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? listTs(p) : p.endsWith('.ts') ? [p] : [];
  });
}

/** 把 src/** 用 typescript.transpileModule 转成 ESM JS(说明符本就是 .js),供子进程 import;不含 yaml 依赖链。 */
export function transpileSrc(outDir: string): string {
  const src = join(PKG_ROOT, 'src');
  for (const f of listTs(src)) {
    const out = join(outDir, 'src', f.slice(src.length + 1).replace(/\.ts$/, '.js'));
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

/** 演练临时目录的统一前缀(与 git-drill.test.ts 的 `mkdtemp` 一致):所有绝对路径参数 / 工作目录必须落在其下。 */
export const drillRootPrefix = (): string => join(process.env['KIT_TMP'] ?? tmpdir(), 'kw-drill-');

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

const bad = (what: string): never => {
  throw new Error(`spawnGitForDrill: ${what}`);
};
/** 绝对路径参数:规范(无空段 / `.` / `..`)且落在演练临时目录下。 */
function assertUnderRoot(p: string, what: string): void {
  const root = drillRootPrefix();
  if (
    !p.startsWith(root) ||
    p
      .split('/')
      .slice(1)
      .some((c) => c === '' || c === '.' || c === '..')
  )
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

/**
 * 正向放行(**spawn 之前**,按子命令校验完整 argv;任何不符一律抛错,不触发真实 spawn):
 * - 只允许 `git`;子命令之前只允许 `-c protocol.allow=never` 与 `--git-dir <演练目录下的绝对路径>`(各至多一次);
 * - 每个子命令一个固定形状(下面的 switch),路径参数只能是安全相对路径(不以 `-` 开头、无 `..`)或演练目录下的绝对路径;
 *   不存在「其余参数放行」:`--filters` / `--textconv` / `-p` / `--upload-pack` / `--exec` / `--template` / `--ssh` 等都因形状不符被拒;
 * - `clone` 只放行 `clone -q --no-checkout --filter=blob:none file://<演练目录下> <演练目录下>`;
 * - `config` 只放行两个 uploadpack 键 = `true`,或适配器的本地配置键探测(`--no-includes --local --get-regexp <键集>`);
 * - `cwd` 与 `env` 必须显式给出:`cwd` 为 `/`(适配器)或演练目录下;`env` 的键只能在白名单内(不含 `GIT_DIR` / `GIT_WORK_TREE` / `GIT_EXEC_PATH` / `GIT_SSH*` / `LD_*` 等)。
 */
export function assertGitDrillArgs(
  file: string,
  args: readonly string[],
  options: { cwd?: unknown; env?: unknown } = {},
): void {
  if (file !== 'git') bad('only git is allowed');
  // cwd 与 env 都必须显式给出(缺省会继承宿主的工作目录 / 环境):cwd 为 `/`(适配器)或演练目录下;env 的键只能在白名单内
  if (typeof options.cwd !== 'string') bad('cwd must be explicit');
  else if (options.cwd !== '/') assertUnderRoot(options.cwd, 'cwd');
  if (typeof options.env !== 'object' || options.env === null || Array.isArray(options.env))
    bad('env must be explicit');
  else
    for (const k of Object.keys(options.env as Record<string, unknown>))
      if (!ALLOWED_ENV.has(k)) bad(`env ${k} not allowed`);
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
      return shape(
        rest,
        rest.length === 2 && ['commit', 'tree', 'blob'].includes(rest[0] ?? '') && isOid(rest[1]),
        sub,
      );
    case 'config': {
      if (
        rest.length === 4 &&
        rest[0] === '--no-includes' &&
        rest[1] === '--local' &&
        rest[2] === '--get-regexp' &&
        rest[3] === DENIED_LOCAL_CONFIG_KEYS
      )
        return;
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
      assertUnderRoot((rest[3] as string).slice('file://'.length), 'clone source');
      return assertUnderRoot(rest[4] as string, 'clone target');
    }
    default:
      return bad(`subcommand not allowed: ${sub}`);
  }
}

type SpawnFn = typeof realSpawn;

/** 构造演练用 spawn:`inner` 只在 `assertGitDrillArgs` 通过后才被调用(测试可注入桩,断言拒绝时一次都没调);强制 `shell: false`。 */
export function makeDrillSpawn(inner: SpawnFn): SpawnFn {
  return ((file: string, args: readonly string[], options: object) => {
    assertGitDrillArgs(file, args, options as { cwd?: unknown; env?: unknown });
    return (inner as (f: string, a: readonly string[], o: object) => ReturnType<SpawnFn>)(
      file,
      args,
      { ...options, shell: false },
    );
  }) as SpawnFn;
}

/** 真 git 演练(test/corpus/git-drill.test.ts)用的窄 spawn:不是原始 spawn(与 offline.test 钉住的「谁引用 real-spawn」配合)。 */
export const spawnGitForDrill: SpawnFn = makeDrillSpawn(realSpawn);
