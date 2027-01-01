/**
 * §21 V1 装配块 C2——个人步 S1 / S2 / 压缩 / 污染扫描的**生产适配器**(照 `assemble-write.ts`:本文件是拿真实写出口的装配层;`personal/steps/*` 的纯编排经端口注入它)。
 * 只被 `assemble-worker.ts` 与 `assemble-view.ts`(只取权威读取、工作副本口与配额占用)import;S0 的工具箱由 assemble-worker 注入(`PersonalToolkit`,避免与它循环 import)。
 *
 * 惰性 / 边界:
 *  - 工厂求值零 IO;端口方法被调用时才有 I/O(`kit` 惰性构造:存储核、仓库依赖、回滚依赖);
 *  - **写端口只在最外层包装**(`round.writeAdapter`):每个对外端口方法各一个包装;包装内部调用的叶子端口(工作副本、审计、凭据写、journal)**不再包装**(写适配器单飞:嵌套 = `internal`);
 *  - 个人锁:端口收**被包装的句柄**(`wrapPersonalLock`:丢失转型为 `PersonalLockLost`,不会被 worker 映射成 UNRECORDABLE);存储核要的 `LockCap` 是对原始句柄的委托壳(`assertHeld` 同样转型);
 *  - 不装配任何增影响能力(没有 `grantCanary`、`runPersonalStep`、建仓、创建提交):S1 的 `openPersonalRepo` 只用 `{mode:'complete_only'}`;`mode:'bootstrap'` 在本文件里没有调用方;
 *  - 不装配的事实源(不臆测,只少一道熔断 / 只少一项展示):`budget_high_legacy` / `cost_high_legacy` / `redaction_changed` / 上线代理事件日;`rollback_stalled` / `protection_marks`(auto-view 写者在 `assemble-view.ts`,自行从记录与审计取)。
 */
import * as path from 'node:path';
import { KIT_VERSION } from '../contracts/meta.js';
import { judgeEvidence } from '../contracts/vendor.js';
import { ruleSha256 } from '../lifecycle/rule-hash.js';
import {
  CandidateWorkingCopySchema,
  type CandidateWorkingCopy,
  type PersonalLifecycleRecord,
} from '../contracts/rsi-personal.js';
import { RSI_DIR_MODE, RSI_MAX_SESSIONS_PER_ARM, RsiCountsSchema } from '../contracts/rsi.js';
import type { IoContext } from '../io/paths.js';
import { lstat, readDir, readFileSafe, statDirSafe } from '../io/read-fs.js';
import { mkdirp } from '../io/safe-fs.js';
import { makeAnalysisSource } from './analysis/read.js';
import { flushJournal, type JournalSink } from './analysis/journal.js';
import { runAnalysis, type AnalysisOutcome } from './analysis/run.js';
import { makeAnalysisReadPorts } from './analysis/source-ports.js';
import { isAutoLoopEffective, resolveAutoConfig } from './auto-config.js';
import { writeRsiFileAtomic } from './canary/atomic-write.js';
import { reconcileCaches } from './canary/canary-reconcile.js';
import { CANARY_FILES } from './canary/files.js';
import { readCanaryDoc } from './canary/permit-read.js';
import { buildRsiPolicy, policyFingerprint } from './config.js';
import { RsiLockError } from './lock-error.js';
import type { RsiLockHandle } from './lock.js';
import { RSI_DIR_OWNER, RSI_FILE_OWNER, rsiDirReadonly } from './lock-read.js';
import {
  autoRelease,
  applyAutoRelease,
  evaluateTriggers,
  noObservation,
  type BreakerDeps,
  type TriggerFacts,
} from './personal/breaker.js';
import type { EnvReader, StepEnv, WorkingStore } from './personal/candidate-ports.js';
import {
  personalRepoPureReader,
  personalRepoStore,
  type PureRecordsReader,
} from './personal/candidate-repo.js';
import { openPersonalRepo, type PersonalLocks, type PersonalRepoDeps } from './personal/commit.js';
import { quotaUsedPct, type ResidentAuto } from './personal/facts/budget-collector.js';
import { residentOf } from './personal/facts/gate-globals.js';
import { makeHeadAtomReader } from './personal/facts/head-atom-reader.js';
import { makeHomeReadPort } from './personal/read/home-reads.js';
import { newLayerRecorder } from './personal/effects-layers.js';
import { legacyKeyedEffects } from './personal/effects-adapter.js';
import { lazyRecordedOf, makeNearSourceFor } from './assemble-near.js';
import type { GitSpawn } from './personal/read/git-readonly.js';
import { keyedAuditSink, recoverTerminalEffects } from './personal/effects-recover.js';
import { isSealedInterval, type EntrySeal } from './personal/entry-stamp.js';
import { onAnalysisOutcome } from './personal/harm-chain.js';
import { ownerRepoFingerprints, personalHome } from './personal/home-state.js';
import { makeJudgeEvaluate, makeJudgeReduceSlot } from './personal/judge-reduce.js';
import type { JudgeGrowthSlot, JudgeReduceReport, JudgeReduceSlot } from './personal/judge-slot.js';
import { readEntryGen } from './personal/read/entry-gen-read.js';
import { makeProposalJudgeSource, type JudgeAttribution } from './personal/read/judge-source.js';
import type { PersonalLockHandle } from './personal/personal-lock.js';
import {
  expireShadowQueues,
  makeStepRunner,
  reconcileRevocationLines,
  type ReconcileOut,
  type RunnerOut,
} from './personal/reduce-step.js';
import { writeRevocationDetailed } from './personal/revoke-write.js';
import {
  homeRevocationReader,
  homeRevocationWriter,
  homeTxnStore,
  v1PayloadSync,
  type CacheCleanup,
} from './personal/rollback-ports.js';
import { personalRepoRemoval, recordedShaReader } from './personal/rollback-repo.js';
import {
  resumeAll,
  startRollback,
  type RollbackDeps,
  type RollbackOutcome,
  type RollbackRequest,
} from './personal/rollback.js';
import { PersonalLockLost, isRsiLockLost } from './personal/stage/errors.js';
import { muteDown, tripAndMuteGuarded, type MuteLadderPorts } from './personal/stage/ladder.js';
import { wrapPersonalLock } from './personal/stage/lock-identity.js';
import type {
  EnforceResult,
  FlagUpdate,
  MutedVerdict,
  RecoveryPort,
  ReducePort,
  SafetyPort,
  StepOutcome,
  Compactor,
} from './personal/stage/ports.js';
import type { BothRound, RsiOnlyRound } from './personal/stage/round.js';
import type { RoundBudget } from './personal/stage/settle.js';
import type { TaintCandidate } from './personal/stage/taint-types.js';
import type { PersonalCtx, RsiOnlyTripReason, TripReason } from './personal/stage/types.js';
import { canaryDays, rollbackPending, utcDay } from './personal/transition-table.js';
import {
  createRepoRecovery,
  outcomeOfOpen,
  type OpenOutcome,
} from './personal/steps/repo-recover.js';
import type { BothPorts } from './personal/steps/run-steps.js';
import { updateFlags } from './personal/steps/flag-update.js';
import { HALT_PREFIX } from './personal/steps/s1-recover.js';
import {
  type CandidateListing,
  type CandidateSource,
  type ExcludeRescan,
  type PurgeJournalFacts,
  type RunTaintState,
  type StagingBound,
  type TaintFactsPort,
  TaintApplyFailed,
} from './personal/steps/steps-types.js';
import { createTaintScanner } from './personal/steps/taint-scan.js';
import { classifierFor, readRsiFixed } from './services/attribution.js';
import { readPurgeJournal } from './services/purge-journal.js';
import { isStagingId, listStaging, probeStagingDir, readMark } from './services/staging.js';
import { taintNewlyExcludedReportWith } from './services/taint.js';
import { parseRsiStateDoc } from './state.js';
import { sweepDerivedAudits } from './store/audit-sweep.js';
import { compactorOf } from './store/compactor.js';
import { StoreError } from './store/errors.js';
import { createReconcileSource } from './store/reconcile-source.js';
import { snapshotRecordsPort } from './store/records-snapshot.js';
import { safeStoreFs } from './store/fs-port.js';
import type { LockCap, SealRegion } from './store/ports.js';
import { newRoundFacts, type RoundFacts } from './personal/growth/round-facts.js';
import { makeJudgeGrowthSlot } from './personal/judge-reduce.js';
import { assembleRsiStore, type RsiStore } from './store/store.js';
import { RsiFailClosedError, type RsiServiceCtx } from './types.js';

// ---------------------------------------------------------------------------
// 注入的 S0 工具箱 / 配置
// ---------------------------------------------------------------------------
export interface RsiRef {
  readonly sctx: RsiServiceCtx;
  readonly lock: PersonalCtx['lock'];
  readonly now: () => Date;
}
/** assemble-worker 的 S0 实现(阶梯端口 / 熔断依赖 / 完整阶梯),本文件复用同一份,不复制算法 */
export interface PersonalToolkit {
  breakerDeps(c: RsiRef, phase: number): BreakerDeps;
  ladderPorts(c: RsiRef): MuteLadderPorts;
  enforce(c: RsiRef, phase: number): Promise<EnforceResult>;
}
export interface StepsAssemblyDeps {
  readonly phase: number;
  readonly toolkit: PersonalToolkit;
  /** 本轮取到的**原始**个人锁句柄(取锁闭包捕获;`HeldPersonal` 包装不外泄) */
  rawPersonal(): PersonalLockHandle | null;
  /**
   * 受限只读 git 的出口(near 来源的 HEAD 原子读用;生产 = `resolveWiredGitPath` + `productionGitSpawn`,由 `assembleWorkerStage` 注入)。
   * 缺省(单测里的字面量)= 未装配:`near` 仍传,读 `unreadable` → 含黑名单的批次 deferred(绝不回落 `[]`)。
   */
  readonly git?: { path(): Promise<string | null>; spawn: GitSpawn };
  /**
   * W9b 注入点(测试 / 特殊装配用):给了就用它;**缺省 = 生产实现**(`makeJudgeReduceSlot`,读端口现算归属,见 `makeBothPorts`)。
   * 想要「判决不可用」的行为,注入一个报告 `unavailable: true` 的槽。
   */
  readonly judge?: JudgeReduceSlot;
  /**
   * 判官记录校验用的 `vendor_overrides`(覆盖层 `[reflect] vendor_overrides`)。rsi 的配置读取不含它,本期生产缺省 `{}`:
   * 覆盖层追加的模型族校验不过 → `not_verified` → 不收紧(只会少收紧,不会多放行)。与 `rsi show` 的展示端(未接线)接线时须绑同一份。
   */
  readonly judgeVendorOverrides?: Readonly<Record<string, string>>;
  /**
   * V1.5 块 b 评估日志的旁路写口(R21-25.3):缺省 = 不记。只在 `runAnalysisStep` 里、所有转移做完之后调用;
   * 不属于任何写适配器的转移逻辑,sink 抛错 / 慢 / 丢写都不改变 `StepOutcome`。
   */
  readonly journalSink?: JournalSink;
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------
const isLockish = (e: unknown): boolean =>
  isRsiLockLost(e) || e instanceof PersonalLockLost || e instanceof RsiLockError;

async function rsiDirOf(io: IoContext): Promise<string | null> {
  const r = await rsiDirReadonly(io);
  if (r.kind === 'ok') return r.dir;
  if (r.kind === 'missing') return null;
  throw new RsiLockError('state_dir_unsafe');
}
async function needRsiDir(io: IoContext): Promise<string> {
  const d = await rsiDirOf(io);
  if (d === null) throw new RsiLockError('state_dir_unsafe');
  return d;
}
export async function present(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
}
export const homeOf = (io: IoContext): string => {
  const home = io.hostEnv['HOME'];
  if (home === undefined || !path.isAbsolute(home)) throw new RsiLockError('internal');
  return home;
};
const haltOutcome = (h: string): StepOutcome => ({ kind: 'incomplete', why: `${HALT_PREFIX}${h}` });
/**
 * 权威副本读 `invalid` 的步骤结局:合法的 bootstrap journal 在场(`why = 'bootstrap_pending'`:建仓被中断、尚未建成)**不是**仓库损坏——
 * 该步跳过(S1 已报 `incomplete{bootstrap_pending}`),不 halt(halt `repo_invalid` 会使本轮 unsettled,进而否决 S3 的续做授权);其余 `invalid` 仍 halt。
 */
const repoInvalidOutcome = (why: string): StepOutcome =>
  why === 'bootstrap_pending'
    ? { kind: 'skipped', why: 'repo_bootstrap_pending' }
    : haltOutcome('repo_invalid');
const isoZ = (d: Date): string => `${d.toISOString().slice(0, 19)}Z`;

function outcomeOfRollback(o: RollbackOutcome): StepOutcome {
  if (o.status === 'complete' || o.status === 'revocation_complete') return { kind: 'done' };
  const cause = 'cause' in o ? o.cause : 'unknown';
  return { kind: 'incomplete', why: `rollback_${o.status}:${cause}` };
}

/** worker 传入的真实 rsi 锁句柄(`HeldRsi` 只声明了 nonce / assertHeld;taint 续做要完整句柄):不是完整句柄 = fail-closed */
export function fullRsiHandle(lock: PersonalCtx['lock']): RsiLockHandle {
  const h = lock as Partial<RsiLockHandle>;
  if (typeof h.path !== 'string' || typeof h.release !== 'function') {
    throw new RsiFailClosedError('internal');
  }
  return lock as RsiLockHandle;
}

export const COPY_NAME = /^(ra_[0-9a-f]{12})\.json$/;

// ---------------------------------------------------------------------------
// auto-view 写者(`assemble-view.ts`)的权威读取:它到存储核的路径只经本组合根,不另立组合根
// ---------------------------------------------------------------------------
/** 由权威记录派生保护标记行;记录不合规(`StoreError`)= `null` */
export async function deriveViewMarks(all: Awaited<ReturnType<PureRecordsReader['readAll']>>) {
  try {
    const source = createReconcileSource({ records: { readAll: async () => all } });
    const derived = await source.derivedThrough('9999-12-31');
    return derived.filter((d) => d.locator.kind === 'protection').map((d) => d.row);
  } catch (e) {
    if (e instanceof StoreError) return null;
    throw e;
  }
}

export { readViewAudit } from './store/audit-view-read.js';

/**
 * 自动配额占用(W0-53 M4c):逐条取占用渲染预算的记录在私有仓库 HEAD 里的原子文件,与 G5 同一套读口和口径。没有这样的记录 = 不读 git、记 0。
 * 回滚已经把文件删掉、`deploy` 还没清完的记录不再占用,记 0:否则视图恰好在回滚没做完的时候停住。其余任何一条读不出、对不上、或档位不可用 → `null`(本次不写视图)。
 */
export async function readViewBudgetPct(
  d: {
    io: IoContext;
    config: PersonalCtx['sctx']['config'];
    home: string;
    gitPath: () => Promise<string | null>;
    gitSpawn: GitSpawn;
  },
  records: readonly PersonalLifecycleRecord[],
): Promise<number | null> {
  const held = records.filter(
    (r) => r.deploy.claude !== 'none' || r.deploy.pi !== 'none' || r.deploy.codex !== 'none',
  );
  if (held.length === 0) return 0;
  const auto = resolveAutoConfig(d.config);
  if (auto.status !== 'ok') return null;
  const atoms = makeHeadAtomReader({
    home: makeHomeReadPort(d.home),
    recorded: lazyRecordedOf({
      gitPath: d.gitPath,
      gitSpawn: d.gitSpawn,
      gitDir: path.join(personalHome(d.io, d.home).repoDir, '.git'),
    }),
  });
  try {
    const residents: ResidentAuto[] = [];
    for (const r of held) {
      // MUTATION-ANCHOR: view-removed-atom-not-resident
      if (rollbackPending(r) && (await atoms.read(r)) === null) continue;
      residents.push(await residentOf(r, (x) => atoms.read(x)));
    }
    return quotaUsedPct(residents, auto.profile);
  } catch (e) {
    if (isLockish(e)) throw e;
    return null;
  }
}

// ---------------------------------------------------------------------------
// 工作副本 / 环境(生产适配器;D1b 要求 C2 先合)
// ---------------------------------------------------------------------------
/** `.state/rsi/candidates/<id>.json` 的读写(持 rsi 锁;strict schema,不合规整体抛错 = fail-closed,不跳过坏副本) */
export function makeWorkingStore(
  io: IoContext,
  held: { assertHeld(): Promise<void> },
  rsiDir: string,
): WorkingStore {
  const dir = path.join(rsiDir, 'candidates');
  return {
    async list(): Promise<CandidateWorkingCopy[]> {
      const st = await statDirSafe(dir, { owner: RSI_DIR_OWNER });
      if (st.kind === 'missing') return [];
      if (st.kind === 'unsafe') throw new RsiLockError('state_dir_unsafe');
      const out: CandidateWorkingCopy[] = [];
      for (const e of await readDir(dir)) {
        if (!COPY_NAME.test(e.name) || !e.isFile || e.isSymbolicLink) continue;
        const r = await readFileSafe(path.join(dir, e.name), {
          maxBytes: 64 * 1024,
          owner: RSI_FILE_OWNER,
        });
        if (r.kind !== 'ok') throw new RsiFailClosedError('state_dir_unsafe');
        const p = CandidateWorkingCopySchema.parse(JSON.parse(r.bytes.toString('utf8')));
        if (`${p.id}.json` !== e.name) throw new RsiFailClosedError('internal');
        out.push(p);
      }
      return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    },
    async put(copy: CandidateWorkingCopy): Promise<void> {
      const p = CandidateWorkingCopySchema.parse(copy); // 整份合法才写
      await held.assertHeld();
      await mkdirp(io, dir, RSI_DIR_MODE);
      await writeRsiFileAtomic(io, dir, `${p.id}.json`, `${JSON.stringify(p)}\n`, [held]);
    },
  };
}

type PauseFacts =
  { readonly kind: 'ok'; readonly paused: boolean } | { readonly kind: 'unreadable' };
export async function readPauseFacts(io: IoContext): Promise<PauseFacts> {
  let paused = false;
  try {
    const r = await readRsiFixed(io, 'state.json');
    if (r.kind === 'ok') {
      const doc = parseRsiStateDoc(r.bytes);
      if (doc.kind !== 'ok') return { kind: 'unreadable' };
      const ap = doc.state.auto_pause;
      paused = ap !== undefined && (ap.reasons.length > 0 || ap.diverged || ap.owner_changed);
    }
    const d = await rsiDirOf(io);
    if (d !== null) {
      paused =
        paused ||
        (await present(path.join(d, CANARY_FILES.pause))) ||
        (await present(path.join(d, CANARY_FILES.pauseBreaker)));
    }
  } catch {
    return { kind: 'unreadable' };
  }
  return { kind: 'ok', paused };
}

/** 步骤的环境事实:相位、自动环是否生效、是否暂停(读不出 = 按暂停);`marks` 服务 `runPersonalStep`(W0-40 第 6 条:真实来源,取代 C2 的常量) */
export function makeEnvReader(c: RsiRef, phase: number): EnvReader {
  return {
    async read(): Promise<StepEnv> {
      const effective = isAutoLoopEffective(true, resolveAutoConfig(c.sctx.config), phase);
      const p = await readPauseFacts(c.sctx.io);
      const paused = p.kind === 'ok' ? p.paused : true;
      // W0-40 第 6 条:marks 的真实来源。`resetGen` ← entry-gen.json(读不出 = 抛,fail-closed,不当作 0);`policyFp` ← 当前策略指纹(`[rsi]` 不可用 = '')
      const cfg = c.sctx.config;
      const policyFp = cfg.status === 'on' ? policyFingerprint(await buildRsiPolicy(cfg)) : '';
      const resetGen = await readEntryGen(c.sctx.io);
      return {
        phase,
        autoLoopEffective: effective,
        autoPaused: paused,
        marks: { enabled: effective, paused, policyFp, resetGen },
      };
    },
  };
}

// ---------------------------------------------------------------------------
// 污染事实端口(只读;purge journal 只经 `readPurgeJournal`——D3 扩 schema 后不会读崩)
// ---------------------------------------------------------------------------
export function makeTaintFacts(io: IoContext): TaintFactsPort {
  return {
    async journal(): Promise<PurgeJournalFacts> {
      const j = await readPurgeJournal(io);
      if (j.state === 'present') return { kind: 'ok', runs: j.journal.taint_targets.runs };
      return { kind: j.state };
    },
    async runState(runId: string): Promise<RunTaintState> {
      try {
        if (!isStagingId(runId, 'run')) return 'unreadable';
        if ((await probeStagingDir(io, 'run', runId)) === 'missing') return 'missing';
        return (await readMark(io, 'run', runId)).present ? 'tainted' : 'clean';
      } catch {
        return 'unreadable';
      }
    },
    async stagingBound(): Promise<StagingBound> {
      try {
        await listStaging(io, 'promote');
        await listStaging(io, 'run');
        return 'ok';
      } catch (e) {
        if (e instanceof RsiFailClosedError && e.reason === 'staging_too_large') return 'too_large';
        return 'untrusted';
      }
    },
  };
}

// ---------------------------------------------------------------------------
// SafetyPort(S2R / T_rsi / 扫尾;只需 rsi 锁;持两锁与忙 / 故障回合共用)
// ---------------------------------------------------------------------------
export function makeSafetyPort(
  c: RsiRef,
  deps: Pick<StepsAssemblyDeps, 'phase' | 'toolkit'>,
  round: BothRound | RsiOnlyRound,
): SafetyPort {
  const io = c.sctx.io;
  const bd = (): BreakerDeps => deps.toolkit.breakerDeps(c, deps.phase);
  const ladder = (): MuteLadderPorts => deps.toolkit.ladderPorts(c);
  const revs = () => homeRevocationReader(personalHome(io, homeOf(io)));

  const enforceMute = round.writeAdapter('safety_mute', (): Promise<EnforceResult> =>
    deps.toolkit.enforce(c, deps.phase),
  );
  const reconcile = round.writeAdapter('safety_mute', async (): Promise<StepOutcome> => {
    const rv = await revs().read();
    if (rv.kind !== 'ok') return haltOutcome('revocations_invalid');
    if (rv.lines.length === 0) return { kind: 'done' };
    await reconcileCaches(
      { io, rsiDir: await needRsiDir(io), locks: { rsi: c.lock } },
      rv.lines,
      c.now(),
    );
    return { kind: 'done' };
  });
  const trip = round.writeAdapter('trip', (reasons: readonly RsiOnlyTripReason[]) =>
    tripAndMuteGuarded(bd(), ladder(), reasons),
  );
  const stop = round.writeAdapter('safety_mute', () => muteDown(ladder()));

  return {
    enforceMute: () => enforceMute(),
    reconcileCaches: () => reconcile(),
    async verifyMuted(): Promise<MutedVerdict> {
      try {
        const p = await readPauseFacts(io);
        if (p.kind !== 'ok') return { ok: false, why: 'unreadable' };
        const dir = await rsiDirOf(io);
        if (dir === null) return { ok: true };
        const cd = await readCanaryDoc(dir);
        if (cd.kind === 'unreadable') return { ok: false, why: 'unreadable' };
        if (cd.kind !== 'ok') return { ok: true };
        if (p.paused && cd.value.agents_inject.length > 0) {
          return { ok: false, why: 'inject_present_while_paused' };
        }
        const rv = await revs().read();
        if (rv.kind !== 'ok') return { ok: false, why: 'unreadable' };
        const listed = rv.lines.some(
          (l) =>
            l.candidate_id === cd.value.candidate_id &&
            l.content_sha256 === cd.value.content_sha256,
        );
        return listed ? { ok: false, why: 'credential_entry_present' } : { ok: true };
      } catch (e) {
        if (isLockish(e)) throw e;
        return { ok: false, why: 'unreadable' };
      }
    },
    async evaluateRsiTriggers(): Promise<readonly RsiOnlyTripReason[]> {
      const out: RsiOnlyTripReason[] = [];
      const r = await readRsiFixed(io, 'state.json');
      if (r.kind !== 'ok') return out;
      const doc = parseRsiStateDoc(r.bytes);
      if (doc.kind !== 'ok') return out;
      // kit_major_changed:确认记录的 kit 主版本与当前不同(确认记录缺失 = 没有「已确认」可比)
      const major = Number.parseInt(KIT_VERSION.split('.')[0] ?? '', 10);
      const conf = doc.state.confirm;
      if (conf !== null && Number.isInteger(major) && conf.kit_major !== major) {
        out.push('kit_major_changed');
      }
      const facts = await observationFacts(io, doc.state, c.now());
      if (facts !== null && noObservation(facts)) out.push('no_observation');
      return out;
    },
    tripAndMute: (reasons) => trip(reasons),
    stopExistingInjection: () => stop(),
  };
}

/** `no_observation` 的事实:最近一个有信号的 UTC 日(counts.json 的 `signals_by_day`);counts 读不出 = `null`(不评估,不臆测) */
async function observationFacts(
  io: IoContext,
  state: { last_tick: unknown },
  now: Date,
): Promise<Pick<TriggerFacts, 'today' | 'lastObservedDay' | 'l0HasRuns'> | null> {
  try {
    const r = await readRsiFixed(io, 'counts.json');
    if (r.kind !== 'ok') return null;
    const p = RsiCountsSchema.safeParse(JSON.parse(r.bytes.toString('utf8')));
    if (!p.success) return null;
    let last: string | null = null;
    for (const k of Object.values(p.data.per_key)) {
      for (const day of Object.keys(k.signals_by_day)) if (last === null || day > last) last = day;
    }
    return {
      today: utcDay(now.toISOString()),
      lastObservedDay: last,
      l0HasRuns: state.last_tick !== null,
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 持两锁的端口束
// ---------------------------------------------------------------------------
export interface Kit {
  readonly rd: RollbackDeps;
  /** 个人锁的委托壳(存储核要真实 `LockCap`;S3 的封存区域追踪器与审计汇点用同一个) */
  readonly personalCap: LockCap;
  /** 本回合的三层效果记录器(封存拒绝等记在这里) */
  readonly layers: ReturnType<typeof newLayerRecorder>;
  readonly auth: ReturnType<typeof personalRepoStore>;
  /** 纯读读口(W0-40 第 17 条):闸 / 增影响读口的事实源,零写;不含 `commit` */
  readonly pure: PureRecordsReader;
  readonly repoDeps: PersonalRepoDeps;
  readonly locks: PersonalLocks;
  readonly store: RsiStore;
  readonly working: WorkingStore;
  readonly h: ReturnType<typeof personalHome>;
  readonly rsiDir: string;
  readonly revoke: (
    line: Parameters<ReturnType<typeof homeRevocationWriter>['write']>[0],
  ) => ReturnType<typeof writeRevocationDetailed>;
}

const memo = <T>(f: () => Promise<T>): (() => Promise<T>) => {
  let p: Promise<T> | undefined;
  return () => (p ??= f());
};

/** 封存区域的入口适配(S1 / S2 的 `rd.seal` 与 S3 的追踪区域共用;封存拒绝记进 `layers.sealed`) */
export function makeEntrySeal(
  open: () => Promise<SealRegion>,
  layers: Pick<ReturnType<typeof newLayerRecorder>, 'sealed'>,
): EntrySeal {
  return {
    open: async () => {
      const region = await open();
      return {
        stampFirst: (now) => {
          try {
            return region.stampFirst(now);
          } catch (e) {
            if (isSealedInterval(e)) layers.sealed({ cause: 'sealed_interval' });
            throw e;
          }
        },
        markSourceCommitted: () => region.markSourceCommitted(),
        close: () => region.close(),
      };
    },
  };
}

/** 一个回合的装配产物:S1 / S2 / 压缩端口 + S3 复用的同一份 kit / 回合事实 / 判官评估器 */
/**
 * 重扫端口(G6 的证据来源;W0-40 第 12 条):**只有完整扫描才算 `done` 并记证据**。
 * `scanComplete=false`(项目索引缺失 / 损坏,算不出 X)= 没扫 → `incomplete`,不记 `rescanDone`(G6 读 `roundFacts`,不自行断言);扫描抛错 = 本轮没做,不记。
 */
export function makeExcludeRescan(d: {
  readonly scan: () => Promise<{ readonly scanComplete: boolean }>;
  readonly recordDone: () => void;
}): ExcludeRescan {
  return {
    rescan: async (): Promise<StepOutcome> => {
      const r = await d.scan();
      if (r.scanComplete !== true) return { kind: 'incomplete', why: 'project_index_unavailable' };
      d.recordDone();
      return { kind: 'done' };
    },
  };
}

export interface RoundAssembly {
  readonly ports: BothPorts;
  /** 惰性、回合内唯一的 kit(S3 与 S1 / S2 共用同一个存储核实例) */
  readonly kit: () => Promise<Kit>;
  /** S2P 记录的重扫 / 污染扫描 / 恢复证据(per-round;读口只读) */
  readonly roundFacts: RoundFacts;
  /** G8 读端的判官增影响槽(现读现算;与 S2P 的减影响槽同一个评估器) */
  readonly judgeGrowth: JudgeGrowthSlot;
  /** 本回合的端口预算(S2 与 S3 共用同一份;S3 的熔断调度与 S2 的 `tripAndMute` 同计费) */
  readonly budget: RoundBudget;
}

export function makeBothPorts(
  ctx: PersonalCtx,
  round: BothRound,
  budget: RoundBudget,
  deps: StepsAssemblyDeps,
): BothPorts {
  return makeRoundAssembly(ctx, round, budget, deps).ports;
}

export function makeRoundAssembly(
  ctx: PersonalCtx,
  round: BothRound,
  budget: RoundBudget,
  deps: StepsAssemblyDeps,
): RoundAssembly {
  const roundFacts = newRoundFacts();
  const c: RsiRef = { sctx: ctx.sctx, lock: ctx.lock, now: ctx.now };
  const io = ctx.sctx.io;
  const phase = deps.phase;

  const kit = memo(async (): Promise<Kit> => {
    const raw = deps.rawPersonal();
    if (raw === null) throw new RsiLockError('internal');
    const held = wrapPersonalLock(raw);
    const rsiDir = await needRsiDir(io);
    const h = personalHome(io, homeOf(io));
    const ownerFps = await ownerRepoFingerprints(ctx.sctx.config.repo);
    const repoDeps: PersonalRepoDeps = {
      h,
      ownerRepoFp: ownerFps.current,
      ownerRepoFpLegacy: ownerFps.legacy,
      now: ctx.now,
    };
    const locks: PersonalLocks = { personal: held, rsi: ctx.lock };
    // 存储核要真实 LockCap:个人锁用委托壳(assertHeld 转型成 PersonalLockLost;其余成员委托原始句柄)
    const personalCap: LockCap = {
      assertHeld: () => held.assertHeld(),
      release: () => raw.release(),
      ...(raw.path !== undefined ? { path: raw.path } : {}),
      ...(raw.kind !== undefined ? { kind: raw.kind } : {}),
      ...(raw.attachReleaseGate !== undefined
        ? { attachReleaseGate: raw.attachReleaseGate.bind(raw) }
        : {}),
      ...(raw.canAttachReleaseGate !== undefined
        ? { canAttachReleaseGate: raw.canAttachReleaseGate.bind(raw) }
        : {}),
    };
    // 权威记录读口先于存储核建好:`reconcile` 要读它(水位线之下 replay 的权威事件取回;缺省 = `sealed_unknown_event`,所以必须注入)。
    // 用纯读读口(W0-46:replay 对账零写入;bootstrap_pending / 非 ok 经 `createReconcileSource` 一律抛 `store_io`,不以空集通过)
    // `resolve` 的读口包单次装配快照(一个回合一个 kit:多条待 replay 行共用一次读,失败连同失败固定;不跨回合缓存);压缩器的源另走 `k.auth`(每次调用重读)
    const pure = personalRepoPureReader(repoDeps, locks);
    const auth = personalRepoStore(repoDeps, locks);
    const store = assembleRsiStore({
      fs: safeStoreFs(io, rsiDir),
      rsi: fullRsiHandle(ctx.lock), // 与 taint 续做同口径:不是完整句柄 = fail-closed(不靠转型蒙混)
      personal: personalCap,
      clock: ctx.now,
      reconcile: createReconcileSource({ records: snapshotRecordsPort(pure) }),
    });
    const layers = newLayerRecorder();
    const keyedEffects = legacyKeyedEffects({
      sink: store.sink,
      userVeto: store.userVeto,
      store: auth,
      recorder: layers,
      // D3d(W0-40第 10 条):near 来源的唯一构造点(S1 的终态效果恢复在这里重放延后的否决批次)
      near: makeNearSourceFor({
        io,
        home: homeOf(io),
        gitDir: path.join(h.repoDir, '.git'),
        gitPath: deps.git?.path ?? (async () => null),
        gitSpawn:
          deps.git?.spawn ??
          (() => {
            throw new RsiLockError('internal');
          }),
      }),
    });
    const revocations = homeRevocationReader(h);
    const working = makeWorkingStore(io, ctx.lock, rsiDir);
    const cache: CacheCleanup = {
      async clean(x) {
        const rv = await revocations.read();
        if (rv.kind !== 'ok') throw new Error('cache_cleanup: revocations_unreadable');
        const line = rv.lines.find(
          (l) => l.candidate_id === x.candidate_id && l.content_sha256 === x.content_sha256,
        );
        if (line === undefined) throw new Error('cache_cleanup: revocation_missing');
        await reconcileCaches({ io, rsiDir, locks: { rsi: ctx.lock } }, [line], ctx.now());
        return 'cleaned';
      },
    };
    const seal: EntrySeal = makeEntrySeal(() => store.seal.open(personalCap), layers);
    const rd: RollbackDeps = {
      store: auth,
      working,
      revocations,
      audit: keyedAuditSink(keyedEffects),
      effects: { apply: async () => undefined },
      env: makeEnvReader(c, phase),
      now: ctx.now,
      locks: { personal: held },
      txns: homeTxnStore(h),
      revoker: homeRevocationWriter(h, () => held.assertHeld()),
      cache,
      repo: personalRepoRemoval(repoDeps, locks),
      payload: v1PayloadSync(phase),
      keyedEffects,
      recordedSha: recordedShaReader(repoDeps, locks),
      seal,
    };
    return {
      rd,
      personalCap,
      layers,
      auth,
      pure,
      repoDeps,
      locks,
      store,
      working,
      h,
      rsiDir,
      revoke: (line) => writeRevocationDetailed(h, () => held.assertHeld(), line),
    };
  });

  const rollback = async (k: Kit, req: RollbackRequest): Promise<RollbackOutcome> => {
    budget.charge('startRollback');
    return startRollback(k.rd, req);
  };
  const safety = makeSafetyPort(c, deps, round);

  // ---------- S1 ----------
  const recoverRepo = round.writeAdapter(
    'candidate_record',
    createRepoRecovery({
      async open(): Promise<OpenOutcome> {
        const k = await kit();
        // S1 只用 `complete_only`:不建仓、不续 planned / initialized;committed / recorded 先读真实 ref 与树再收尾(见 commit.ts `OpenOpts`)
        return outcomeOfOpen(
          await openPersonalRepo(k.repoDeps, k.locks, { mode: 'complete_only' }),
        );
      },
    }),
  );
  const setFlags = round.writeAdapter(
    'state_pause_flag',
    async (f: FlagUpdate): Promise<StepOutcome> => {
      const { state } = deps.toolkit.breakerDeps(c, phase);
      return updateFlags(
        {
          read: () => state.read(),
          write: (next) => state.write(next),
          present: async () => (await readRsiFixed(io, 'state.json')).kind === 'ok',
          mute: () => muteDown(deps.toolkit.ladderPorts(c)),
        },
        f,
      );
    },
  );
  const resume = round.writeAdapter('rollback_transition', async (): Promise<StepOutcome> => {
    const k = await kit();
    const outs = await resumeAll(k.rd);
    for (const o of outs) {
      const s = outcomeOfRollback(o);
      if (s.kind !== 'done') return s;
    }
    return { kind: 'done' };
  });
  const effects = round.writeAdapter('effects', async (): Promise<StepOutcome> => {
    const k = await kit();
    const r = await recoverTerminalEffects({ store: k.auth, effects: k.rd.keyedEffects });
    // 私有仓库还没建(首次,生产常态)= 没有终态可补;读不出 / 被延期 = 未完成
    if (r.skipped === 'absent') return { kind: 'done' };
    if (r.skipped !== null) return { kind: 'incomplete', why: `effects_skipped:${r.skipped}` };
    if (r.failed.length > 0) return { kind: 'incomplete', why: 'effects_failed' };
    if (r.deferred.length > 0) return { kind: 'incomplete', why: 'effects_deferred' };
    return { kind: 'done' };
  });
  /**
   * 审计派生扫描(CAP-AS;W0-47 占位):S1 第 6 步。权威记录用纯读读口**新鲜读一次**(不走被固定的快照口:S1 前面的步骤可能刚改过记录),
   * 把这一次读结果包成一次性读口给 `createReconcileSource`(派生行的唯一来源)。`audit_append` 写适配器单飞:内部只调叶子 appender,不嵌套别的适配器。
   * 读阶段的 `StoreError`(权威记录 / 审计文件读不出、坏行)= 零写入 → `incomplete`(经 `noted` 记「恢复未完成」→ G5 屏障挡增影响);仓库未建 = 没有转移可扫 → `done`。
   */
  const auditSweep = round.writeAdapter('audit_append', async (): Promise<StepOutcome> => {
    const k = await kit();
    const read = await k.pure.readAll();
    if (read.kind === 'absent') return { kind: 'done' };
    if (read.kind !== 'ok') return { kind: 'incomplete', why: `audit_sweep_skipped:${read.kind}` };
    try {
      const r = await sweepDerivedAudits({
        held: k.store.held,
        appender: k.store.appender,
        source: createReconcileSource({ records: { readAll: async () => read } }),
      });
      return r.failed.length > 0
        ? { kind: 'incomplete', why: 'audit_sweep_failed' }
        : { kind: 'done' };
    } catch (e) {
      if (e instanceof StoreError) return { kind: 'incomplete', why: `audit_sweep_read:${e.code}` };
      throw e;
    }
  });
  /** canary 级凭据对账:凭据命中 canary 记录且无 journal → 启动 reconcile 回滚;终止事件不可由原因重建的(harm / judge / 到期类)→ 人工 */
  const reconcileCanary = round.writeAdapter(
    'rollback_transition',
    async (): Promise<StepOutcome> => {
      const k = await kit();
      const rv = await k.rd.revocations.read();
      if (rv.kind !== 'ok') return haltOutcome('revocations_invalid');
      const all = await k.auth.readAll();
      if (all.kind === 'absent') return { kind: 'skipped', why: 'repo_absent' };
      if (all.kind === 'deferred') return { kind: 'skipped', why: 'repo_deferred' };
      if (all.kind === 'invalid') return repoInvalidOutcome(all.why);
      let unmappable = false;
      for (const line of rv.lines) {
        const rec = all.value.find(
          (r) => r.id === line.candidate_id && r.content_sha256 === line.content_sha256,
        );
        if (rec === undefined || rec.lifecycle !== 'canary') continue;
        if (line.reason !== 'vetoed' && line.reason !== 'tainted' && line.reason !== 'cleared') {
          unmappable = true;
          continue;
        }
        const o = outcomeOfRollback(
          await rollback(k, {
            candidate_id: rec.id,
            content_sha256: rec.content_sha256,
            kind: 'reconcile',
            reason: line.reason,
            by: line.by,
            target_terminal: 'rolled_back',
          }),
        );
        if (o.kind !== 'done') return o;
      }
      return unmappable ? { kind: 'incomplete', why: 'credential_unmappable' } : { kind: 'done' };
    },
  );

  /** S1 恢复步的结果记进回合事实(G5 屏障读它):未完成 / 失败 / 抛错都记「恢复未完成」;`done` / `skipped` 不记 */
  const noted = <A extends unknown[], R>(
    f: (...a: A) => Promise<R>,
    incomplete: (r: R) => boolean,
  ): ((...a: A) => Promise<R>) => {
    return async (...a: A): Promise<R> => {
      let o: R;
      try {
        o = await f(...a);
      } catch (e) {
        roundFacts.recordRecoveryIncomplete(round.id);
        throw e;
      }
      if (incomplete(o)) roundFacts.recordRecoveryIncomplete(round.id);
      return o;
    };
  };
  const outcomeIncomplete = (o: StepOutcome): boolean =>
    o.kind === 'incomplete' || o.kind === 'failed';
  const recovery: RecoveryPort = {
    recoverRepo: noted(
      () => recoverRepo(),
      (r) =>
        r.kind === 'invalid' ||
        r.kind === 'deferred' ||
        r.kind === 'incomplete' ||
        (r.kind === 'judged' && r.judgement !== 'at_record'),
    ),
    setFlagAndMute: noted((f) => setFlags(f), outcomeIncomplete),
    resumeRollbacks: noted(() => resume(), outcomeIncomplete),
    recoverTerminalEffects: noted(() => effects(), outcomeIncomplete),
    reconcileRevocations: noted(() => reconcileCanary(), outcomeIncomplete),
  };

  // ---------- S2P ----------
  const applyTaint = round.writeAdapter(
    'revocation',
    async (tainted: readonly TaintCandidate[]): Promise<StepOutcome> => {
      const k = await kit();
      let conflict = false;
      const failed: string[] = [];
      for (const t of tainted) {
        try {
          if (t.lifecycle === 'canary') {
            // canary 不另写凭据:`startRollback` 自己按 journal → 凭据 → 记录的顺序写(无「凭据已落、journal 未建」窗口)
            const o = outcomeOfRollback(
              await rollback(k, {
                candidate_id: t.id,
                content_sha256: t.content_sha256,
                kind: 'rollback',
                reason: 'tainted',
                by: 'worker',
                target_terminal: 'rolled_back',
                event: { kind: 'taint', evidence: `taint:${t.id}` },
              }),
            );
            if (o.kind !== 'done') failed.push(t.id);
          } else if (t.lifecycle === 'proposed' || t.lifecycle === 'shadow') {
            // 凭据先于转移;已有凭据必须回读:同来源(worker / tainted)才是幂等,其余 = 冲突(不覆盖、不追加)
            const w = await k.revoke({
              at: isoZ(ctx.now()),
              candidate_id: t.id,
              content_sha256: t.content_sha256,
              identity12: null,
              reason: 'tainted',
              by: 'worker',
            });
            if (
              w.kind === 'already' &&
              !(w.existing.by === 'worker' && w.existing.reason === 'tainted')
            ) {
              conflict = true;
            }
          }
        } catch (e) {
          if (isLockish(e)) throw e;
          failed.push(t.id);
        }
      }
      // 凭据 / 回滚写失败 = 写结果不可判定:抛出(写适配器据此使本轮 unsettled;下轮幂等重试)
      if (failed.length > 0) throw new TaintApplyFailed(failed);
      return conflict ? { kind: 'incomplete', why: 'taint_credential_conflict' } : { kind: 'done' };
    },
  );

  const classifierOf = memo(() => classifierFor(io, ctx.sctx.config));

  const runAnalysisStep = round.writeAdapter(
    'rollback_transition',
    async (): Promise<StepOutcome> => {
      const k = await kit();
      const all = await k.auth.readAll();
      if (all.kind !== 'ok') return { kind: 'skipped', why: `repo_${all.kind}` };
      const canary = all.value.filter((r) => r.lifecycle === 'canary');
      if (canary.length === 0) return { kind: 'done' };
      const wcs = new Map((await k.working.list()).map((w) => [w.id, w]));
      const source = makeAnalysisSource({
        io,
        rsiDir: k.rsiDir,
        ...makeAnalysisReadPorts({
          home: homeOf(io),
          rsiDir: k.rsiDir,
          classify: async (key) => (await classifierOf())(key),
          readState: async () => {
            const r = await readRsiFixed(io, 'state.json');
            return r.kind === 'ok' ? r.bytes : null;
          },
        }),
      });
      let out: StepOutcome = { kind: 'done' };
      const journaled: Array<{ id: string; o: AnalysisOutcome }> = [];
      for (const rec of canary) {
        const sig = rec.cluster_signature ?? wcs.get(rec.id)?.cluster_signature;
        const start = canaryStartOf(rec);
        if (sig === undefined || start === null) {
          out = { kind: 'incomplete', why: 'analysis_input_missing' };
          continue;
        }
        const o: AnalysisOutcome = await runAnalysis(source, {
          candidateId: rec.id,
          signature: sig,
          windowStartIso: start,
        });
        if (o.kind === 'unavailable' || o.kind === 'paused') continue; // 不判、不转移
        journaled.push({ id: rec.id, o });
        if (o.kind === 'harm') {
          budget.charge('startRollback');
          const r = await onAnalysisOutcome(k.rd, o, rec);
          if (r.kind === 'rolled') {
            const s = outcomeOfRollback(r.outcome);
            if (s.kind !== 'done') out = s;
          }
        } else if (o.analysis.max_arm_sessions >= RSI_MAX_SESSIONS_PER_ARM) {
          const s = outcomeOfRollback(await limitRollback(k, rec, o.analysis.max_arm_sessions));
          if (s.kind !== 'done') out = s;
        }
      }
      // 评估日志是旁路(R21-25.3):所有回滚 / 到限转移都做完之后才记,慢 / 抛错的 sink 不推迟任何回滚,也不改 `out`
      // MUTATION-ANCHOR journal_flush_before_rollback: 把本行挪到上面的 for 循环之前
      await flushJournal(deps.journalSink, journaled);
      return out;
    },
  );

  const limitRollback = async (
    k: Kit,
    rec: PersonalLifecycleRecord,
    maxArm: number,
  ): Promise<RollbackOutcome> =>
    rollback(k, {
      candidate_id: rec.id,
      content_sha256: rec.content_sha256,
      kind: 'rollback',
      reason: 'limit_reached',
      by: 'worker',
      target_terminal: 'expired',
      event: { kind: 'canary_limit', evidence: `limit:${rec.id}`, max_arm_sessions: maxArm },
    });

  const expire = round.writeAdapter('rollback_transition', async (): Promise<StepOutcome> => {
    const k = await kit();
    const all = await k.auth.readAll();
    if (all.kind !== 'ok') return { kind: 'skipped', why: `repo_${all.kind}` };
    const today = utcDay(ctx.now().toISOString());
    let out: StepOutcome = { kind: 'done' };
    for (const rec of all.value) {
      if (rec.lifecycle === 'canary' && canaryDays(rec, today) >= 90) {
        const s = outcomeOfRollback(await limitRollback(k, rec, 0));
        if (s.kind !== 'done') out = s;
      }
    }
    const working = new Map((await k.working.list()).map((w) => [w.id, w]));
    const ro: RunnerOut = { halted: null, breaker: null, effectsFailed: [], transitions: [] };
    const run = makeStepRunner(k.rd, working, ro);
    const r = await expireShadowQueues(run, all.value, working, ctx.now().toISOString());
    if (r === 'halt') return haltOutcome(ro.halted ?? 'candidate_invalid');
    return out;
  });

  const reconcileReduce = round.writeAdapter(
    'rollback_transition',
    async (): Promise<StepOutcome> => {
      const k = await kit();
      const rv = await k.rd.revocations.read();
      if (rv.kind !== 'ok') return haltOutcome('revocations_invalid');
      const all = await k.auth.readAll();
      if (all.kind !== 'ok')
        return all.kind === 'invalid'
          ? repoInvalidOutcome(all.why)
          : { kind: 'skipped', why: `repo_${all.kind}` };
      const working = new Map((await k.working.list()).map((w) => [w.id, w]));
      const ro: RunnerOut = { halted: null, breaker: null, effectsFailed: [], transitions: [] };
      const rec: ReconcileOut = {
        unmappedRevocations: [],
        reconcileIncomplete: false,
        reconciled: [],
      };
      const run = makeStepRunner(k.rd, working, ro);
      if ((await reconcileRevocationLines(run, all.value, rv.lines, rec)) === 'halt') {
        return haltOutcome(ro.halted ?? 'candidate_invalid');
      }
      return rec.reconcileIncomplete
        ? { kind: 'incomplete', why: 'unmapped_revocation' }
        : { kind: 'done' };
    },
  );

  const trip = round.writeAdapter('trip', (reasons: readonly TripReason[]) =>
    tripAndMuteGuarded(deps.toolkit.breakerDeps(c, phase), deps.toolkit.ladderPorts(c), reasons),
  );
  const release = round.writeAdapter('state_pause_flag', async (): Promise<StepOutcome> => {
    const d = deps.toolkit.breakerDeps(c, phase);
    const cur = await d.state.read();
    const facts = await observationFacts(io, await stateOf(io), ctx.now());
    // 只重查有事实源的条件(`no_observation`);其余自动解除码的条件无从判定 → 视为仍成立(fail-closed:不清)
    const r = autoRelease(cur, (code) =>
      code === 'no_observation' && facts !== null ? noObservation(facts) : true,
    );
    await applyAutoRelease(d, r);
    return { kind: 'done' };
  });

  const reduce: ReducePort = {
    applyTaint: (t) => applyTaint(t),
    runAnalysis: () => runAnalysisStep(),
    expireCandidates: () => expire(),
    reconcileRevocations: () => reconcileReduce(),
    async evaluateTriggers(): Promise<readonly TripReason[]> {
      const k = await kit();
      const rv = await k.rd.revocations.read();
      const all = await k.auth.readAll();
      if (rv.kind !== 'ok' || all.kind !== 'ok') return []; // 读不出 = 不评估(只少一道熔断,不放行增影响)
      const today = utcDay(ctx.now().toISOString());
      const obs = await observationFacts(io, await stateOf(io), ctx.now());
      const f: TriggerFacts = {
        today,
        autoRollbackDays: all.value
          .filter((r) => r.terminal_reason === 'auto_rollback')
          .map((r) =>
            utcDay(r.transitions[r.transitions.length - 1]?.at ?? ctx.now().toISOString()),
          ),
        proxyEventDays: [],
        vetoDays: rv.lines.filter((l) => l.by === 'veto').map((l) => utcDay(l.at)),
        lastObservedDay: obs?.lastObservedDay ?? today,
        l0HasRuns: obs?.l0HasRuns ?? false,
        budgetUsedPct: 0,
        budgetCausedByThisLoop: false,
        costOverLegacy: false,
      };
      return evaluateTriggers(f);
    },
    tripAndMute: (reasons) => trip(reasons),
    applyAutoRelease: () => release(),
    async startRollback(req): Promise<StepOutcome> {
      const k = await kit();
      const all = await k.auth.readAll();
      if (all.kind !== 'ok') return { kind: 'failed', why: `repo_${all.kind}` };
      const rec = all.value.find((r) => r.id === req.id);
      if (rec === undefined) return { kind: 'failed', why: 'candidate_missing' };
      if (req.kind === 'limit_reached') return outcomeOfRollback(await limitRollback(k, rec, 0));
      return outcomeOfRollback(
        await rollback(k, {
          candidate_id: rec.id,
          content_sha256: rec.content_sha256,
          kind: req.kind,
          reason: req.reason,
          by: 'worker',
          target_terminal: 'rolled_back',
        }),
      );
    },
  };

  // ---------- 候选列表 / 重扫 / 压缩 ----------
  const candidates: CandidateSource = {
    async list(): Promise<CandidateListing> {
      const k = await kit();
      const all = await k.auth.readAll();
      if (all.kind === 'absent') return { kind: 'absent' };
      if (all.kind !== 'ok') return { kind: 'unavailable', why: `repo_${all.kind}` };
      const live = all.value.filter(
        (r) => r.lifecycle === 'proposed' || r.lifecycle === 'shadow' || r.lifecycle === 'canary',
      );
      return {
        kind: 'ok',
        cands: live.map((r) => ({
          id: r.id,
          content_sha256: r.content_sha256,
          lifecycle: r.lifecycle,
          source: r.source_proposal ?? null,
        })),
        canaryIds: live.filter((r) => r.lifecycle === 'canary').map((r) => r.id),
      };
    },
  };
  const rescanWrite = round.writeAdapter('effects', async (): Promise<{ scanComplete: boolean }> =>
    taintNewlyExcludedReportWith(ctx.sctx, fullRsiHandle(ctx.lock), { source: 'exclude' }),
  );
  const rescan = makeExcludeRescan({
    scan: rescanWrite,
    recordDone: () => roundFacts.recordRescanDone(round.id),
  });
  const compactor: Compactor = {
    compact: round.writeAdapter('compaction', async () => {
      const k = await kit();
      // 压缩要从权威记录(私有仓库)证明被删区间:没有来源 = `compact_unwired` 抛错(fail-closed),所以必须给真来源
      const r = await compactorOf(k.store, {
        clock: ctx.now,
        source: createReconcileSource({ records: k.auth }),
      }).compact();
      if (r.kind === 'compact_blocked') {
        const cause = r.cause as string;
        return {
          kind: 'compact_blocked' as const,
          cause: (cause === 'audit_full' || cause === 'effects_full' || cause === 'region_open'
            ? cause
            : 'store_io') as 'audit_full' | 'effects_full' | 'region_open' | 'store_io',
        };
      }
      return { kind: r.kind === 'noop' ? ('noop' as const) : ('compacted' as const) };
    }),
  };

  // ---------- W9b:判官裁决(S2P 4b)----------
  // 读侧**现算**:每次评估都重新读 `counts.json` 与归属分类(不缓存、不复用 `classifierOf` 的 memo);读不出 = 抛错 → 端口映射为 `unreadable`
  const judgeAttribution = async (): Promise<JudgeAttribution> => {
    const r = await readRsiFixed(io, 'counts.json');
    if (r.kind !== 'ok') throw new RsiFailClosedError('state_dir_unsafe');
    const staged = RsiCountsSchema.parse(JSON.parse(r.bytes.toString('utf8'))).staged;
    const classifyAsync = await classifierFor(io, ctx.sctx.config);
    const klass = new Map<string, 'P' | 'X' | 'U'>();
    for (const s of staged) {
      for (const key of s.evidence_keys) {
        if (!klass.has(key)) klass.set(key, await classifyAsync(key));
      }
    }
    // 未收录的键(不应出现)按 `U`:不归 P 的 run 不算「采集中」,判定给 `run_excluded`(只会少收紧)
    return { staged, classify: (key) => klass.get(key) ?? 'U' };
  };
  const judgeEvaluate = makeJudgeEvaluate(
    makeProposalJudgeSource({ stateDir: io.stateDir, attribution: judgeAttribution }),
    {
      ruleSha256,
      judgeEvidence: (p) => judgeEvidence(p, deps.judgeVendorOverrides ?? {}),
    },
  );
  const judgeReduce = round.writeAdapter(
    'rollback_transition',
    async (a: { readonly ids?: readonly string[] }): Promise<JudgeReduceReport> => {
      const k = await kit();
      return makeJudgeReduceSlot({
        evaluate: judgeEvaluate,
        apply: k.rd,
        rollback: (req) => rollback(k, req),
        observe: async (row) => void (await k.store.appender.appendObservation(row)),
      }).run(a);
    },
  );

  const taintScanner = createTaintScanner(makeTaintFacts(io));
  /** 污染扫描证据由装配记录:`unavailable` 或有被判污染 / 来源不明者 → `pending`;其余 `ok`;抛错 = 不记(G6 视为 `unavailable`) */
  const scanner: BothPorts['s2']['scanner'] = {
    scan: async (r, cands) => {
      const res = await taintScanner.scan(r, cands);
      roundFacts.recordScan(
        round.id,
        res.kind === 'unavailable'
          ? 'unavailable'
          : res.tainted.length > 0 || res.unknown.length > 0
            ? 'pending'
            : 'ok',
      );
      return res;
    },
  };

  const s2: BothPorts['s2'] = {
    reduce,
    safety,
    scanner,
    candidates,
    rescan,
    judge: deps.judge ?? { run: (a) => judgeReduce(a) },
  };
  return {
    ports: {
      recovery,
      auditSweep: { sweepAudits: noted(() => auditSweep(), outcomeIncomplete) },
      s2,
      compactor,
    },
    kit,
    roundFacts,
    judgeGrowth: makeJudgeGrowthSlot({ evaluate: judgeEvaluate }),
    budget,
  };
}

function canaryStartOf(rec: PersonalLifecycleRecord): string | null {
  for (let i = rec.transitions.length - 1; i >= 0; i--) {
    const t = rec.transitions[i];
    if (t !== undefined && t.dim === 'lifecycle' && t.to === 'canary') return t.at;
  }
  return null;
}

async function stateOf(io: IoContext): Promise<{ last_tick: unknown }> {
  const r = await readRsiFixed(io, 'state.json');
  if (r.kind !== 'ok') return { last_tick: null };
  const doc = parseRsiStateDoc(r.bytes);
  return doc.kind === 'ok' ? { last_tick: doc.state.last_tick } : { last_tick: null };
}
