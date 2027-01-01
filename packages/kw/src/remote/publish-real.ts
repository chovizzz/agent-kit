/**
 * 真语料远端发布(`kw publish`,CONTRACT §20.13 第 2 / 4 / 5 / 6 / 10 条与 §20.13a A–E)。
 *
 * 次序固定,报第一个不成立者、其后不执行:
 *   后端开门表 → 真语料开门表与类别配置 → §20.13 第 5 条 ①–⑥(只读本机证据,零连接)→ `storage` 审批 → 凭证
 *   → 上传扫描 → 远端归属与类别 → 空操作判定 → 发布状态机(I8、逐对象审批、核验、提交前审批、提交)。
 * 上传字节只来自 `openSealed`(`data_dir` 频道下 `pending/<run_id>/`);快照核对用封存字节装成的只读视图;不按路径重读、不重渲染。
 * 提交后不同步镜像(§20.13a C)。本模块只经端口与库入口工作,具体后端、登记根核验、grant 重验在组合根注入。
 */
import { assertHeadShape, checkInit, checkReleaseSize, sameAnchor } from './resolve.js';
import { createRemotePublisher, remoteGates } from './orchestrate.js';
import type { RemoteDeps } from './orchestrate.js';
import { parsePending, PENDING_DIR, PENDING_FILE, type Pending } from './pending.js';
import { sealedTreeFs } from './sealed-view.js';
import { scanUploadSet, type UploadScanInput } from './upload-scan.js';
import { checkRendered } from '../publish/checks.js';
import { parseReleaseJson, recomputeReleaseSha } from '../publish/release-json.js';
import type { PublishBudget } from '../publish/types.js';
import { sourcesCurrencyPinned } from '../realcorpus/currency-pin.js';
import { verifySnapshot } from '../source/snapshot.js';
import { KwError, isKwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import type { IdSource } from '../ports/attempt-end.js';
import type { Anchor, RenderedRelease } from '../ports/release.js';
import type { HeadView, ReleaseSource } from '../ports/remote.js';
import type { Manifest } from '../ports/types.js';
import {
  authorizeReferenceAfterRun,
  voidRunForUploadHit,
  type AuthorizeAfterRunInput,
} from '../leakscan/reference.js';
import { listSealedFiles, loadPass, openSealed, type SealedRun } from '../leakscan/sealed-run.js';
import type { ControlGuard } from '../leakscan/control.js';
import type { SealFs } from '../leakscan/fsio.js';
import type { ScanLimits } from '../leakscan/scan.js';
import { closedFailureOf } from '../leakscan/types.js';
import { loadWordSources } from '../leakscan/words.js';
import { aggregateEvalForRelease, loadAttemptChain, type RegistryDeps } from '../registry/index.js';
import { realBuildId } from '../budget/quota-id.js';
import { sha256Hex } from '../util/hash.js';

/** `E_REMOTE_REAL_GATE` 的封闭 reason(§20.13 第 5 条)。 */
export type RealGateReason =
  | 'build_record'
  | 'not_sealed'
  | 'identity'
  | 'grant'
  /** §24 第 21 条:封存清单的来源口径不受验收记录约束。 */
  | 'sources_currency'
  | 'upload_set'
  | 'judged_missing';
const gate = (reason: RealGateReason): KwError => new KwError('E_REMOTE_REAL_GATE', { reason });

/** `kw publish` 的七个旗标(§20.13a A);路径均为绝对规范路径(CLI 已核,这里再核一次)。 */
export type RealPublishFlags = {
  readonly run_id: string;
  readonly seal_id: string;
  readonly registry_root: string;
  readonly control_root: string;
  readonly capture_root: string;
  readonly tool_worktree: string;
  readonly external_out: string;
};

/**
 * grant 重验的结果(§20.13 第 5 条 `grant`):由组合根按 §19.2 G1 / G2(含 G1b)重验语料锁、`OwnerGrant`、验收核对记录及其带外摘要后给出。
 * 重验失败 -> 抛任意值(一律 `grant`)。
 */
export type VerifiedGrantFacts = {
  readonly grant_sha256: string;
  readonly corpus_lock_sha256: string;
  /** 锁 `files` 按 §19.16 前置 a 映射到快照清单路径(`<源 id>/<路径>`)-> sha256。 */
  readonly lock_files: ReadonlyMap<string, string>;
  /** 验收记录的登记根钉住(无此键为 null)。 */
  readonly registry_root_sha256: string | null;
  /**
   * 同一份已核验的验收记录里的 `sources_currency_sha256`(§24 第 5 条;记录没有这个键为 null)。
   * 必填:组合根给不出依据(`undefined`)时发布恒拒,不当作「没有这个键」。
   */
  readonly sources_currency_sha256: string | null;
  /** `OwnerGrant.eval.eval_lock_sha256`(无 eval 块为 null)。 */
  readonly grant_eval_lock_sha256: string | null;
  /** 当前题集锁摘要(已核验;取不到为 null)。 */
  readonly current_eval_lock_sha256: string | null;
};
export interface GrantEvidence {
  verify(): Promise<VerifiedGrantFacts>;
}

export type RealPublishDeps<D> = RemoteDeps<D> & {
  readonly realOpenBackends: readonly string[];
  readonly dataDir: string;
  readonly storageRoot: string;
  readonly budget: PublishBudget;
  /** 封存目录与活跃面所在文件系统(同一个 uid / 守卫 / 标识源)。 */
  readonly seal: {
    readonly fs: SealFs;
    readonly guard: ControlGuard;
    readonly uid: number;
    readonly ids: IdSource;
    readonly limits?: Partial<ScanLimits>;
  };
  /** 登记根:文件系统与核验器(§19.23 第 2 条同一核验)。 */
  readonly registry: Omit<RegistryDeps, 'root'>;
  readonly grant: GrantEvidence;
  /** §19.6 的四类词源(样本文件、模型 key、端点);上传扫描另加 `credentialSources`。 */
  readonly words: UploadScanInput['words'];
  readonly credentialSources: UploadScanInput['credentialSources'];
  /** 持 `data_dir/state/build.lock`(组合根用既有锁原语实现)。 */
  readonly buildLock: () => Promise<{ release(): Promise<void> }>;
};

export type RealPublishOutcome = {
  readonly kind: 'published' | 'noop';
  readonly release_id: string;
  /** §20.13a C:提交后不同步镜像。 */
  readonly mirror: 'not_synced';
};

const SEALED_ROOT = '/kw-sealed';
const HEX64 = /^[0-9a-f]{64}$/;
const isAbsCanonical = (p: unknown): p is string =>
  typeof p === 'string' &&
  p.startsWith('/') &&
  p.length > 1 &&
  !p.endsWith('/') &&
  !p
    .split('/')
    .slice(1)
    .some((c) => c.length === 0 || c === '.' || c === '..');

/** 封存里属于一个前缀的文件(`data_dir` 频道):前缀之下的相对路径 -> 字节。只经 `openSealed`。 */
async function sealedSubtree(run: SealedRun, prefix: string): Promise<Map<string, Uint8Array>> {
  const out = new Map<string, Uint8Array>();
  for (const f of listSealedFiles(run)) {
    if (f.channel_id !== 'data_dir' || !f.rel.startsWith(prefix)) continue;
    out.set(f.rel.slice(prefix.length), await openSealed(run, 'data_dir', f.rel));
  }
  return out;
}

/** 已核验的暂存版本(只来自封存字节)。 */
type Staged = {
  readonly pending: Pending;
  readonly pendingBytes: Uint8Array;
  readonly rendered: RenderedRelease;
  /** 除 `pending.json` 之外的全部文件(相对 pending 目录)。 */
  readonly files: ReadonlyMap<string, Uint8Array>;
};

/** 读封存的暂存目录:缺 `pending.json` / `RELEASE.json` 或字节形状不符 -> `not_sealed`。 */
async function readStaged(run: SealedRun): Promise<Staged> {
  const all = await sealedSubtree(run, `${PENDING_DIR}/${run.run_id}/`);
  const pendingBytes = all.get(PENDING_FILE);
  const relBytes = all.get('RELEASE.json');
  if (pendingBytes === undefined || relBytes === undefined) throw gate('not_sealed');
  let pending: Pending;
  let release;
  try {
    pending = parsePending(pendingBytes);
    release = parseReleaseJson(relBytes);
  } catch {
    throw gate('identity');
  }
  const files = new Map(all);
  files.delete(PENDING_FILE);
  const sorted = [...files].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const rendered: RenderedRelease = {
    files: sorted.map(([path, bytes]) => ({ path, bytes })),
    release,
    notes: { curator_unknown_id: 0, evidence_folded: 0 },
    factPages: new Map(),
  };
  return { pending, pendingBytes, rendered, files };
}

/**
 * 封存暂存版本的只读读取端(§20.13 第 5 条:评测读取暂存版本经只读 `ReleaseSource`,数据只来自 `openSealed`)。
 * `readHead` 给出暂存元组作为唯一历史;`get` / `list` 只认该版本。eval 的 `start.release_sha256` 取自这里(已核验)。
 */
export async function sealedReleaseSource(run: SealedRun): Promise<ReleaseSource> {
  const s = await readStaged(run);
  const rel = s.rendered.release;
  if (recomputeReleaseSha(rel) !== rel.release_sha256) throw gate('upload_set');
  const anchor: Anchor = {
    release_id: rel.release_id,
    generation: rel.generation,
    revision: rel.revision,
    release_sha256: rel.release_sha256,
  };
  const view: HeadView = Object.freeze({
    pointer: Object.freeze({ v: 1 as const, ...anchor, commit_seq: 1 }),
    history: Object.freeze([Object.freeze({ ...anchor })]),
  });
  return Object.freeze({
    targetId: `sealed:${run.run_id}`,
    readHead: async () => view,
    async get(id: string, path: string) {
      const b = id === rel.release_id ? s.files.get(path) : undefined;
      if (b === undefined) throw new KwError('E_RELEASE_GONE');
      return Uint8Array.from(b);
    },
    async list(id: string) {
      if (id !== rel.release_id) throw new KwError('E_RELEASE_GONE');
      return [...s.files.keys()].sort();
    },
  });
}

/** leakscan 的封闭失败 -> 发布前置:作废 / 面不符 / 记录或字节不符 -> `not_sealed`;其余(扫描 / I/O)原样(可重试)。 */
const NOT_SEALED_REASONS = new Set([
  'reference_void',
  'coverage_mismatch',
  'receipt_missing',
  'pass_missing',
  'pass_invalid',
  'not_sealed',
  'control_unsafe',
]);
function mapSealFailure(e: unknown): KwError {
  if (isKwError(e, 'E_LEAK_SCAN_FAILED')) {
    const r = closedFailureOf(e).reason;
    return NOT_SEALED_REASONS.has(r) ? gate('not_sealed') : e;
  }
  if (isKwError(e, 'E_REMOTE_REAL_GATE')) return e;
  return gate('not_sealed');
}

async function step<T>(reason: RealGateReason, f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    if (isKwError(e, 'E_REMOTE_REAL_GATE')) throw e;
    throw gate(reason);
  }
}

export async function publishReal<D>(
  d: RealPublishDeps<D>,
  flagsIn: RealPublishFlags,
): Promise<RealPublishOutcome> {
  // 入参一次性快照
  const flags: RealPublishFlags = { ...flagsIn };
  for (const k of [
    'registry_root',
    'control_root',
    'capture_root',
    'tool_worktree',
    'external_out',
  ] as const)
    if (!isAbsCanonical(flags[k]))
      throw new KwError('E_CONFIG', { path: 'argv', reason: 'publish_usage' });
  const kind = d.backend.kind;
  // 后端开门表 → 真语料开门表 → 类别配置(§20.13 第 1 / 3 / 10 条;零连接)
  if (!d.openBackends.includes(kind)) throw new KwError('E_BACKEND_UNAVAILABLE', { backend: kind });
  // MUTATION-ANCHOR: M-RC-OPEN-TABLE-LIB(发布库同样先核真语料开门表:不在表里零读取零连接)
  if (!d.realOpenBackends.includes(kind))
    throw new KwError('E_BACKEND_UNAVAILABLE', { backend: kind, reason: 'real_corpus' });
  if (d.cfg.project.corpus !== 'real')
    throw new KwError('E_BACKEND_UNAVAILABLE', { backend: kind, reason: 'corpus_class' });

  const lock = await d.buildLock();
  try {
    return await publishLocked(d, flags);
  } finally {
    await lock.release();
  }
}

async function publishLocked<D>(
  d: RealPublishDeps<D>,
  flags: RealPublishFlags,
): Promise<RealPublishOutcome> {
  const kind = d.backend.kind;
  const targetId = d.backend.target.targetId;

  // ① build_record:只读登记链。缺 start / result / scan、链坏、终态非 completed、重算非 pass、非暂存形状、
  //    扫描行的封存 id 与本次不同 -> build_record。**封存 PASS 不等于运行 PASS**。
  const reg: RegistryDeps = { ...d.registry, root: flags.registry_root };
  const chain = await step('build_record', () => loadAttemptChain(reg, flags.run_id));
  const { start, result, scan } = chain;
  // MUTATION-ANCHOR: M-RC-BUILD-RECORD(登记链须 kind=build、三者齐、completed、重算 pass、暂存形状;只有 pass.json 不算)
  if (
    start === null ||
    result === null ||
    scan === null ||
    start.kind !== 'build' ||
    result.terminal !== 'completed' ||
    scan.run_verdict !== 'pass' ||
    scan.leak_scan.verdict !== 'pass' ||
    !('staged' in result.outcome) ||
    result.pending_sha256 === undefined
  )
    throw gate('build_record');
  // MUTATION-ANCHOR: M-RC-BUILD-SEAL-BIND(扫描行必须指向本次使用的封存:seal_id 逐字相等;pass 摘要在装载后再核)
  if (scan.leak_scan.seal_id !== flags.seal_id) throw gate('build_record');

  // ② not_sealed:loadPass → 事后引用 → 只经 openSealed 取暂存版本与快照
  let run: SealedRun;
  try {
    run = await loadPass({
      fs: d.seal.fs,
      guard: d.seal.guard,
      uid: d.seal.uid,
      control_root: flags.control_root,
      run_id: flags.run_id,
      seal_id: flags.seal_id,
    });
  } catch (e) {
    throw mapSealFailure(e);
  }
  if (scan.leak_scan.pass_sha256 !== run.pass_sha256) throw gate('build_record');
  const refInput: Omit<AuthorizeAfterRunInput, 'vocab'> = {
    fs: d.seal.fs,
    run,
    surfaces: {
      data_dir: d.dataDir,
      storage_root: d.storageRoot,
      external_out: flags.external_out,
      tool_worktree: flags.tool_worktree,
    },
    capture_root: flags.capture_root,
    control_root: flags.control_root,
    guard: d.seal.guard,
    uid: d.seal.uid,
    toolRepoRoot: flags.tool_worktree,
    clock: d.clock,
    ids: d.seal.ids,
    ...(d.seal.limits !== undefined ? { limits: d.seal.limits } : {}),
  };
  const refVocab = await loadWordSources(d.words);
  try {
    let decision;
    try {
      decision = await authorizeReferenceAfterRun({ ...refInput, vocab: refVocab });
    } catch (e) {
      throw mapSealFailure(e);
    }
    // MUTATION-ANCHOR: M-RC-SEALED-ONLY(作废 / 面不符一律 not_sealed;本次新发现命中 -> E_LEAK_SCAN_HIT)
    if (decision.kind === 'void') {
      if (decision.cause === 'new_hit')
        throw new KwError('E_LEAK_SCAN_HIT', { channel_id: 'reference' });
      throw gate('not_sealed');
    }
  } finally {
    refVocab.dispose();
  }
  let staged: Staged;
  try {
    staged = await readStaged(run);
  } catch (e) {
    throw mapSealFailure(e);
  }
  const { pending, pendingBytes, rendered } = staged;
  const rel = rendered.release;
  let snapFiles: Map<string, Uint8Array>;
  let manifest: Manifest;
  const snapDir = `${SEALED_ROOT}/staged/${pending.snapshot_id}`;
  let snapFs: FsPort;
  try {
    snapFiles = await sealedSubtree(run, `staged/${pending.snapshot_id}/`);
    if (snapFiles.size === 0) throw gate('not_sealed');
    snapFs = sealedTreeFs(snapDir, snapFiles);
    manifest = await verifySnapshot(snapDir, snapFs);
  } catch (e) {
    throw mapSealFailure(e);
  }

  // ③ identity:命令行 run_id = 封存 run_id = 登记目录 = pending.run_id;pending 摘要 = result.pending_sha256;
  //    pending 的版本字段 = RELEASE.json 复算与字段;target_id_sha256 = 本次连接目标;快照 id / 代际一致
  // MUTATION-ANCHOR: M-RC-IDENTITY(身份链逐项相等:跨 run 借封存、换目标复用 pending、改 pending 字节都拒)
  if (
    run.run_id !== flags.run_id ||
    start.run_id !== flags.run_id ||
    pending.run_id !== flags.run_id ||
    sha256Hex(pendingBytes) !== result.pending_sha256 ||
    recomputeReleaseSha(rel) !== rel.release_sha256 ||
    pending.release_id !== rel.release_id ||
    pending.release_sha256 !== rel.release_sha256 ||
    pending.snapshot_id !== rel.snapshot_id ||
    pending.generation !== rel.generation ||
    pending.revision !== rel.revision ||
    manifest.snapshot_id !== rel.snapshot_id ||
    manifest.generation !== rel.generation ||
    pending.target_id_sha256 !== sha256Hex(targetId) ||
    pending.corpus_class !== 'real' ||
    manifest.corpus !== 'real'
  )
    throw gate('identity');
  // build 登记的语料锁与 pending 相等(build_record 的一部分;输入取自上一阶段)
  if (start.corpus_lock_sha256 !== pending.corpus_lock_sha256) throw gate('build_record');

  // ④ grant:重验(组合根实现)后逐项比较;登记根钉住必须存在且相符
  const g = await step('grant', () => d.grant.verify());
  const lockExact =
    manifest.rejected.length === 0 &&
    manifest.skipped.length === 0 &&
    manifest.files.length === g.lock_files.size &&
    manifest.files.every((f) => g.lock_files.get(f.path) === f.frozen_sha256);
  // MUTATION-ANCHOR: M-RC-GRANT(grant / 锁摘要与 pending 相等、登记根钉住存在且相符)
  if (
    !HEX64.test(g.grant_sha256) ||
    g.grant_sha256 !== pending.grant_sha256 ||
    g.corpus_lock_sha256 !== pending.corpus_lock_sha256 ||
    g.registry_root_sha256 === null ||
    g.registry_root_sha256 !== sha256Hex(flags.registry_root)
  )
    throw gate('grant');
  // MUTATION-ANCHOR: M-RC-LOCK-EXACT(快照清单 (path, frozen_sha256) 与锁 files 精确相等:多 / 少 / 改一个都拒)
  if (!lockExact) throw gate('grant');

  // 来源口径(§24 第 21 条):核封存清单,不核当前配置;依据没给、缺键而有 stated、不符 -> 拒,仍零连接
  // MUTATION-ANCHOR: M-CUR-PUBLISH-PIN(不核 / 依据没给时放行 -> 含 stated 的快照不经验收方就能发布到远端)
  const pin: string | null | undefined = g.sources_currency_sha256;
  if (pin === undefined || !sourcesCurrencyPinned(pin, manifest.sources))
    throw gate('sources_currency');

  // ⑤ upload_set:封存的待发文件(除 pending.json)恰等于 RELEASE.json.files + RELEASE.json,复算相等,过 I4 文法与 I8 上限
  // `checkRendered` 即「待发文件集合 = RELEASE.json.files + RELEASE.json、逐文件摘要与字节数、复算」的精确核对(与 PRECHECK ④ 同一实现)
  try {
    // MUTATION-ANCHOR: M-RC-UPLOAD-EXACT(上传集合与清单精确相等:多 / 少一个文件都拒为 upload_set)
    checkRendered(rendered);
  } catch {
    throw gate('upload_set');
  }
  checkReleaseSize(rendered.files);

  // ⑥ judged_missing:(a) 现行聚合 worst = pass;(b) 本版本完整 pass ≥ 3;当前题集锁 = OwnerGrant.eval
  const curEval = g.current_eval_lock_sha256;
  // MUTATION-ANCHOR: M-RC-JUDGED(两个条件同时成立:现行聚合最差一次 pass,且本版本完整 pass ≥ 3;题集锁与 grant 相符)
  if (curEval === null || g.grant_eval_lock_sha256 === null || curEval !== g.grant_eval_lock_sha256)
    throw gate('judged_missing');
  const judged = await step('judged_missing', () =>
    aggregateEvalForRelease(
      reg,
      {
        kind: 'eval',
        current: { corpus_lock_sha256: pending.corpus_lock_sha256, eval_lock_sha256: curEval },
      },
      rel.release_sha256,
    ),
  );
  // MUTATION-ANCHOR: M-RC-JUDGED-WORST(最差一次:当前冻结身份下任一 fail / 失联 / 未完成即不满足,其他版本的失败照样计入)
  if (judged.aggregate.worst !== 'pass' || judged.release_passes < 3) throw gate('judged_missing');

  // 审批 → 凭证(§20.13 第 10 条;仍零连接)
  // MUTATION-ANCHOR: M-RC-APPR-REQUIRED(首次连接前核 storage 审批:缺 / 过期 / 换目标 / 用途不符即拒,零连接)
  remoteGates(d).approval();
  if (!d.backend.credentialsPresent()) throw new KwError('E_BACKEND_CREDENTIAL', { backend: kind });

  // 上传前扫描(第 6 条):同一批内存字节;命中 -> 写作废记录(hit)并 E_LEAK_SCAN_HIT
  const scanned = await scanUploadSet({
    words: d.words,
    credentialSources: d.credentialSources,
    probeId: () => d.seal.ids.next(),
    targetId,
    project: d.cfg.project.name,
    release: rendered,
  });
  if (scanned.kind === 'hit') {
    await voidRunForUploadHit(refInput);
    // MUTATION-ANCHOR: M-RC-NOECHO(拒绝只带封闭枚举:命中的规则 / 偏移 / 路径摘要与正文都不进错误)
    throw new KwError('E_LEAK_SCAN_HIT', { channel_id: 'upload_set' });
  }

  // 远端归属与类别 → 空操作判定(元组已在远端历史里;零写、不收尾预算)
  await checkInit(await d.backend.init.readInit(), {
    project: d.cfg.project.name,
    corpusClass: 'real',
    backend: kind,
    buckets: d.backend.ownerBuckets,
  });
  const head = assertHeadShape(await d.backend.source.readHead());
  const tuple: Anchor = {
    release_id: rel.release_id,
    generation: rel.generation,
    revision: rel.revision,
    release_sha256: rel.release_sha256,
  };
  // MUTATION-ANCHOR: M-RC-IDEMPOTENT(同一版本元组已在远端历史 -> 成功空操作,零版本内容写)
  if (head.history.some((a) => sameAnchor(a, tuple)))
    return Object.freeze({ kind: 'noop', release_id: rel.release_id, mirror: 'not_synced' });

  const pub = createRemotePublisher({ ...d, fs: snapFs, budget: d.budget });
  const out = await pub.publish({
    // MUTATION-ANCHOR: M-RC-POSITIVE(上传的是上传扫描签发的同一批封存字节;换成别的对象即被目标守卫拒、正向用例红)
    rendered: scanned.set.release,
    snapshotDir: snapDir,
    buildId: realBuildId(start.budget_confirmation_ref.quota_id, flags.run_id),
    incomplete: false,
    backend: kind,
    base: pending.base,
  });
  switch (out.kind) {
    case 'committed':
      // §20.13a C:提交后不同步镜像
      return Object.freeze({ kind: 'published', release_id: out.release_id, mirror: 'not_synced' });
    case 'committed_unconfirmed':
      throw new KwError('E_COMMIT_UNKNOWN', { release_id: out.release_id });
    case 'rejected_stale':
      throw new KwError('E_STALE_REJECTED', {
        release_id: out.release_id,
        ...(out.reason === undefined ? {} : { reason: out.reason }),
      });
    case 'aborted':
      throw new KwError(out.code, {
        release_id: out.release_id,
        ...(out.reason === undefined ? {} : { reason: out.reason }),
      });
  }
}
