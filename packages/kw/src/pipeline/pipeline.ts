import type { ValidatedConfig } from '../config/types.js';
import { mkdirs, readSmallFile, writeNewFile } from '../fs/util.js';
import { acquireOwnedLock } from '../lock/owned-lock.js';
import type { OwnedLockOptions } from '../lock/owned-lock.js';
import type { EvidenceVerifier } from '../evidence/verifier.js';
import { buildContrib, computeLostSources, diffManifests } from '../merge/lost.js';
import type { BlockState, ContribIndex } from '../merge/lost.js';
import { MERGER_RULES_VERSION } from '../merge/merger.js';
import type { BudgetGate } from '../budget/gate.js';
import { KwError } from '../ports/errors.js';
import type { KwErrorCode } from '../ports/errors.js';
import type { Clock, FsPort } from '../ports/fs.js';
import type { DenyLayer } from '../ports/model.js';
import type { SealedSnapshot } from '../ports/snapshot.js';
import type {
  Candidate,
  CandidateSource,
  Chunk,
  ChunkStatus,
  FileRejection,
  IssuedRecord,
  Manifest,
  Merger,
  RejectedHint,
  SourceBlock,
  StatedHold,
} from '../ports/types.js';
import type { GenerationAllocator } from '../alloc/generation.js';
import type { RevisionAllocator } from '../alloc/revision.js';
import { createChunker } from '../chunk/chunker.js';
import { currencyDrift, currencyOf } from '../source/currency.js';
import { assertSubjectsCurrent } from '../source/subject.js';
import { parseParamsDrift } from '../source/parse-params.js';
import type { SourceReader } from '../source/reader.js';
import { openSealed, verifySnapshot } from '../source/snapshot.js';
import { render, summarize } from '../render/renderer.js';
import type { Curator, GapReport } from '../render/types.js';
import type { Anchor, Publisher, ReleaseReader } from '../publish/types.js';
import type { RemoteBuildHooks } from '../remote/orchestrate.js';
import type { PendingStage } from '../remote/pending.js';
import { canonicalJson, utf8 } from '../util/hash.js';

export type PipelineDeps = {
  cfg: ValidatedConfig;
  fs: FsPort;
  clock: Clock;
  buildId: string;
  budget: Pick<BudgetGate, 'openBuild' | 'closeBuild' | 'usage'>;
  source: SourceReader;
  generations: GenerationAllocator;
  revisions: RevisionAllocator;
  publisher: Pick<Publisher, 'publish'>;
  /** 读上一版 contrib.json(只读;没有 current -> 首次构建)。 */
  previous: ReleaseReader;
  extractor: CandidateSource;
  verifier: EvidenceVerifier;
  merger: Merger;
  curator: Curator;
  /** 本构建内 ModelPipeline 的拒绝层(抽取 / 判定 / 整理三处共同的观察口)。 */
  /** 各阶段被拒的层。verify / curate 阶段的审批拒绝不经 BudgetGate(审批在预留之前),须由 Pipeline 自己据此否决发布。 */
  denials: {
    extract: () => readonly DenyLayer[];
    verify: () => readonly DenyLayer[];
    curate: () => readonly DenyLayer[];
  };
  /** 构建锁(D/state/build.lock,等待 0)的环境注入。 */
  lock: Omit<OwnedLockOptions, 'fs' | 'clock' | 'path' | 'timeoutMs'>;
  /**
   * KW6 远端后端(§20.4):分配之前的闸与镜像同步、发布后的再同步。只有远端装配给;给了即按 `base_bound` 带基版发布,
   * 且上一版快照不可用时停用丢源的「新证据」解除(§20.1 跨机丢源)。分配器与 `previous`(镜像读者)由装配换成远端实现。
   */
  remote?: RemoteBuildHooks;
  /**
   * KW6 §20.13 第 2 条:远端后端的真语料构建**不上传**,渲染结果暂存到 `data_dir/pending/<run_id>/`(`staged_remote`)。
   * 只有真语料远端装配给;给了即不调用 Publisher(零版本内容写),也不做发布后的镜像再同步。
   */
  stage?: PendingStage;
};

export type BuildOptions = {
  /** `--rebuild <snapshot_id>`:复用已封存快照,分配新修订号。 */
  rebuildSnapshotId?: string;
  /**
   * 真语料必给(§24 第 5 条;不给 -> `E_INTERNAL{sealed_wiring}`):对本次实际使用的那份封存清单再核一次现行口径,抛错即停。
   * 在冻结 / 打开之后、分配修订号与切块之前调用并等待其完成(异步拒绝同样停下),此时零模型请求。
   */
  assertSealed?: (manifest: Manifest) => void | Promise<void>;
};

export type BuildSummary = {
  release_id: string;
  snapshot_id: string;
  counts: {
    facts: number;
    current: number;
    conflict: number;
    unconfirmed: number;
    superseded: number;
  };
  gaps: Record<string, number>;
  planned_chunks: number;
  failed_chunks: number;
  rejected_files: number;
  parse_params_drift: number;
  /** `--rebuild` 时当前配置与封存清单的现行口径不同的来源数(§24 第 4 条);普通构建恒 0。 */
  currency_drift: number;
  /** 凭「来源这样写」现行的行数(§24 第 20 条);只在封存清单含 `stated` 来源时出键。 */
  current_stated?: number;
  usage: { build_charged: number; day_charged: number; build_max: number; daily_max: number };
  /** 远端后端才有:发布成功后镜像再同步的结果(失败不改变发布结果,§20.4)。 */
  mirror?: 'fresh' | 'stale';
  /** 真语料远端构建(`staged_remote`):已暂存、未上传;`pending_sha256` 供 build 登记。 */
  staged?: { run_id: string; pending_sha256: string };
};

const SNAPSHOT_ID_RE = /^g\d{8}-[0-9a-f]{8}$/;
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function stagedDir(cfg: ValidatedConfig, snapshotId: string): string {
  return `${cfg.paths.data_dir}/staged/${snapshotId}`;
}

/**
 * 重建入口:id 形状 -> 打开并核对封存快照 -> id 相符。
 * 只读清单,不看当前配置;流水线与真语料的登记前核对共用它。
 */
export async function openRebuildSnapshot(
  cfg: ValidatedConfig,
  fs: FsPort,
  snapshotId: string,
): Promise<SealedSnapshot> {
  if (!SNAPSHOT_ID_RE.test(snapshotId))
    throw new KwError('E_CONFIG', { path: 'rebuild', reason: 'snapshot_id' });
  const snap = await openSealed(stagedDir(cfg, snapshotId), fs);
  if (snap.manifest.snapshot_id !== snapshotId)
    throw new KwError('E_SNAPSHOT_MISMATCH', { reason: 'snapshot_id' });
  // 主体声明(§29)是例外:它必须与当前配置相同,在登记、分配修订号与任何请求之前核
  assertSubjectsCurrent(snap.manifest, cfg.sources);
  return snap;
}

async function readJson(fs: FsPort, path: string): Promise<unknown | null> {
  let b: Uint8Array | null;
  try {
    b = await readSmallFile(fs, path);
  } catch {
    return null;
  }
  if (b === null) return null;
  try {
    return JSON.parse(new TextDecoder().decode(b));
  } catch {
    return null;
  }
}

/** 上一版的 contrib 与清单(用于丢源判定);任何一项读不到 -> 按首次构建 / 无改名处理(保守:改名当删除)。 */
async function loadPrevious(d: PipelineDeps): Promise<{
  contrib: ContribIndex | null;
  releaseId: string | null;
  snapshotId: string | null;
  /** 丢源比较实际读取的版本元组(§20.1 基版);首次 = null。 */
  base: Anchor | null;
}> {
  let h;
  try {
    h = await d.previous.open();
  } catch (e) {
    if (e instanceof KwError && e.code === 'E_RELEASE_UNPUBLISHED')
      return { contrib: null, releaseId: null, snapshotId: null, base: null };
    throw e;
  }
  try {
    // 基版取自本次打开的同一个句柄(不另读一次指针);远端装配要求句柄给出信任锚
    // MUTATION-ANCHOR: M-RS-BASE-SAME-HANDLE
    const base = h.anchor ?? null;
    if (d.remote !== undefined && base === null)
      throw new KwError('E_INTERNAL', { reason: 'previous_anchor' });
    const page = await h.readPage('contrib.json');
    const j = JSON.parse(page.text) as ContribIndex;
    if (typeof j !== 'object' || j === null || typeof j.keys !== 'object' || j.keys === null) {
      throw new KwError('E_RELEASE_TAMPERED', { reason: 'contrib_shape' });
    }
    const id = h.release_id;
    const at = id.lastIndexOf('.r');
    return { contrib: j, releaseId: id, snapshotId: at < 0 ? null : id.slice(0, at), base };
  } finally {
    await h.close();
  }
}

async function loadHashes(fs: FsPort, dir: string): Promise<Record<string, string>> {
  const j = await readJson(fs, `${dir}/private/source-hashes.json`);
  return typeof j === 'object' && j !== null && !Array.isArray(j)
    ? (j as Record<string, string>)
    : {};
}

type Collected = {
  chunks: Chunk[];
  fileRejections: FileRejection[];
};

async function collect(d: PipelineDeps, snap: SealedSnapshot): Promise<Collected> {
  const chunker = createChunker({ fs: d.fs });
  const out: Collected = { chunks: [], fileRejections: [] };
  for await (const c of chunker.chunk(snap)) {
    if ('kind' in c && c.kind === 'file_rejected') out.fileRejections.push(c);
    else out.chunks.push(c as Chunk);
  }
  return out;
}

function exitOnPublish(o: Awaited<ReturnType<Publisher['publish']>>): string {
  switch (o.kind) {
    case 'committed':
      return o.release_id;
    case 'committed_unconfirmed':
      throw new KwError('E_COMMIT_UNKNOWN', { release_id: o.release_id });
    case 'rejected_stale':
      // §20.1:`base_bound` 的 reason(base_moved / stale_key)原样带到 CLI
      throw new KwError('E_STALE_REJECTED', {
        release_id: o.release_id,
        ...(o.reason === undefined ? {} : { reason: o.reason }),
      });
    case 'aborted':
      throw new KwError(o.code as KwErrorCode, {
        release_id: o.release_id,
        ...(o.reason === undefined ? {} : { reason: o.reason }),
      });
  }
}

/**
 * Pipeline(§8.1,单写者):配置校验与审批核对由组合根在构造本对象前完成;这里按序执行
 * 分配代际 -> 快照闸 -> 切块 -> 抽取 -> 出处校验 / 判定 -> 丢源 -> 合并 -> 渲染 -> 发布。任一阶段失败后续不执行,`current` 不变。
 */
export async function runBuild(d: PipelineDeps, opts: BuildOptions = {}): Promise<BuildSummary> {
  const cfg = d.cfg;
  const D = cfg.paths.data_dir;
  const events: Array<Record<string, string | number>> = [];
  const ev = (name: string, extra: Record<string, string | number> = {}): void => {
    events.push({ ev: name, ...extra });
  };
  await mkdirs(d.fs, `${D}/state`);
  let lock;
  try {
    lock = await acquireOwnedLock({
      ...d.lock,
      fs: d.fs,
      clock: d.clock,
      path: `${D}/state/build.lock`,
      timeoutMs: 0,
    });
  } catch (e) {
    if (e instanceof KwError && e.code === 'E_LOCK_TIMEOUT') throw new KwError('E_BUILD_LOCKED');
    throw e;
  }
  try {
    const summary = await execute(d, opts, ev);
    ev('end', { code: 'OK', release_id: summary.release_id, ...flatCounts(summary) });
    return summary;
  } catch (e) {
    ev('end', { code: e instanceof KwError ? e.code : 'E_INTERNAL' });
    throw e;
  } finally {
    await writeLog(d, events);
    await lock.release();
  }
}

function flatCounts(s: BuildSummary): Record<string, number> {
  const o: Record<string, number> = {
    facts: s.counts.facts,
    current: s.counts.current,
    conflict: s.counts.conflict,
    unconfirmed: s.counts.unconfirmed,
    superseded: s.counts.superseded,
    planned_chunks: s.planned_chunks,
    failed_chunks: s.failed_chunks,
    parse_params_drift: s.parse_params_drift,
    currency_drift: s.currency_drift,
    ...(s.current_stated !== undefined ? { current_stated: s.current_stated } : {}),
  };
  for (const [k, v] of Object.entries(s.gaps)) o[`gap_${k}`] = v;
  return o;
}

/** 构建日志:只存阶段、计数、code、id;不存原值 / 引文 / 请求体(§2)。写日志失败不改变构建结果。 */
async function writeLog(
  d: PipelineDeps,
  events: Array<Record<string, string | number>>,
): Promise<void> {
  try {
    const dir = `${d.cfg.paths.data_dir}/logs`;
    await mkdirs(d.fs, dir);
    await writeNewFile(
      d.fs,
      `${dir}/build-${d.buildId}.jsonl`,
      utf8(events.map((e) => canonicalJson({ ...e, build_id: d.buildId })).join('\n') + '\n'),
    );
  } catch {
    /* 日志是尽力而为 */
  }
}

/**
 * verify / curate 阶段的审批拒绝(§7.12):审批在预留之前判定,BudgetGate 并不知情,
 * 退化为 gap / 空序后构建本会继续发布;此处据 denials 否决(预算层的拒绝由 verdict 的 denied_phase 否决)。
 */
async function vetoApprovalDenials(d: PipelineDeps): Promise<void> {
  const phase = (['verify', 'curate'] as const).find((p) =>
    // MUTATION-ANCHOR: M-VETO-APPROVAL-PHASE
    d.denials[p]().includes('approval'),
  );
  if (phase === undefined) {
    // 最终出站正文扫描的拒绝(§19.15)与审批拒绝同口径:verify / curate 阶段退化为 gap 后不得发布
    // MUTATION-ANCHOR: M-S53-OUTBOUND-VETO(去掉 -> 出站扫描拒绝的 verify 调用被当作 gap,构建照常发布)
    const scanned = (['verify', 'curate'] as const).find((p) =>
      d.denials[p]().includes('outbound_scan'),
    );
    if (scanned === undefined) {
      // 来源标签拒绝(§19.16)同口径:`provenance` 是内部层(不落账),对外仍是既有 E_BUDGET_VETO 形态
      // MUTATION-ANCHOR: M-S53B-PROVENANCE-VETO(去掉 -> 来源校验拒绝的 verify 调用被当作 gap,构建照常发布)
      const unproven = (['verify', 'curate'] as const).find((p) =>
        d.denials[p]().includes('provenance'),
      );
      if (unproven === undefined) {
        // attempt 登记前置拒绝(§19.26-w4)同口径:内部层,对外仍是既有 E_BUDGET_VETO 形态
        // MUTATION-ANCHOR: M-WIRE-ATTEMPT-VETO-MAP(去掉 -> attempt 拒绝的 verify 调用被当作 gap,构建照常发布)
        const unregistered = (['verify', 'curate'] as const).find((p) =>
          d.denials[p]().includes('attempt'),
        );
        if (unregistered === undefined) return;
        await d.budget.closeBuild(d.buildId, 'stopped');
        throw new KwError('E_BUDGET_VETO', { reason: `attempt_in_${unregistered}` });
      }
      await d.budget.closeBuild(d.buildId, 'stopped');
      throw new KwError('E_BUDGET_VETO', { reason: `provenance_in_${unproven}` });
    }
    await d.budget.closeBuild(d.buildId, 'stopped');
    throw new KwError('E_BUDGET_VETO', { reason: `outbound_scan_in_${scanned}` });
  }
  await d.budget.closeBuild(d.buildId, 'stopped');
  throw new KwError('E_BUDGET_VETO', { reason: `approval_denied_in_${phase}` });
}

/**
 * verify / curate 阶段的连接熔断(§19.26-ng):判定器 / 整理器把被拒尝试退化为 gap / 空序,构建本会继续发布;
 * 此处据 denials 停机(构建不完整,退出码 5,不发布)。排在审批类否决之后(那些是退出码 4 的违规,优先)。
 */
async function stopOnUnreachable(d: PipelineDeps): Promise<void> {
  // MUTATION-ANCHOR: M-NETGUARD-LATE-STOP(去掉 -> 核对阶段熔断后被拒的判定当作 gap,构建照常发布)
  const phase = (['verify', 'curate'] as const).find((p) => d.denials[p]().includes('unreachable'));
  if (phase === undefined) return;
  await d.budget.closeBuild(d.buildId, 'stopped');
  throw new KwError('E_BUILD_INCOMPLETE', { stop: 'unreachable', phase });
}

async function execute(
  d: PipelineDeps,
  opts: BuildOptions,
  ev: (name: string, extra?: Record<string, string | number>) => void,
): Promise<BuildSummary> {
  const cfg = d.cfg;
  // 真语料走远端:必须暂存(§20.13 第 2 条);暂存只属于真语料远端装配。任一不成对 -> 零模型调用即拒
  // MUTATION-ANCHOR: M-RC-BUILD-STAGE-PAIRED(真语料远端未给暂存 / 非真语料远端给了暂存 -> 拒;去掉即真语料构建可能走到上传)
  if ((cfg.project.corpus === 'real' && d.remote !== undefined) !== (d.stage !== undefined))
    throw new KwError('E_INTERNAL', { reason: 'stage_wiring' });
  // 真语料必须带封存口径核对(§24 第 5 条);漏接 -> 开账与冻结之前即拒
  // MUTATION-ANCHOR: M-CUR-SEALED-REQUIRED(去掉 -> 装配漏传核对时真语料构建照常进行)
  if (cfg.project.corpus === 'real' && opts.assertSealed === undefined)
    throw new KwError('E_INTERNAL', { reason: 'sealed_wiring' });
  await d.budget.openBuild(d.buildId);

  // 2. 代际 -> 快照闸
  let snap: SealedSnapshot;
  if (opts.rebuildSnapshotId !== undefined) {
    snap = await openRebuildSnapshot(cfg, d.fs, opts.rebuildSnapshotId);
    await opts.assertSealed?.(snap.manifest);
    // 远端:旧快照的语料类别在任何连接之前核(§20.0 (b)),之后同步镜像,再分配修订号
    if (d.remote !== undefined) await d.remote.prepare(snap.manifest);
  } else {
    // 远端:连接前的闸 + 镜像同步,先于分配代际(§20.4;失败 -> 构建失败且零模型调用)
    if (d.remote !== undefined) await d.remote.prepare(null);
    const gen = await d.generations.allocate();
    snap = await d.source.freeze(cfg, gen);
    // MUTATION-ANCHOR: M-CUR-SEALED-RECHECK(去掉 -> 登记后才换掉的封存口径不再被拒)
    await opts.assertSealed?.(snap.manifest);
  }
  const manifest: Manifest = snap.manifest;
  ev('snapshot', {
    snapshot_id: manifest.snapshot_id,
    files: manifest.files.length,
    rejected: manifest.rejected.length,
    skipped: manifest.skipped.length,
  });
  const revision = await d.revisions.allocate(manifest.generation);
  const releaseId = `${manifest.snapshot_id}.r${String(revision).padStart(3, '0')}`;
  const drift =
    opts.rebuildSnapshotId !== undefined ? parseParamsDrift(manifest, cfg.sources).length : 0;
  const driftCurrency =
    opts.rebuildSnapshotId !== undefined ? currencyDrift(manifest, cfg.sources).length : 0;

  // 3. 切块
  const { chunks, fileRejections } = await collect(d, snap);
  ev('chunk', { planned_chunks: chunks.length, file_rejected: fileRejections.length });

  // 4. 抽取(§8.3:策略拒绝连续 N 块停机;抽取阶段被拒 -> 停机退出码 4;未处理的块按 failed)
  const status = new Map<string, ChunkStatus>();
  const candidates = new Map<string, Candidate[]>();
  let streak = 0;
  let stop: 'none' | 'policy' | 'denied' | 'unreachable' = 'none';
  for (const c of chunks) {
    if (stop !== 'none') {
      status.set(c.chunk_id, 'failed');
      continue;
    }
    const r = await d.extractor.extract(c);
    if (r.kind === 'ok') {
      status.set(c.chunk_id, 'ok');
      candidates.set(c.chunk_id, r.candidates);
      streak = 0;
    } else if (r.kind === 'refused') {
      status.set(c.chunk_id, 'refused');
      streak++;
      if (streak >= cfg.model.failure.policy_stop_streak) stop = 'policy';
    } else {
      status.set(c.chunk_id, 'failed');
      streak = 0;
      if (r.cause === 'budget_denied' && d.denials.extract().length > 0) stop = 'denied';
      // 连接熔断(§19.26-ng):剩余块不再发请求,按 failed 计;构建不完整(退出码 5)
      // MUTATION-ANCHOR: M-NETGUARD-BUILD-STOP(不停机 -> 熔断后仍逐块调用管线,构建可能越过失败阈值继续)
      if (r.cause === 'unreachable') stop = 'unreachable';
    }
  }
  const failed = chunks.filter((c) => status.get(c.chunk_id) === 'failed').length;
  ev('extract', { failed_chunks: failed, stop });
  if (stop === 'denied') {
    await d.budget.closeBuild(d.buildId, 'stopped');
    throw new KwError('E_BUDGET_VETO', { reason: 'denied_in_extract' });
  }
  const authorized = manifest.files.length + manifest.rejected.length + manifest.skipped.length;
  const rejectedFiles = new Set<string>([
    ...manifest.rejected.map((r) => r.path),
    ...manifest.skipped.map((r) => r.path),
    ...fileRejections.map((r) => r.file),
  ]);
  const fileRate = authorized === 0 ? 0 : rejectedFiles.size / authorized;
  const extractRate = chunks.length === 0 ? 0 : failed / chunks.length;
  if (
    stop === 'policy' ||
    stop === 'unreachable' ||
    extractRate > cfg.model.failure.max_rate ||
    fileRate > cfg.model.failure.max_rate
  ) {
    await d.budget.closeBuild(d.buildId, 'stopped');
    throw new KwError('E_BUILD_INCOMPLETE', {
      stop,
      failed_chunks: failed,
      planned_chunks: chunks.length,
      rejected_files: rejectedFiles.size,
    });
  }

  // 5. 出处校验 -> 语义判定 -> 签发
  const records: IssuedRecord[] = [];
  const hints: RejectedHint[] = [];
  const holds: StatedHold[] = [];
  const gapCounts: Record<string, number> = {};
  const gapBlocks: Record<string, Set<string>> = {};
  const gap = (code: string, c: Chunk): void => {
    gapCounts[code] = (gapCounts[code] ?? 0) + 1;
    (gapBlocks[code] ??= new Set()).add(c.source_block_id);
  };
  for (const c of chunks) {
    if (status.get(c.chunk_id) !== 'ok') continue;
    for (const cand of candidates.get(c.chunk_id) ?? []) {
      const o = await d.verifier.verify(cand, c, snap);
      // 先收提示再分支:签发、缺口、判定失败三种结果都可能带(§24 第 13 条),漏收等于放宽
      // MUTATION-ANCHOR: M-CUR-HOLDS-WIRE(任一分支不收 -> 被否定、没判成的竞争值不留痕,另一个值上位)
      if (o.kind !== 'rejected') holds.push(...(o.holds ?? []));
      if (o.kind === 'issued') {
        records.push(o.record);
        // 已签发但没有提升的陈述(§24):只有计数,不记块 id
        // MUTATION-ANCHOR: M-CUR-REJECT-WIRE(不接 -> 看不到没有提升的条数与原因)
        for (const k of o.diag ?? []) gapCounts[k] = (gapCounts[k] ?? 0) + 1;
      } else if (o.kind === 'judge_failed') gap('judge_failed', c);
      else {
        gap(o.code, c);
        if (o.hint) hints.push(o.hint);
        // 语义丢弃的原因 × 字段子计数(§23):只有计数,不记块 id
        // MUTATION-ANCHOR: M-EXT3-DIAG-WIRE(不接子计数 -> 构建输出与 gaps.md 看不到丢弃原因)
        if (o.kind === 'gap') for (const k of o.diag ?? []) gapCounts[k] = (gapCounts[k] ?? 0) + 1;
      }
    }
  }
  ev('verify', { issued: records.length, hints: hints.length });
  // 验签并算派生资格,只算这一次;丢源检查与合并共用(§24 第 17 条)
  const eligibility = d.merger.resolve(records);
  if (eligibility.mismatched > 0) gapCounts['stated_dup_mismatch'] = eligibility.mismatched;

  // 6. 丢源 -> 合并
  const prev = await loadPrevious(d);
  let renamed = new Map<string, string>();
  // 上一版快照可用(同快照重建,或本机封存目录核验通过);不可用 -> 改名按删除处理
  let prevSnapshotOk = prev.snapshotId === manifest.snapshot_id;
  if (prev.snapshotId !== null && prev.snapshotId !== manifest.snapshot_id) {
    try {
      const pdir = stagedDir(cfg, prev.snapshotId);
      const pm = await verifySnapshot(pdir, d.fs);
      renamed = diffManifests(
        pm,
        manifest,
        await loadHashes(d.fs, pdir),
        await loadHashes(d.fs, snap.dir),
      ).renamed_paths;
      prevSnapshotOk = true;
    } catch (e) {
      if (!(e instanceof KwError)) throw e; // 上一版快照不可用:保守按删除处理(不判改名)
    }
  }
  const cur = new Map<string, BlockState>();
  const curBlocks = new Map<string, SourceBlock & { file: string }>();
  for (const c of chunks) {
    const st = status.get(c.chunk_id);
    for (const b of c.blocks) {
      cur.set(b.source_block_id, {
        status: st === 'ok' ? 'ok' : st === 'refused' ? 'refused' : 'failed',
        text_sha256: b.text_sha256,
      });
      curBlocks.set(b.source_block_id, { ...b, file: c.file });
    }
  }
  const lost = computeLostSources({
    prev: prev.contrib,
    prevReleaseId: prev.releaseId,
    cur,
    rejectedFiles,
    renamed,
    ack: cfg.lost_ack,
    issued: records,
    eligibility,
    curBlocks,
    snapshot_date: manifest.created_at.slice(0, 10),
    sinceRelease: releaseId,
    project: cfg.project.name,
    // §20.1 跨机丢源:远端且存在上一版而其快照不可用 -> 本次停用「新证据」解除
    // MUTATION-ANCHOR: M-RS-LOST-NO-NEWS-WIRE
    disableNewEvidence: d.remote !== undefined && prev.contrib !== null && !prevSnapshotOk,
  });
  const merged = d.merger.merge({
    records,
    lost,
    hints,
    holds,
    eligibility,
    snapshot_date: manifest.created_at.slice(0, 10),
    rules_version: MERGER_RULES_VERSION,
    project: cfg.project.name,
  });
  ev('merge', { facts: merged.facts.length });
  const statedRows = manifest.sources.some((s) => currencyOf(manifest, s.id) === 'stated')
    ? {
        // MUTATION-ANCHOR: M-CUR-STATED-COUNT(数成全部现行行 / 恒 0 -> 构建输出看不出有多少行只凭陈述)
        current_stated: merged.facts
          .flatMap((f) => f.rows)
          .filter((r) => r.reason === 'current_stated').length,
      }
    : {};

  // 7. 渲染
  const curatorIds = await d.curator.order(merged.facts.map(summarize));
  await vetoApprovalDenials(d);
  await stopOnUnreachable(d);
  const gaps: GapReport = {
    counts: gapCounts,
    block_ids: Object.fromEntries(Object.entries(gapBlocks).map(([k, v]) => [k, [...v].sort(cmp)])),
  };
  const rendered = render(merged.facts, {
    project: cfg.project.name,
    language: cfg.project.language,
    snapshot: manifest,
    release_id: releaseId,
    revision,
    merger_version: MERGER_RULES_VERSION,
    curator_ids: curatorIds,
    contrib: buildContrib(records, curBlocks, lost, cfg.project.name),
    gaps,
  });
  ev('render', { files: rendered.files.length });

  // 8'. 真语料远端:暂存,不发布(零版本内容写;远端提交另由 `kw publish` 完成,其成败不回写本次 build)
  // MUTATION-ANCHOR: M-RC-BUILD-NO-UPLOAD(真语料远端构建只暂存:改成照常发布即在构建里上传版本内容)
  if (d.stage !== undefined) {
    const staged = await d.stage({ rendered, manifest, base: prev.base });
    ev('stage', { files: rendered.files.length });
    const u0 = await d.budget.usage(d.buildId);
    return {
      release_id: releaseId,
      snapshot_id: manifest.snapshot_id,
      counts: rendered.release.counts,
      gaps: gapCounts,
      planned_chunks: chunks.length,
      failed_chunks: failed,
      rejected_files: rejectedFiles.size,
      parse_params_drift: drift,
      currency_drift: driftCurrency,
      ...statedRows,
      usage: {
        build_charged: u0.build_charged,
        day_charged: u0.day_charged,
        build_max: u0.build_max,
        daily_max: u0.daily_max,
      },
      staged: { run_id: staged.run_id, pending_sha256: staged.pending_sha256 },
    };
  }

  // 8. 发布(Publisher PRECHECK 自己调用 verdict,不信任这里的任何结论)
  const published = exitOnPublish(
    await d.publisher.publish({
      rendered,
      snapshotDir: snap.dir,
      buildId: d.buildId,
      incomplete: false,
      backend: cfg.storage.backend,
      ...(d.remote !== undefined ? { base: prev.base } : {}),
    }),
  );
  const mirror = d.remote === undefined ? undefined : await d.remote.afterPublish();
  const u = await d.budget.usage(d.buildId);
  return {
    release_id: published,
    snapshot_id: manifest.snapshot_id,
    counts: rendered.release.counts,
    gaps: gapCounts,
    planned_chunks: chunks.length,
    failed_chunks: failed,
    rejected_files: rejectedFiles.size,
    parse_params_drift: drift,
    currency_drift: driftCurrency,
    ...statedRows,
    usage: {
      build_charged: u.build_charged,
      day_charged: u.day_charged,
      build_max: u.build_max,
      daily_max: u.daily_max,
    },
    ...(mirror === undefined ? {} : { mirror }),
  };
}
