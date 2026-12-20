import { makeRegistryRootVerifier } from '../leakscan/registry-root.js';
import { redactedFailure, runSealed, verifySealed } from '../leakscan/runner.js';
import type { LeakScanSummary } from '../registry/records.js';
import { hasAttemptStart, recordScan } from '../registry/attempt.js';
import { assertSameSource } from '../registry/flags.js';
import type { RegistryDeps } from '../registry/store.js';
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
 * - `--registry-root`(可选旗标;CONTRACT §19.26-wa2):配置为真语料,或目标子命令为 `eval-judge` 且配置带 `egress.synthetic_batch` 时**必带**,
 *   并与子命令行里的 `--run-id` / `--registry-root` 字节同源(`assertSameSource`);其余(夹具)子命令**不得**带(带了 -> 参数错误)。
 *   旗标错误统一 `E_CONFIG {"path":"argv","reason":"leak_scan_usage"}`;登记根核验失败(含落在扫描面内)-> `E_REGISTRY{root}`(退出码 6),零启动。
 *   `runSealed` 结束后(passed / hit / failed)写 scan 行;stdout 增固定键 `registry`(`recorded` / `no_attempt` / `failed`;仅登记模式出现)。
 * - 输出:stdout 一行固定字段 JSON;命中 -> `E_LEAK_SCAN_HIT`(3),失败 -> `E_LEAK_SCAN_FAILED`(3)。**统一脱敏**:
 *   任何异常只出封闭 reason(本模块签发的原样,其余一律 `internal`),不打印 stack / message / cause,不带路径与词。
 * - 所有 I/O 经注入的 `CliHost`(`leakScan` 端口集合);不读 process。
 */

const RUN_REQUIRED_FLAGS = [
  '--config',
  '--samples',
  '--capture-root',
  '--control-root',
  '--tool-worktree',
  '--external-out',
  '--run-id',
] as const;
const REGISTRY_ROOT_FLAG = '--registry-root';
const RUN_FLAGS = [...RUN_REQUIRED_FLAGS, REGISTRY_ROOT_FLAG] as const;
const VERIFY_FLAGS = ['--control-root', '--run-id', '--seal-id'] as const;
const CHILD_COMMANDS: ReadonlySet<string> = new Set(['build', 'eval', 'eval-judge']);
/** 目标子命令的环境:只带这些名字(外加配置里的 key / 端点变量),不继承宿主。 */
// MUTATION-ANCHOR: M-WIRE-LS-ENV-EXACT(白名单只许这些精确名;改成前缀通配 / 多放一个 -> 精确名用例红)
const ENV_ALLOW = [
  'PATH',
  'HOME',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'KW_SYNTH_PIN_ACCEPTANCE',
  'KW_SYNTH_PIN_BUDGET',
  'KW_TOOL_COMMIT_SHA',
  // 真语料 build 的四个带外摘要(§19.26-w9):精确名,不用前缀通配;子进程的 `readRealPins` 对带前缀的未知名严格拒绝
  'KW_REAL_PIN_LOCK',
  'KW_REAL_PIN_OWNER_GRANT',
  'KW_REAL_PIN_ACCEPTANCE',
  'KW_REAL_PIN_BUDGET',
] as const;
/** 扫描通过时登记的面清单:外壳自己持有根的四个面(采集面由采集端口决定,runner 不回传,故不在此列)。 */
const SCAN_SURFACES = ['data_dir', 'external_out', 'storage_root', 'tool_worktree'] as const;
const PATH_FLAGS: ReadonlySet<string> = new Set([
  '--config',
  '--samples',
  '--capture-root',
  '--control-root',
  '--tool-worktree',
  '--external-out',
  REGISTRY_ROOT_FLAG,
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
  const need: readonly string[] = sub === 'run' ? RUN_REQUIRED_FLAGS : VERIFY_FLAGS;
  if (!need.every((f) => flags.has(f))) throw new Usage();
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

const isRegistryToken = (t: string): boolean =>
  t === '--run-id' ||
  t === REGISTRY_ROOT_FLAG ||
  t.startsWith('--run-id=') ||
  t.startsWith(`${REGISTRY_ROOT_FLAG}=`);

/** 登记模式的判据:配置为真语料,或(目标子命令 = eval-judge 且配置带合成批块)。读不到的字段按「不要求」处理(夹具配置零改动)。 */
function registryRequired(cfg: unknown, sub: string): boolean {
  const c = cfg as { project?: { corpus?: unknown }; egress?: { synthetic_batch?: unknown } };
  return (
    c.project?.corpus === 'real' ||
    (sub === 'eval-judge' && c.egress?.synthetic_batch !== undefined)
  );
}

/**
 * 同源核对(启动任何东西之前):登记模式 -> 外壳的 `--registry-root` 必带且与子命令行字节同源;非登记模式 -> 外壳与子命令行都不得带。
 * 任何不符都按参数错误(`Usage`)。返回登记根(非登记模式 null)。
 */
function sameSource(
  flags: Map<string, string>,
  child: readonly string[],
  required: boolean,
): string | null {
  const own = flags.get(REGISTRY_ROOT_FLAG);
  if (!required) {
    if (own !== undefined || child.some(isRegistryToken)) throw new Usage();
    return null;
  }
  if (own === undefined) throw new Usage();
  try {
    // MUTATION-ANCHOR: M-WIRE-LS-RUNID-SAME(不核子命令行 --run-id 与外壳同源 -> 不同 run_id 仍启动,零启动用例红)
    // MUTATION-ANCHOR: M-WIRE-LS-ROOT-SAME(不核子命令行 --registry-root 与外壳同源 -> 不同登记根仍启动,零启动用例红)
    assertSameSource({ run_id: flags.get('--run-id') as string, registry_root: own }, child);
  } catch {
    throw new Usage();
  }
  return own;
}

type RegStatus = { status: 'recorded' | 'no_attempt' } | { status: 'failed'; reason: string };

/** 封存后写 scan 行:没有 start(目标子命令从未登记)-> `no_attempt`,不冒充 attempt;其余写入失败 -> `failed`。 */
async function writeScan(
  host: CliHost,
  reg: RegistryDeps,
  run_id: string,
  leak: LeakScanSummary,
): Promise<RegStatus> {
  try {
    if (!(await hasAttemptStart(reg, run_id))) return { status: 'no_attempt' };
    // MUTATION-ANCHOR: M-WIRE-LS-SCAN-ROW(外壳不写 scan 行 -> 聚合里该 attempt 仍是失联,scan 行用例红)
    await recordScan(reg, { run_id, leak_scan: leak, at: host.clock.now().toISOString() });
    return { status: 'recorded' };
  } catch (e) {
    const r = e instanceof KwError && e.code === 'E_REGISTRY' ? e.detail['reason'] : undefined;
    return { status: 'failed', reason: typeof r === 'string' ? r : 'io' };
  }
}

const NO_SEAL = { seal_id: null, pass_sha256: null, surfaces: [] } as const;

function registryFailure(host: CliHost, r: RegStatus): number | null {
  if (r.status !== 'failed') return null;
  const err = new KwError('E_REGISTRY', { reason: r.reason });
  host.stderr(`error: ${err.code} ${canonicalJson(err.detail)}\n`);
  return err.exitCode;
}

const out = (host: CliHost, fields: Record<string, unknown>): void =>
  host.stdout(canonicalJson(fields) + '\n');

function usage(host: CliHost): number {
  host.stderr(`error: E_CONFIG ${canonicalJson({ path: 'argv', reason: 'leak_scan_usage' })}\n`);
  return new KwError('E_CONFIG').exitCode;
}

async function failed(
  host: CliHost,
  e: unknown,
  scan: ((leak: LeakScanSummary) => Promise<RegStatus>) | null,
): Promise<number> {
  const f = redactedFailure(e);
  const reg = scan === null ? null : await scan({ verdict: 'failed', ...NO_SEAL });
  out(host, {
    outcome: 'failed',
    reason: f.reason,
    ...(f.detail === undefined ? {} : { detail: f.detail }),
    ...(reg === null ? {} : { registry: reg.status }),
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
    return usage(host);
  }
  // 登记模式下,封存后写 scan 行的闭包(核验通过后才有;之前的任何失败都不写)
  let scan: ((leak: LeakScanSummary) => Promise<RegStatus>) | null = null;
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
    // 同源核对与登记根核验:都在启动任何东西之前(失败 = 零启动)
    const registry_root = sameSource(p.flags, p.child, registryRequired(cfg, sub));
    if (registry_root !== null) {
      const verifyRoot = makeRegistryRootVerifier({
        fs: ls.fs,
        guard: guard(tool),
        uid: host.uid,
        tool_repo_root: tool,
        control_root: f('--control-root'),
        capture_root: f('--capture-root'),
        surface_roots: [
          { channel_id: 'data_dir', root: cfg.paths.data_dir },
          { channel_id: 'storage_root', root: cfg.storage.local.root },
          { channel_id: 'external_out', root: f('--external-out') },
          { channel_id: 'tool_worktree', root: tool },
        ],
      });
      // MUTATION-ANCHOR: M-WIRE-LS-ROOT-VERIFY(外壳不核验登记根 -> 落在扫描面内的登记根仍启动,零启动用例红)
      try {
        await verifyRoot(registry_root);
      } catch {
        const err = new KwError('E_REGISTRY', { reason: 'root' });
        host.stderr(`error: ${err.code} ${canonicalJson(err.detail)}\n`);
        return err.exitCode;
      }
      const reg: RegistryDeps = { fs: host.fs, uid: host.uid, root: registry_root, verifyRoot };
      scan = (leak) => writeScan(host, reg, f('--run-id'), leak);
    }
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
      const reg = scan === null ? null : await scan({ verdict: 'hit', ...NO_SEAL });
      out(host, {
        outcome: 'hit',
        hits: r.hits,
        hits_truncated: r.hits_truncated,
        ...(reg === null ? {} : { registry: reg.status }),
      });
      const err = new KwError('E_LEAK_SCAN_HIT', {});
      host.stderr(`error: ${err.code} ${canonicalJson(err.detail)}\n`);
      return err.exitCode;
    }
    const reg =
      scan === null
        ? null
        : await scan({
            verdict: 'pass',
            seal_id: r.seal_id,
            pass_sha256: r.pass_sha256,
            surfaces: SCAN_SURFACES,
          });
    out(host, {
      outcome: 'passed',
      run_id: r.run_id,
      seal_id: r.seal_id,
      pass_sha256: r.pass_sha256,
      child_exit_code: r.child_exit_code,
      ...(reg === null ? {} : { registry: reg.status }),
    });
    // 通过但 scan 行没写成:不能让调用方把它当成完整 attempt(退出码 6)
    return (reg === null ? null : registryFailure(host, reg)) ?? 0;
  } catch (e) {
    if (e instanceof Usage) return usage(host);
    return failed(host, e, scan);
  }
}
