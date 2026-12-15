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

/** 真 git 演练允许的子命令(本地、不联网)。 */
const GIT_DRILL_SUBCOMMANDS = new Set([
  'init',
  'add',
  'rm',
  'commit',
  'config',
  'rev-parse',
  'rev-list',
  'hash-object',
  'update-index',
  'replace',
  'count-objects',
  'cat-file',
  'clone',
]);
const GIT_OPTIONS_WITH_VALUE = new Set(['-c', '--git-dir', '-C']);

/** 取 git 的子命令:跳过前置选项(`-c k=v`、`--git-dir x` 带值,其余 `-x` 不带值)。找不到 -> null。 */
export function gitSubcommandOf(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (GIT_OPTIONS_WITH_VALUE.has(a)) i++;
    else if (!a.startsWith('-')) return a;
  }
  return null;
}

/** `git config` 只允许演练需要的两个键(源仓库开放部分克隆过滤)。 */
const GIT_DRILL_CONFIG_KEYS = new Set(['uploadpack.allowFilter', 'uploadpack.allowAnySHA1InWant']);
/** 允许的 `-c`(只有适配器自己带的禁传输配置;演练不替被测适配器补禁网配置,只放行它自己给出的)。 */
const GIT_DRILL_C_VALUES = new Set(['protocol.allow=never']);

/**
 * 正向放行:在**触发真实 spawn 之前**拒绝一切不在白名单内的调用。
 * - 只允许 `git`;子命令须在白名单内;前置 `-c` 只放行 `protocol.allow=never`;
 * - `clone` 只放行固定形状 `clone -q --no-checkout --filter=blob:none file://<绝对路径> <目标>`(源只能是 `file://` 本地仓库,目标不含 `:`);
 * - `config` 只允许两个 uploadpack 键;其余子命令不允许 `--upload-pack` / `--receive-pack` / `--exec*` / `--ssh` / `--template` 等会启动外部程序的选项。
 */
export function assertGitDrillArgs(file: string, args: readonly string[]): void {
  if (file !== 'git') throw new Error('spawnGitForDrill: only git is allowed');
  // 子命令之前只允许 `-c <白名单值>` 与 `--git-dir <路径>`;任何别的前置选项(含 --exec-path=)一律拒
  let at = 0;
  for (; at < args.length && (args[at] as string).startsWith('-'); at++) {
    const a = args[at] as string;
    if (a === '-c' && GIT_DRILL_C_VALUES.has(args[at + 1] ?? '')) at++;
    else if (a === '--git-dir' && at + 1 < args.length) at++;
    else throw new Error('spawnGitForDrill: leading option not allowed');
  }
  const sub = gitSubcommandOf(args);
  if (sub === null || !GIT_DRILL_SUBCOMMANDS.has(sub))
    throw new Error(`spawnGitForDrill: subcommand not allowed: ${String(sub)}`);
  const rest = args.slice(args.indexOf(sub) + 1);
  if (sub === 'clone') {
    const ok =
      rest.length === 5 &&
      rest[0] === '-q' &&
      rest[1] === '--no-checkout' &&
      rest[2] === '--filter=blob:none' &&
      (rest[3] as string).startsWith('file:///') &&
      !(rest[4] as string).includes(':');
    if (!ok) throw new Error('spawnGitForDrill: clone shape not allowed');
    return;
  }
  if (sub === 'config' && !GIT_DRILL_CONFIG_KEYS.has(rest[0] ?? ''))
    throw new Error('spawnGitForDrill: config key not allowed');
  for (const a of rest) {
    if (/^--(upload-pack|receive-pack|exec|ssh|template|git-dir|work-tree|config)/.test(a))
      throw new Error('spawnGitForDrill: option not allowed');
    if (a.includes('://')) throw new Error('spawnGitForDrill: url not allowed');
  }
}

/**
 * 真 git 演练(test/corpus/git-drill.test.ts)用的窄 spawn:只允许 `git` + 本地子命令白名单、`file://` 或本地路径,
 * 强制 `shell: false`;越界在 spawn 之前抛错。不是原始 spawn(与 offline.test 钉住的「谁引用 real-spawn」配合)。
 */
export const spawnGitForDrill: typeof realSpawn = ((
  file: string,
  args: readonly string[],
  options: object,
) => {
  assertGitDrillArgs(file, args);
  return (
    realSpawn as (f: string, a: readonly string[], o: object) => ReturnType<typeof realSpawn>
  )(file, args, { ...options, shell: false });
}) as typeof realSpawn;
