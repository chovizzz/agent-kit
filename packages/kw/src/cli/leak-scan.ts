import { redactedFailure, runSealed, verifySealed } from '../leakscan/runner.js';
import { PathGuard } from '../paths/guard.js';
import { KwError } from '../ports/errors.js';
import { canonicalJson } from '../util/hash.js';
import { endpointFromEnv } from './compose.js';
import type { CliHost } from './host.js';
import { readConfig } from './status.js';

/**
 * `kw leak-scan run|verify`(CONTRACT §19.20;S5.5-c2)。
 *
 * - 旗标全部显式、无默认路径、**没有**任何 `--skip-*` / `--no-selftest`;未知旗标 / 缺值 / 重复 / 相对路径 -> 参数错误(退出码 2,reason 固定)。
 * - `run`:`--config --samples --capture-root --control-root --tool-worktree --external-out --run-id`,其后 `--` 接目标子命令
 *   (只许 `build` / `eval` / `eval-judge`;`--config` 由本命令统一追加,子命令参数里再给 -> 参数错误)。`data_dir` / `storage_root` 从配置读
 *   (配置里没有 `external_out`,所以它也是显式旗标)。真 key / 端点与目标子命令走同一来源(`model.api_key_env` / `model.endpoint_env`)。
 * - 输出:stdout 一行固定字段 JSON;命中 -> `E_LEAK_SCAN_HIT`(3),失败 -> `E_LEAK_SCAN_FAILED`(3)。**统一脱敏**:
 *   任何异常只出封闭 reason(本模块签发的原样,其余一律 `internal`),不打印 stack / message / cause,不带路径与词。
 * - 所有 I/O 经注入的 `CliHost`(`leakScan` 端口集合);不读 process。
 */

const RUN_FLAGS = [
  '--config',
  '--samples',
  '--capture-root',
  '--control-root',
  '--tool-worktree',
  '--external-out',
  '--run-id',
] as const;
const VERIFY_FLAGS = ['--control-root', '--run-id', '--seal-id'] as const;
const CHILD_COMMANDS: ReadonlySet<string> = new Set(['build', 'eval', 'eval-judge']);
/** 目标子命令的环境:只带这些名字(外加配置里的 key / 端点变量),不继承宿主。 */
const ENV_ALLOW = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL'] as const;
const PATH_FLAGS: ReadonlySet<string> = new Set([
  '--config',
  '--samples',
  '--capture-root',
  '--control-root',
  '--tool-worktree',
  '--external-out',
]);

class Usage extends Error {}

type Parsed =
  | { kind: 'run'; flags: Map<string, string>; child: string[] }
  | { kind: 'verify'; flags: Map<string, string> };

function parse(argv: readonly string[]): Parsed {
  const sub = argv[0];
  if (sub !== 'run' && sub !== 'verify') throw new Usage();
  const allowed: readonly string[] = sub === 'run' ? RUN_FLAGS : VERIFY_FLAGS;
  const flags = new Map<string, string>();
  let k = 1;
  for (; k < argv.length; k++) {
    const a = argv[k] as string;
    if (a === '--') break;
    const v = argv[k + 1];
    if (!allowed.includes(a) || flags.has(a) || v === undefined || v.startsWith('--') || v === '')
      throw new Usage();
    if (PATH_FLAGS.has(a) && !v.startsWith('/')) throw new Usage();
    flags.set(a, v);
    k++;
  }
  if (!allowed.every((f) => flags.has(f))) throw new Usage();
  if (sub === 'verify') {
    if (k < argv.length) throw new Usage();
    return { kind: 'verify', flags };
  }
  if (k >= argv.length) throw new Usage();
  const child = argv.slice(k + 1);
  const first = child[0];
  if (first === undefined || !CHILD_COMMANDS.has(first)) throw new Usage();
  if (child.some((t) => t === '--config' || t.startsWith('--config='))) throw new Usage();
  return { kind: 'run', flags, child };
}

const out = (host: CliHost, fields: Record<string, unknown>): void =>
  host.stdout(canonicalJson(fields) + '\n');

function failed(host: CliHost, e: unknown): number {
  const f = redactedFailure(e);
  out(host, {
    outcome: 'failed',
    reason: f.reason,
    ...(f.detail === undefined ? {} : { detail: f.detail }),
  });
  const err = new KwError('E_LEAK_SCAN_FAILED', { reason: f.reason });
  host.stderr(`error: ${err.code} ${canonicalJson(err.detail)}\n`);
  return err.exitCode;
}

export async function cmdLeakScan(host: CliHost, argv: readonly string[]): Promise<number> {
  let p: Parsed;
  try {
    p = parse(argv);
  } catch {
    host.stderr(`error: E_CONFIG ${canonicalJson({ path: 'argv', reason: 'leak_scan_usage' })}\n`);
    return new KwError('E_CONFIG').exitCode;
  }
  try {
    const ls = host.leakScan;
    if (ls === undefined) throw new Error('leak_scan_host');
    const f = (n: string): string => p.flags.get(n) as string;
    const guard = (tool: string): PathGuard =>
      // 注入方用无 git 豁免的配置(控制目录 / 捕获根 / 自测探针都不许在 git 树内)
      new PathGuard({ fs: host.fs, uid: host.uid, toolRepoRoot: tool, allowInsideGit: false });
    if (p.kind === 'verify') {
      const r = await verifySealed({
        fs: ls.fs,
        guard: guard(host.toolRepoRoot),
        uid: host.uid,
        control_root: f('--control-root'),
        run_id: f('--run-id'),
        seal_id: f('--seal-id'),
      });
      out(host, {
        outcome: 'verified',
        run_id: r.run_id,
        seal_id: r.seal_id,
        pass_sha256: r.pass_sha256,
      });
      return 0;
    }
    const { cfg, configPath } = await readConfig(host, f('--config'));
    const keyName = cfg.model.api_key_env;
    const epName = cfg.model.endpoint_env;
    const env: Record<string, string> = {};
    for (const n of [
      ...ENV_ALLOW,
      ...(keyName === undefined ? [] : [keyName]),
      ...(epName === undefined ? [] : [epName]),
    ]) {
      const v = host.env[n];
      if (typeof v === 'string') env[n] = v;
    }
    const [sub, ...rest] = p.child as [string, ...string[]];
    const tool = f('--tool-worktree');
    const r = await runSealed({
      run_location: 'local',
      run_id: f('--run-id'),
      fs: ls.fs,
      guard: guard(tool),
      uid: host.uid,
      clock: host.clock,
      ids: ls.ids,
      // 与目标子命令同一来源:配置里的 key / 端点环境变量(取不到 -> 词表缺失 -> 失败,不降级)
      keySource: () => (keyName === undefined ? '' : (host.env[keyName] ?? '')),
      endpoint: endpointFromEnv(cfg, host),
      samplesPath: f('--samples'),
      capture_root: f('--capture-root'),
      control_root: f('--control-root'),
      tool_worktree: tool,
      data_dir: cfg.paths.data_dir,
      storage_root: cfg.storage.local.root,
      external_out: f('--external-out'),
      child: {
        file: ls.node,
        args: [...ls.childArgsPrefix, sub, '--config', configPath, ...rest],
        cwd: host.cwd,
        env,
      },
      node: ls.node,
      probe_entry: ls.probeEntry,
      signal: ls.signal ?? new AbortController().signal,
      makeCapture: ls.makeCapture,
      watch: ls.watch,
    });
    if (r.outcome === 'hit') {
      out(host, { outcome: 'hit', hits: r.hits, hits_truncated: r.hits_truncated });
      const err = new KwError('E_LEAK_SCAN_HIT', {});
      host.stderr(`error: ${err.code} ${canonicalJson(err.detail)}\n`);
      return err.exitCode;
    }
    out(host, {
      outcome: 'passed',
      run_id: r.run_id,
      seal_id: r.seal_id,
      pass_sha256: r.pass_sha256,
      child_exit_code: r.child_exit_code,
    });
    return 0;
  } catch (e) {
    return failed(host, e);
  }
}
