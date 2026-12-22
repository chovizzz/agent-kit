import type { IdSource } from '../ports/attempt-end.js';
import type {
  CapturePort,
  CaptureRootVerifier,
  WorktreeWatch,
  WorktreeWatchHandle,
} from '../ports/capture.js';
import type { Clock } from '../ports/fs.js';
import type { SecretSource } from '../ports/wire.js';
import { createAttemptEnd, type AttemptEnd } from './attempt-end.js';
import {
  assertLocalOnly,
  captureReceipts,
  launchCapture,
  makeCaptureRootVerifier,
} from './capture-map.js';
import type { ControlGuard } from './control.js';
import { isCanonicalPath } from './entries.js';
import type { SealFs } from './fsio.js';
import { RUN_ID_RE, SEAL_ID_RE } from './records.js';
import { scanOneSurface, type ScanLimits } from './scan.js';
import { sealRun } from './seal.js';
import { loadPass } from './sealed-run.js';
import { makeProbeMarkers, markerList, runSelfTest } from './selftest.js';
import {
  closedFailureOf,
  leakFail,
  toLeakFail,
  type ChannelId,
  type LeakHit,
  type SurfaceManifestEntry,
} from './types.js';
import { isProductionVocab, loadWordSources, type LeakVocabulary } from './words.js';

/**
 * 编排器(CONTRACT §19.20;S5.5-c2):一次运行 = 「取词表 -> 工作树见证与基准 -> 采集运行目标子命令 -> 构造停写租约 -> 植入自测 -> 封存 -> 结局」。
 * 顺序固定、任一步失败不跳到下一步;词表句柄持有到结束(`finally` dispose);**只支持 `local`**(`remote` 在任何 I/O 之前 `unsupported_location`)。
 * 本模块不读环境 / argv / 进程:全部端口(文件、采集、见证、时钟、标识)由调用方注入。
 *
 * 结局只有三种:`passed`(PASS 已提交)、`hit`(有命中,无 pass.json)、抛 `E_LEAK_SCAN_FAILED{reason}`(封闭 reason)。
 * 子进程非零退出但封存 PASS 仍是 `passed`,并带 `child_exit_code`(扫描结论与子命令结论分开)。
 */
export type RunSealedInput = {
  /** 只认 `'local'`;其余值在任何 I/O 之前拒(`remote` -> `unsupported_location`)。 */
  readonly run_location: unknown;
  readonly run_id: string;
  readonly fs: SealFs;
  readonly guard: ControlGuard;
  readonly uid: number;
  readonly clock: Clock;
  readonly ids: IdSource;
  /** 与 runner 同一个 `SecretSource` / 端点(`loadWordSources` 取用)。 */
  readonly keySource: SecretSource;
  readonly endpoint: string | null | undefined;
  readonly samplesPath: string;
  readonly capture_root: string;
  readonly control_root: string;
  /** 工具仓库工作树(也是工具仓库根)。 */
  readonly tool_worktree: string;
  readonly data_dir: string;
  readonly storage_root: string;
  readonly external_out: string;
  readonly child: {
    readonly file: string;
    readonly args: readonly string[];
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
  };
  /** 探针子进程的可执行文件(绝对路径)。 */
  readonly node: string;
  /** 探针入口脚本(`adapters/capture-probe`;绝对路径)。 */
  readonly probe_entry: string;
  readonly signal: AbortSignal;
  /** 组装处注入:拿到本次的捕获根核验器后构造真实 `CapturePort`。 */
  readonly makeCapture: (verifyRoot: CaptureRootVerifier) => CapturePort;
  readonly watch: WorktreeWatch;
  readonly limits?: Partial<ScanLimits>;
};

export type RunOutcome =
  | {
      readonly outcome: 'passed';
      readonly run_id: string;
      readonly seal_id: string;
      readonly pass_sha256: string;
      /** 子进程退出码(被信号终止为 null);不影响 PASS。 */
      readonly child_exit_code: number | null;
    }
  | {
      readonly outcome: 'hit';
      readonly hits: readonly LeakHit[];
      readonly hits_truncated: boolean;
    };

const hitKey = (h: LeakHit): string =>
  `${h.channel_id}|${h.path_sha256_16}|${h.offset}|${h.rule_id}`;
const sortHits = (hits: readonly LeakHit[]): LeakHit[] =>
  [...hits].sort((a, b) => (hitKey(a) < hitKey(b) ? -1 : hitKey(a) > hitKey(b) ? 1 : 0));

/** 工作树在两个时点之间没变(两道同口径检查都过才算):扫描器口径的内容摘要相等,且运行期见证未触发、元数据复核未变。 */
async function assertWorktreeUnchanged(
  i: RunSealedInput,
  vocab: LeakVocabulary,
  handle: WorktreeWatchHandle,
  base: SurfaceManifestEntry,
): Promise<void> {
  // MUTATION-ANCHOR: M-RUN-WORKTREE-WITNESS(运行期见证:triggered() 为真或 unchanged() 为假即 worktree_changed;内容哈希不能代替它(中途改了又改回))
  if (handle.triggered() !== false) throw leakFail('worktree_changed');
  if ((await handle.unchanged()) !== true) throw leakFail('worktree_changed');
  let now;
  try {
    now = await scanOneSurface({
      fs: i.fs,
      vocab,
      channel_id: 'tool_worktree',
      root: i.tool_worktree,
      ...(i.limits === undefined ? {} : { limits: i.limits }),
    });
  } catch (e) {
    const r = closedFailureOf(e).reason;
    throw r === 'surface_changed' || r === 'coverage_mismatch'
      ? leakFail('worktree_changed')
      : toLeakFail(e);
  }
  // MUTATION-ANCHOR: M-RUN-WORKTREE-CONTENT(同口径内容比对:启动前与结局前的扫描器 tree_sha256 / content_sha256 必须相等;元数据见证不能代替它)
  if (
    now.hits.length > 0 ||
    now.entry.tree_sha256 !== base.tree_sha256 ||
    now.entry.content_sha256 !== base.content_sha256 ||
    now.entry.root_sha256 !== base.root_sha256
  )
    throw leakFail('worktree_changed');
  if (handle.triggered() !== false) throw leakFail('worktree_changed');
}

/**
 * 租约守卫:每次启动子进程前核对租约状态(持有期间启动即 `attempt_not_ended`)。
 * 同步抛出的错误转成拒绝的 Promise(`CapturePort.launch` 的调用方只处理 Promise)。
 */
export function guardLaunch(
  port: CapturePort,
  attempt: Pick<AttemptEnd, 'assertNoLease'>,
): CapturePort {
  return {
    launch: (req) => {
      try {
        // MUTATION-ANCHOR: M-RUN-NO-LAUNCH-UNDER-LEASE(每次启动子进程前核对租约状态:持有期间启动即 attempt_not_ended)
        attempt.assertNoLease();
      } catch (e) {
        return Promise.reject(toLeakFail(e));
      }
      return port.launch(req);
    },
  };
}

async function run(i: RunSealedInput): Promise<RunOutcome> {
  // ① 入参与位置校验:任何 I/O 之前(`remote` 与未知位置 -> 零写入)
  // MUTATION-ANCHOR: M-RUN-LOCAL-FIRST(位置校验先于词表 / 文件 / 子进程:remote 零写入)
  assertLocalOnly(i.run_location);
  const { fs, run_id } = i;
  if (typeof run_id !== 'string' || !RUN_ID_RE.test(run_id)) throw leakFail('launch_refused');
  const roots = {
    capture_root: i.capture_root,
    control_root: i.control_root,
    tool_worktree: i.tool_worktree,
    data_dir: i.data_dir,
    storage_root: i.storage_root,
    external_out: i.external_out,
  };
  for (const v of Object.values(roots)) if (!isCanonicalPath(v)) throw leakFail('launch_refused');

  // ② 词表(含本次运行的合成标记;句柄持有到结束)
  const markers = makeProbeMarkers(i.ids);
  const vocab = await loadWordSources({
    fs,
    samplesPath: i.samplesPath,
    uid: i.uid,
    keySource: i.keySource,
    endpoint: i.endpoint,
    markers: markerList(markers),
  });
  let watchHandle: WorktreeWatchHandle | null = null;
  try {
    // MUTATION-ANCHOR: M-RUN-PROD-VOCAB(生产调用校验词表来自 loadWordSources 签发,否则 words_missing)
    if (!isProductionVocab(vocab)) throw leakFail('words_missing');

    // ③ 工作树见证(先于子进程):见证内部取元数据基准并开递归监视;随后取扫描器口径的内容基准
    watchHandle = await i.watch.start(roots.tool_worktree);
    const baseline = await scanOneSurface({
      fs,
      vocab,
      channel_id: 'tool_worktree',
      root: roots.tool_worktree,
      ...(i.limits === undefined ? {} : { limits: i.limits }),
    });
    // 启动前工作树里就有命中:不启动子进程,直接 HIT(零写入)
    if (baseline.hits.length > 0)
      return { outcome: 'hit', hits: sortHits(baseline.hits), hits_truncated: false };

    // ④ 采集并运行目标子命令
    const verifyRoot = makeCaptureRootVerifier({
      fs,
      guard: i.guard,
      uid: i.uid,
      control_root: roots.control_root,
      surface_roots: [
        { channel_id: 'data_dir', root: roots.data_dir },
        { channel_id: 'storage_root', root: roots.storage_root },
        { channel_id: 'external_out', root: roots.external_out },
        { channel_id: 'tool_worktree', root: roots.tool_worktree },
      ],
    });
    const port = i.makeCapture(verifyRoot);
    const session = await launchCapture(port, {
      run_id,
      capture_root: roots.capture_root,
      tool_repo_root: roots.tool_worktree,
      child: i.child,
      signal: i.signal,
    });
    const surfaces: Partial<Record<ChannelId, string>> = {
      ...session.roots,
      data_dir: roots.data_dir,
      storage_root: roots.storage_root,
      external_out: roots.external_out,
      tool_worktree: roots.tool_worktree,
    };

    // ⑤ 停写租约端口(此后不再启动任何子进程)与采集凭据
    const attempt = createAttemptEnd({
      run_location: 'local',
      run_id,
      roots: surfaces,
      session,
      watch: watchHandle,
      ids: i.ids,
    });
    const receipts = await captureReceipts(session);

    // ⑥ 植入自测(任一失败不进入封存);探针子进程同样走租约守卫:持有期间不得再启动任何子进程
    const guardedPort = guardLaunch(port, attempt);
    const selftest = await runSelfTest({
      fs,
      run_id,
      markers,
      ids: i.ids,
      capture: guardedPort,
      capture_root: roots.capture_root,
      tool_repo_root: roots.tool_worktree,
      node: i.node,
      probe_entry: i.probe_entry,
      signal: i.signal,
      surfaces,
      receipts,
      worktree_baseline: baseline.entry,
      ...(i.limits === undefined ? {} : { limits: i.limits }),
    });

    // ⑦ 封存前再核一次工作树(失败 = 零写入),封存,结局前再核一次
    await assertWorktreeUnchanged(i, vocab, watchHandle, baseline.entry);
    const sealed = await sealRun({
      fs,
      vocab,
      runLocation: 'local',
      run_id,
      surfaces,
      receipts,
      control_root: roots.control_root,
      guard: i.guard,
      uid: i.uid,
      toolRepoRoot: roots.tool_worktree,
      attemptEnd: attempt.port,
      selftest,
      clock: i.clock,
      ids: i.ids,
      ...(i.limits === undefined ? {} : { limits: i.limits }),
    });
    // ⑧ 结局
    if (sealed.outcome === 'hit')
      return { outcome: 'hit', hits: sealed.hits, hits_truncated: sealed.hits_truncated };
    // MUTATION-ANCHOR: M-RUN-POST-SEAL-CHECK(结局前同口径再核一次:封存期间工作树变了就不报 passed)
    await assertWorktreeUnchanged(i, vocab, watchHandle, baseline.entry);
    return {
      outcome: 'passed',
      run_id: sealed.run_id,
      seal_id: sealed.seal_id,
      pass_sha256: sealed.pass_sha256,
      child_exit_code: session.outcome.exit_code,
    };
  } finally {
    watchHandle?.close();
    vocab.dispose();
  }
}

/** 编排入口:返回 `passed` / `hit`,或抛 `E_LEAK_SCAN_FAILED{reason}`(任何底层异常都只映射为封闭 reason)。 */
export async function runSealed(input: RunSealedInput): Promise<RunOutcome> {
  try {
    return await run(input);
  } catch (e) {
    throw toLeakFail(e);
  }
}

export type VerifySealedInput = {
  readonly fs: SealFs;
  readonly guard: ControlGuard;
  readonly uid: number;
  readonly control_root: string;
  readonly run_id: string;
  readonly seal_id: string;
};

/** 只读核验(`loadPass`):PASS 记录完整且自洽 -> 返回绑定摘要;否则抛封闭 reason。不写任何文件。 */
export async function verifySealed(
  i: VerifySealedInput,
): Promise<{ run_id: string; seal_id: string; pass_sha256: string }> {
  try {
    if (typeof i.run_id !== 'string' || !RUN_ID_RE.test(i.run_id)) throw leakFail('control_unsafe');
    if (typeof i.seal_id !== 'string' || !SEAL_ID_RE.test(i.seal_id))
      throw leakFail('control_unsafe');
    const r = await loadPass(i);
    return { run_id: r.run_id, seal_id: r.seal_id, pass_sha256: r.pass_sha256 };
  } catch (e) {
    throw toLeakFail(e);
  }
}

/** 统一脱敏错误映射(CLI 用):本模块签发的 -> `{reason, detail?}`;其余任何值 -> `internal`,不读 message / stack / cause。 */
export { closedFailureOf as redactedFailure };
/** 组装处(`cli/bin.ts`)构造工作树见证用:CLI 只从本模块取 leakscan 的能力。 */
export { createWorktreeWatch } from './worktree-watch.js';
/** `kw publish` 旗标校验用(§20.13a A:与封存同一 id 文法):CLI 只从本模块取 leakscan 的能力。 */
export { RUN_ID_RE, SEAL_ID_RE };
