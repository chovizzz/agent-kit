/**
 * §21 V1 装配块 D3d——S3(增影响阶段)的**生产装配**:`StepDeps` 的生产构造 + 13 个增影响读口的事实源 + bootstrap / 创建的授权接线。
 * 照 `assemble-personal.ts`:本文件是装配层;`stage/growth.ts`(授权)、`growth/*`(claim / 读口 / bootstrap / CreationExtra)、`candidate-step.ts`(`runPersonalStep`)与各读适配器(`personal/facts/*`)经端口注入。
 * 只被 `assemble-worker.ts` import(`cli.ts` / `src/cli.ts` 经动态 `import()` 加载 worker-entry 才进闭包;`test/rsi/stage/c1-inert.test.ts` 钉住入口集合)。
 *
 * **没有测试缝**:相位 / 能力集合(`phase` / `wired`)就是 `assembleWorkerStage` 的同一份(ED1 只靠这两个缝);git 出口取生产值;`NEAR_ALGO` 不可注入(冻结常量:D3-nf、W0-50 占位起 `near_fp_producer` 为真)。
 *
 * 包装粒度(W0-40第 6 条):S3 的叶子写端口**逐方法**各包一层 `round.writeAdapter`——`store.commit` / `working.put` / `marks.write` → `candidate_record`,
 * `audit.appendKeyed` / `appendObservation` → `audit_append`;整个 `runPersonalStep` 不包。`claim` 与提交之间没有被包装的写。判官叶子(`ra.ports.s2.judge`,自带一层 `rollback_transition` 包装,叶子用 `kit.rd` 的**未包装**实例)与 S3 的包装实例各自独立,不嵌套。
 * 终态效果(黑名单 / 墓碑 / 冷却)不经 `StepDeps.effects`(恒空操作):`runPersonalStep` 之后用 S1 同一个 `recoverTerminalEffects`(带键、幂等,`effects` 包装)按记录落地。
 */
import * as path from 'node:path';
import { PRODUCTION_SHAPES } from '../contracts/rsi-hooks.js';
import type { PersonalLifecycleRecord } from '../contracts/rsi-personal.js';
import { loadPayload, resolvePayloadRoot } from '../sync/payload-load.js';
import { readLedger as readSyncLedger } from '../sync/snapshot.js';
import { resolveAutoConfig } from './auto-config.js';
import { readIndex, readRsiFixed } from './services/attribution.js';
import { buildRsiPolicy, policyFingerprint } from './config.js';
import { rsiRedactor } from './redactor.js';
import { readPurgeJournal } from './services/purge-journal.js';
import { parseRsiStateDoc, loadRepoIdentity, rsiStateOf } from './state.js';
import { rsiDirReadonly } from './lock-read.js';
import { CANARY_FILES } from './canary/files.js';
import { readAdmissionDoc, readCanaryDoc } from './canary/permit-read.js';
import { grantCanary, type CanaryWriterDeps, type GrantInput } from './canary/canary-writer.js';
import { makeGrowthRecheck } from './canary/growth-recheck.js';
import {
  revokeAdmission,
  stepAdmission,
  type AdmissionInputs,
  type AdmissionWriterDeps,
} from './canary/admission-write.js';
import { collectAdmissionInputs, type AdmissionReadPorts } from './canary/admission-inputs.js';
import { runAdmissionStep, type AdmissionStepPorts } from './canary/admission-step.js';
import { makeAdmissionReadPorts } from './assemble-admission.js';
import { piDirIsSet } from './services/open.js';
import { RsiLockError } from './lock-error.js';
import {
  assembleReadAdapters,
  lazyRecorded,
  type AssembleReadDeps,
  type ReadAdapters,
} from './assemble-read.js';
import {
  fullRsiHandle,
  homeOf,
  makeEntrySeal,
  makeEnvReader,
  makeTaintFacts,
  present,
  type RoundAssembly,
  type StepsAssemblyDeps,
} from './assemble-personal.js';
import { personalHome } from './personal/home-state.js';
import { openPersonalRepo } from './personal/commit.js';
import { runPersonalStep, type StepDeps, type StepResult } from './personal/candidate-step.js';
import type { AuthoritativeStore, JudgeStepHook } from './personal/candidate-ports.js';
import { recoverTerminalEffects } from './personal/effects-recover.js';
import {
  makeBudgetCollector,
  quotaUsedPct,
  type ResidentAuto,
} from './personal/facts/budget-collector.js';
import { makeSignalClassifier } from './personal/facts/classifier-reader.js';
import { makeExistingCollector } from './personal/facts/existing-collector.js';
import { makeGateGlobalInputs, residentOf } from './personal/facts/gate-globals.js';
import { makeGateContextReader } from './personal/facts/gate-context-reader.js';
import { makeHeadAtomReader } from './personal/facts/head-atom-reader.js';
import { makeHomeReadPort } from './personal/read/home-reads.js';
import { rollbackPending } from './personal/transition-table.js';
import { makePolicyReader } from './personal/facts/policy-reader.js';
import { makeProductionFactsProvider } from './personal/facts/production-facts.js';
import { makeRenderLevels } from './personal/facts/render-levels.js';
import { makeTaintInputsReader } from './personal/facts/taint-inputs-reader.js';
import { makeShadowCountPort, withShadowCounts } from './personal/shadow-facts.js';
import { makeFingerprint } from './personal/fp/exact-fp.js';
import { makeFpKeyPort } from './personal/fp/fp-key.js';
import { makeNearFpProducer, makeNearHasher } from './personal/fp/near-algo.js';
import { makeNearFpCapabilitySource, nearFpReady } from './personal/fp/near-capability.js';
import { ADMISSION_GROWTH_STAGE, makeAdmissionPassMint } from './personal/growth/admission-mint.js';
import { makeBootstrapAuth } from './personal/growth/bootstrap-auth.js';
import { makeGrowthClaim, D2B_GROWTH_STAGE, D3D_GROWTH_STAGE } from './personal/growth/claim.js';
import { makeCandidateExtra } from './personal/growth/candidate-extra.js';
import { makeCandidateTaint } from './personal/growth/candidate-taint.js';
import { makeCreationExtra } from './personal/growth/creation-extra-real.js';
import {
  admissionFactOf,
  makeBodySource,
  makeGrantPlan,
  type AdmittedSources,
} from './personal/growth/grant-source.js';
import { makeGrowthReaders } from './personal/growth/readers.js';
import { makeGrantPassMint } from './personal/growth/grant-mint.js';
import {
  canaryReadOf,
  deployViaApply,
  runGrantStep,
  type CanaryRead,
} from './personal/growth/grant-step.js';
import { PersonalLockLost, isRsiLockLost } from './personal/stage/errors.js';
import type { GrowthPass } from './personal/stage/growth.js';
import type { BothRound } from './personal/stage/round.js';
import type { RoundBudget } from './personal/stage/settle.js';
import type { PersonalCtx } from './personal/stage/types.js';
import type { GrowthStepFn, GrowthStepReport } from './personal/steps/steps-types.js';
import { createTaintScanner } from './personal/steps/taint-scan.js';
import { makeMarksStore } from './store/marks-store.js';
import {
  makeAuditReadabilityProbe,
  makeEffectsLedgerReader,
} from './store/effects-ledger-reader.js';
import { makeCreationAuditSink, trackRegions } from './store/creation-audit-sink.js';
import { safeStoreFs } from './store/fs-port.js';
import { makeStorageHeadroomReader, storageGuardVerdict } from './store/headroom.js';
import { RsiFailClosedError } from './types.js';
import { homeRevocationReader } from './personal/rollback-ports.js';

export interface GrowthAssemblyDeps {
  /** 与 `assembleWorkerStage` 的 `eligible()` 同一份 */
  readonly phase: number;
  readonly wired: ReadonlySet<string>;
  readonly sd: StepsAssemblyDeps;
  /** 回合 → 该回合的装配产物(`both()` 登记,S3 取用;缺 = fail-closed) */
  readonly assemblies: WeakMap<BothRound, RoundAssembly>;
}

const deniedReport = (code: string, op = 'growth'): GrowthStepReport => ({
  halted: null,
  created: [],
  denied: [{ op, code }],
  effectsFailed: [],
});

const isLockish = (e: unknown): boolean =>
  isRsiLockLost(e) || e instanceof PersonalLockLost || e instanceof RsiLockError;

/**
 * G5 的 store 可读性(W0-40 第 5 条:容量归后续块,**可读性**不延期):账与审计都得读得出——创建提交之后才发现审计不可读,权威记录已落,撤不回。
 * 任一读抛错 = `store_unreadable`(从不当空);失锁类错误原样上抛(不是读失败)。
 */
export async function storeReadableBarrier(
  reads: readonly (() => Promise<unknown>)[],
): Promise<{ ok: true } | { ok: false; code: 'store_unreadable' }> {
  for (const read of reads) {
    try {
      await read();
    } catch (e) {
      if (isLockish(e)) throw e;
      return { ok: false, code: 'store_unreadable' };
    }
  }
  return { ok: true };
}

/** G5 barrier 的 store 读口(生产组合):账读 + 审计探针,都经 `storeReadableBarrier`(导出供装配路径的行为测试执行) */
export function productionStoreBarrier(d: {
  fs: ReturnType<typeof safeStoreFs>;
  clock: () => Date;
}): Promise<{ ok: true } | { ok: false; code: 'store_unreadable' }> {
  return storeReadableBarrier([
    () => makeEffectsLedgerReader({ fs: d.fs, clock: d.clock }).read(),
    () => makeAuditReadabilityProbe({ fs: d.fs, clock: d.clock }).probe(),
  ]);
}

/**
 * G5 的存储余量(`growth_storage_guard`;W0-26 第 4 条「软线 = 90%,只挡增影响」,契约 W0-48 占位):账三类计数 / 账字节 / 审计行数任一达到软线 = `store_full`。
 * 读失败(账 / 审计读不出)= `store_unreadable`,从不当成余量充足;失锁类错误原样上抛。**只经 G5 barrier 进入**:保护写 / 压缩 / 终态效果 / 命令路都不读余量。
 */
export async function productionStorageGuard(d: {
  fs: ReturnType<typeof safeStoreFs>;
  clock: () => Date;
}): Promise<{ ok: true } | { ok: false; code: 'store_unreadable' | 'store_full' }> {
  let verdict: ReturnType<typeof storageGuardVerdict>;
  try {
    verdict = storageGuardVerdict(
      await makeStorageHeadroomReader({ fs: d.fs, clock: d.clock }).read(),
    );
  } catch (e) {
    if (isLockish(e)) throw e;
    return { ok: false, code: 'store_unreadable' };
  }
  return verdict.ok ? { ok: true } : { ok: false, code: verdict.code };
}

/**
 * 「先开、后无条件推进 `gen`」的收尾:`open` 抛错时**原始错误优先上抛**;`advance` 自己也抛(例如此刻失锁)时,
 * 清理错误不得顶替原始错误——只挂在原始错误对象的 `cleanupError`(不可枚举)上留痕。`open` 成功时 `advance` 的错误照常上抛。
 * `advance` 恰好调用一次(两条路径一致)。
 */
export async function openThenAdvance<T>(
  open: () => Promise<T>,
  advance: () => Promise<void>,
): Promise<T> {
  let result: T;
  try {
    result = await open();
  } catch (original) {
    try {
      await advance();
    } catch (cleanup) {
      if (typeof original === 'object' && original !== null) {
        try {
          Object.defineProperty(original, 'cleanupError', {
            value: cleanup,
            enumerable: false,
            configurable: true,
          });
        } catch {
          // 冻结 / 不可扩展的错误对象:留不下痕迹也不改变上抛的是原始错误
        }
      }
    }
    throw original;
  }
  await advance();
  return result;
}

export interface S3AftermathDeps {
  readonly out: Pick<StepResult, 'halted' | 'breaker' | 'transitions'>;
  readonly report: {
    denied: { op: string; code: string }[];
    effectsFailed: string[];
  };
  readonly budget: Pick<RoundBudget, 'used' | 'limit' | 'charge'>;
  readonly trip: (
    reasons: readonly [NonNullable<StepResult['breaker']>],
  ) => Promise<{ mute: string }>;
  /** 终态效果落地;返回「是否不完整」;抛错由本函数记 `terminal_effects_threw`(失锁类上抛) */
  readonly land: () => Promise<boolean>;
}

/**
 * `runPersonalStep` 之后的写调度(熔断 / 终态效果落地)——**已知失锁就一个写端口都不再调度**(下一轮 S1 按记录补);
 * 熔断与 S2 的那一次 trip 共用每轮预算(持两锁轮上限 1):S2 已用掉 = 不再调(记拒绝,不抛、不绕预算);静音 `unreliable` = 没静下来,记 effectsFailed。
 */
export async function s3Aftermath(a: S3AftermathDeps): Promise<void> {
  const { out, report } = a;
  if (out.halted === 'lock_lost') return;
  if (out.breaker !== null) {
    if (a.budget.used('tripAndMute') >= a.budget.limit('tripAndMute')) {
      report.denied.push({ op: 'breaker', code: 'breaker_budget_spent' });
      report.effectsFailed.push(`breaker_not_tripped:${out.breaker}:budget_spent`);
    } else {
      a.budget.charge('tripAndMute');
      const tr = await a.trip([out.breaker]);
      report.denied.push({ op: 'breaker', code: out.breaker });
      if (tr.mute === 'unreliable')
        report.effectsFailed.push(`breaker_mute_unreliable:${out.breaker}`);
    }
  }
  // 终态效果落地:按记录带键幂等(与 S1 同一函数);失败 = 记 effectsFailed,下一轮 S1 再补
  if (out.transitions.length > 0) {
    try {
      if (await a.land()) report.effectsFailed.push('terminal_effects_incomplete');
    } catch (e) {
      if (isLockish(e)) throw e;
      report.effectsFailed.push('terminal_effects_threw');
    }
  }
}

/** 暂停 / 标志 / 标记的细分现读(`state()` 与 `externalVeto()` 共用;读不出 → `valid: false`,按暂停处理) */
export async function readPauseDetail(
  ctx: Pick<PersonalCtx, 'sctx'>,
): Promise<{ valid: boolean; marker: boolean; autoPause: boolean; flags: boolean }> {
  const io = ctx.sctx.io;
  try {
    const r = await readRsiFixed(io, 'state.json');
    // state.json 缺失 = 暂停状态不可知,fail-closed(与「读不出 / 不合规」同处理)。
    // 不存在「还没写」的合法初态:`state()` 与 `externalVeto()` 只在 S3 内被调用,而 S3 的前置 `confirmed` 要求 state.json 已有合法确认记录;
    // 确认读通过之后文件消失(外部删除)正是这里要拦的情形
    if (r.kind !== 'ok') return { valid: false, marker: true, autoPause: true, flags: true };
    const doc = parseRsiStateDoc(r.bytes);
    if (doc.kind !== 'ok') return { valid: false, marker: true, autoPause: true, flags: true };
    const ap = doc.state.auto_pause;
    const autoPause = ap !== undefined && ap.reasons.length > 0;
    const flags = ap !== undefined && (ap.diverged || ap.owner_changed);
    const dir = await rsiDirReadonly(io);
    if (dir.kind === 'unsafe') return { valid: false, marker: true, autoPause: true, flags: true };
    const marker =
      dir.kind === 'ok' &&
      ((await present(path.join(dir.dir, CANARY_FILES.pause))) ||
        (await present(path.join(dir.dir, CANARY_FILES.pauseBreaker))));
    return { valid: true, marker, autoPause, flags };
  } catch (e) {
    if (isLockish(e)) throw e;
    return { valid: false, marker: true, autoPause: true, flags: true };
  }
}

/** 外部否决的现读(每次调用重读 state.json / 标记文件;读不出 / 缺失 = 否决) */
export function externalVetoOf(
  ctx: Pick<PersonalCtx, 'sctx'>,
): () => Promise<{ vetoed: true; why: 'marker' | 'auto_pause' | 'flags' } | { vetoed: false }> {
  return async () => {
    const p = await readPauseDetail(ctx);
    if (!p.valid) return { vetoed: true, why: 'marker' };
    if (p.marker) return { vetoed: true, why: 'marker' };
    if (p.autoPause) return { vetoed: true, why: 'auto_pause' };
    if (p.flags) return { vetoed: true, why: 'flags' };
    return { vetoed: false };
  };
}

/**
 * D2 S1-c(W0-43 第 22 条):授予汇点 `grantCanary` 在 worker 生产闭包里的**唯一引用**(闭包门 `grant_sink_only_referenced_from_grant_step` 精确到本文件的本函数、一处调用)。
 * 授予写经 `round.writeAdapter('grant', …)` 包装:授权写内 `requireGrowth` 看到的仍是本写之前的 `gen`,写后 `gen` 前进(同一回合里之前铸的 pass 全部失效)。
 */
export function makeGrantSinkPort(d: {
  readonly round: BothRound;
  readonly canary: CanaryWriterDeps;
}): (
  plan: GrantInput,
  pass: GrowthPass,
) => Promise<{ kind: 'written' } | { kind: 'refused'; reason: string }> {
  const { round, canary } = d;
  const sink = round.writeAdapter('grant', (plan: GrantInput, pass: GrowthPass) =>
    grantCanary(canary, plan, pass),
  );
  return async (plan, pass) => {
    const r = await sink(plan, pass);
    return r.kind === 'written' ? { kind: 'written' } : { kind: 'refused', reason: r.reason };
  };
}

/**
 * W10b M3(W0-53 第 4.2 条):准入写者在 worker 生产闭包里的**唯一引用**(闭包门精确到本函数、各一处调用)。
 *  - `step` 是增影响写,经 `round.writeAdapter('admission', …)`;
 *  - `revoke` 只减影响、不带 pass,与静音同类,经 `round.writeAdapter('safety_mute', …)`(不置脏)。
 */
export function makeAdmissionSinkPort(d: {
  readonly round: BothRound;
  readonly writer: AdmissionWriterDeps;
}): Pick<AdmissionStepPorts<GrowthPass>, 'step' | 'revoke'> {
  const { round, writer } = d;
  return {
    step: round.writeAdapter('admission', (inputs: AdmissionInputs, pass: GrowthPass) =>
      stepAdmission(writer, inputs, pass),
    ),
    revoke: round.writeAdapter('safety_mute', (inputs: AdmissionInputs) =>
      revokeAdmission(writer, inputs),
    ),
  };
}

export function makeGrowthStep(d: GrowthAssemblyDeps): GrowthStepFn {
  return async ({ ctx, round, l0DueNow, s0Clean }): Promise<GrowthStepReport> => {
    const ra = d.assemblies.get(round);
    if (ra === undefined) return deniedReport('round_assembly_missing');
    const cfg = ctx.sctx.config;
    if (cfg.status !== 'on') return deniedReport('config_off');
    const io = ctx.sctx.io;
    const c = { sctx: ctx.sctx, lock: ctx.lock, now: ctx.now };

    // S3 步首:fp.key 首建(失败 = 本步不创建;非失锁错误不上抛)
    const fpKey = makeFpKeyPort({ io });
    try {
      await fpKey.ensure({ rsi: fullRsiHandle(ctx.lock) });
    } catch (e) {
      if (isLockish(e)) throw e;
      return deniedReport('fp_key_unavailable', 'fp_key');
    }
    const keyRead = await fpKey.read();
    if (keyRead.kind !== 'ok') return deniedReport('fp_key_unavailable', 'fp_key');
    const key = keyRead.key;

    const k = await ra.kit();
    const held = k.locks.personal;
    const rsiDirRes = await rsiDirReadonly(io);
    if (rsiDirRes.kind !== 'ok') return deniedReport('state_dir_unsafe');
    const rsiDir = rsiDirRes.dir;
    const home = homeOf(io);
    const h = personalHome(io, home);

    // 脱敏器:读适配器、闸的 pass2 与 RSI 读边界的 lint 复扫共用同一个实例(显式预算 `RSI_REDACT_TIMEOUT_MS`)
    const redactor = await rsiRedactor(cfg);

    // ---- 读适配器(只读;与 A 段 / shadow 同一份) ----
    let payload: Promise<Awaited<ReturnType<typeof loadPayload>>> | undefined;
    const reads: ReadAdapters = assembleReadAdapters({
      io,
      home,
      rsiDir,
      gitDir: path.join(h.repoDir, '.git'),
      cfg,
      redactor,
      gitPath: d.sd.git?.path ?? (async () => null),
      gitSpawn:
        d.sd.git?.spawn ??
        (() => {
          throw new RsiLockError('internal');
        }),
      payload: () =>
        (payload ??= (async () => loadPayload(await resolvePayloadRoot(io.hostEnv, io.tmpDir)))()),
    });

    // ---- 闸事实源(收集器的真实来源) ----
    const headAtoms = makeHeadAtomReader({ home: reads.home, recorded: reads.recorded });
    const records = async () => {
      const all = await k.pure.readAll();
      if (all.kind !== 'ok') throw new RsiFailClosedError('internal');
      return all.value;
    };
    // 闸的全局输入:收集器与 `rsi auto resume` 对 gate_internal 的重查探针共用同一份(W0-41;全部惰性)
    const ledgerReader = makeEffectsLedgerReader({ fs: safeStoreFs(io, rsiDir), clock: ctx.now });
    const gg = makeGateGlobalInputs({
      repoRoot: io.repoRoot,
      redactor,
      autoProfile: () => {
        const a = resolveAutoConfig(cfg);
        return a.status === 'ok' ? a.profile : null;
      },
      readIndex: () => readIndex(io),
      presetIds: async () => (await reads.presets.presets()).map((p) => p.id),
      records,
      ledger: () => ledgerReader.read(),
      atomText: (rec) => headAtoms.read(rec),
    });
    const existing = makeExistingCollector({
      kitAtoms: gg.kitRows,
      frameworkSkillIds: gg.frameworkSkillIds,
      stableCandidates: gg.stableCandidates,
      indexProjectNames: gg.indexProjectNames,
      excludeNames: () => cfg.excludeNames,
    });
    const budget = makeBudgetCollector({
      profile: gg.budgetProfile,
      renderLevels: makeRenderLevels({ inputs: gg.renderInputs }),
      residents: gg.residents,
    });
    // 闸的分类走无记忆入口(W0-40 第 13 条;不复用暂存列表等先前的判定)
    const classifyKey = reads.classifyFresh;
    const confirmedNow = async (): Promise<boolean> => {
      const r = await readRsiFixed(io, 'state.json');
      const doc = parseRsiStateDoc(r.kind === 'ok' ? r.bytes : null);
      const stop = await present(path.join(rsiDir, 'STOP'));
      const identity = await loadRepoIdentity(cfg, await buildRsiPolicy(cfg));
      return rsiStateOf({ config: cfg, stopPresent: stop, doc, identity }).state === 'confirmed';
    };

    const producer = makeNearFpProducer(key);
    // 观测会话数与命中数取自会话库 / 信号库(R21-1.7;W0-53 M4b):每次推进判定现算,读不到 = 事实不可得 → 不推进
    const counts = makeShadowCountPort(reads.observer);
    const productionFacts = makeProductionFactsProvider({
      readers: {
        staged: reads.staged,
        signals: reads.signals,
        presets: reads.presets,
        head: headAtoms,
        ledger: ledgerReader,
        classifier: makeSignalClassifier({ classifyKey }),
        taint: makeTaintInputsReader(makeTaintFacts(io)),
        policy: makePolicyReader({
          autoConfig: () => resolveAutoConfig(cfg),
          confirmed: confirmedNow,
        }),
        context: makeGateContextReader({
          existing,
          budget,
          observer: reads.observer,
          pass2: async (t) => (await redactor.pass2(t)) as { clean: boolean },
          now: ctx.now,
        }),
      },
      fingerprint: makeFingerprint(key),
      now: ctx.now,
      near: {
        capability: makeNearFpCapabilitySource({ producer, fpKey }),
        hasher: makeNearHasher(key),
      },
    });
    const facts = withShadowCounts(productionFacts, counts);

    // ---- 策略指纹与「是否已授予」 ----
    // 唯一一份:授予子步、deploy_inject 的条件、写进 `canary.json` 的值都用它;本轮配置现算,算不出 = 抛错 → 拒绝
    const currentPolicyFp = async (): Promise<string> =>
      policyFingerprint(await buildRsiPolicy(cfg));
    const readCanary = async (c: { id: string; content_sha256: string }): Promise<CanaryRead> =>
      canaryReadOf(await readCanaryDoc(rsiDir), c, await currentPolicyFp());

    // ---- 增影响读口 ----
    // 权威记录现读(判官读口与候选类 claim 共用;读不出 = 抛错,不当作「无记录」放行)
    const readRecord = async (id: string): Promise<PersonalLifecycleRecord | null> => {
      const r = await k.pure.read(id);
      if (r.kind === 'ok') return r.record;
      if (r.kind === 'missing') return null;
      throw new RsiFailClosedError('internal');
    };
    // 本轮的 agent 版本取值口:由准入子步建一次,G11 与授予输入沿用(每轮每个 agent 至多取一次)。准入子步没取到那一步 = 没有版本 = 不授予
    let roundVersions: ReturnType<AdmissionReadPorts['agentVersions']> | undefined;
    const admittedSources: AdmittedSources = {
      doc: () => readAdmissionDoc(rsiDir),
      shapeVersion: (agent) => PRODUCTION_SHAPES[agent].shape_version,
      agentVersion: async (agent) => (await roundVersions?.current(agent)) ?? null,
    };
    const readers = makeGrowthReaders({
      phase: d.phase,
      wired: d.wired,
      roundFacts: ra.roundFacts,
      l0Due: l0DueNow,
      s0Clean,
      config: async () => {
        const a = resolveAutoConfig(cfg);
        return {
          trusted: true,
          autoEnabled: a.status === 'ok' && a.enabled,
          confirmed: await confirmedNow(),
        };
      },
      state: async () => {
        const p = await readPauseDetail(ctx);
        return { valid: p.valid, paused: p.marker || p.autoPause, flags: p.flags };
      },
      repo: async () =>
        (await k.pure.readAll()).kind === 'ok' ? { ok: true } : { ok: false, code: 'repo' },
      barrier: async () => {
        const rec = ra.roundFacts.recoveryIncomplete();
        if (rec.roundId === round.id) return { ok: false, code: 'recovery_incomplete' };
        const txn = await reads.home.txnNames();
        if (txn.kind !== 'ok') return { ok: false, code: 'recovery_incomplete' };
        if (txn.names.length > 0) return { ok: false, code: 'recovery_incomplete' };
        const rv = await k.rd.revocations.read();
        if (rv.kind !== 'ok') return { ok: false, code: 'reconcile_incomplete' };
        const readable = await productionStoreBarrier({
          fs: safeStoreFs(io, rsiDir),
          clock: ctx.now,
        });
        if (!readable.ok) return readable;
        return productionStorageGuard({ fs: safeStoreFs(io, rsiDir), clock: ctx.now });
      },
      purgeJournalPresent: async () => {
        const j = await readPurgeJournal(io);
        if (j.state === 'present') return true;
        if (j.state === 'absent') return false;
        throw new RsiFailClosedError('internal');
      },
      judge: {
        slot: ra.judgeGrowth,
        readRecord,
      },
      extra: makeCreationExtra({
        purgeJournal: async () => (await readPurgeJournal(io)).state,
        fpKey,
      }),
      // D2 S1-b:候选类 op(shadow_to_canary / grant / deploy_inject)的读口;全部只读。生产相位低于 V1b,这些 op 在 G1 就被拒
      candidateExtra: makeCandidateExtra({
        nearFpReady: async () =>
          nearFpReady(await makeNearFpCapabilitySource({ producer, fpKey }).snapshot()),
        purgeJournal: async () => (await readPurgeJournal(io)).state,
        canaryMatches: async (c) => (await readCanary(c)).kind === 'match',
      }),
      candidateTaint: makeCandidateTaint({
        readRecord,
        readStaged: async (rec) => {
          const src = rec.source_proposal;
          if (src === null || src === undefined) return null;
          const all = await reads.staged.list();
          return (
            all.find((x) => x.runId === src.run_id && x.proposal.id === src.proposal_id) ?? null
          );
        },
        scan: (cand) => createTaintScanner(makeTaintFacts(io)).scan(round, [cand]),
      }),
      admission: () => admissionFactOf(admittedSources),
      externalVeto: externalVetoOf(ctx),
      locks: async () => {
        await ctx.lock.assertHeld();
        await held.assertHeld();
      },
    });

    // ---- 准入子步(W0-53 第 4.2 条):在 bootstrap 判定之前——没有仓库且没有提案时下面会提前返回,而探针与候选无关;撤销也因此先于本轮的授予子步 ----
    const pauseNow = async (): Promise<boolean> => {
      const p = await readPauseDetail(ctx);
      return !p.valid || p.marker || p.autoPause || p.flags;
    };
    const admissionReads = makeAdmissionReadPorts({
      phase: d.phase,
      io,
      cfg,
      home,
      rsiDir,
      locks: { rsi: ctx.lock, personal: held },
      now: ctx.now,
      // 与 L0 同一判据;个人轮的 ctx 不带 env,取 worker 自己的进程环境
      piDirSet: piDirIsSet(undefined),
      confirmed: confirmedNow,
      paused: pauseNow,
      stats: (since) => reads.analysis.stats(since),
    });
    const admissionDenied = await runAdmissionStep<GrowthPass>({
      collect: () =>
        collectAdmissionInputs({
          ...admissionReads,
          agentVersions: (active) => (roundVersions = admissionReads.agentVersions(active)),
        }),
      mint: makeAdmissionPassMint({ round, readers, stage: ADMISSION_GROWTH_STAGE }),
      ...makeAdmissionSinkPort({
        round,
        writer: {
          io,
          rsiDir,
          locks: { rsi: ctx.lock, personal: held },
          recheck: makeGrowthRecheck({
            round,
            readers,
            readRecord,
            // 准入没有候选:复核不读权威记录与撤销凭据;被误用到授予时一律拒
            revoked: async () => true,
          }),
        },
      }),
    });

    // ---- bootstrap:仓库不存在 ∧ 有暂存提案才建(增长由提案驱动;无提案不建仓) ----
    // 读路径零写(W0-40 第 17 条):判定「是否需要建仓 / 续做」只走纯读读口;写副作用只经 `openPersonalRepo`(bootstrap)与被包装的叶子写端口
    const first = await k.pure.readAll();
    const report: {
      halted: GrowthStepReport['halted'];
      created: string[];
      denied: { op: string; code: string }[];
      effectsFailed: string[];
    } = {
      halted: null,
      created: [],
      denied: [],
      effectsFailed: [],
    };
    report.denied.push(...admissionDenied);
    // 合法 bootstrap journal(planned / initialized 等)在场 = 先前被中断的建仓:续做(`recoverBootstrap` 各边界仍经 auth 新 pass),不折叠成 invalid;
    // 续做与首次建仓同口径:增长由提案驱动,当轮没有暂存提案就不动(journal 原样保留,待有提案时续做;授权仍由读口当场判定)
    const resume = first.kind === 'bootstrap_pending';
    if (first.kind === 'absent' || resume) {
      if ((await reads.staged.list()).length === 0) return report;
      const auth = makeBootstrapAuth({ round, readers, stage: D3D_GROWTH_STAGE });
      // 期间有持久写:无论成败,空写使 `gen` 前进(旧 pass 失效);`bootstrap` 不属脏类。open 的原始错误优先于推进失败(见 openThenAdvance)
      const opened = await openThenAdvance(
        () => openPersonalRepo(k.repoDeps, k.locks, { mode: 'bootstrap', auth }),
        async () => {
          await round.writeAdapter('bootstrap', async () => undefined)();
        },
      );
      if (opened.kind !== 'ready') {
        report.denied.push({
          op: 'bootstrap',
          code:
            opened.kind === 'bootstrap_denied' ? `bootstrap_denied:${opened.step}` : opened.kind,
        });
        return report;
      }
    }

    // ---- 个人步(创建 → 闸 → shadow):叶子写端口逐方法包装 ----
    const store: AuthoritativeStore = {
      readAll: async () => {
        const r = await k.pure.readAll();
        return r.kind === 'bootstrap_pending' ? { kind: 'invalid', why: 'bootstrap_pending' } : r;
      },
      read: (id) => k.pure.read(id),
      commit: round.writeAdapter('candidate_record', (spec) => k.auth.commit(spec)),
    };
    const working = {
      list: () => k.working.list(),
      put: round.writeAdapter('candidate_record', (wc) => k.working.put(wc)),
    };
    const marksLeaf = makeMarksStore({ fs: safeStoreFs(io, rsiDir), held: [ctx.lock, held] });
    const marks = {
      read: () => marksLeaf.read(),
      write: round.writeAdapter('candidate_record', (m) => marksLeaf.write(m)),
    };
    const regions = trackRegions(() => k.store.seal.open(k.personalCap));
    const auditLeaf = makeCreationAuditSink({ appender: k.store.appender, regions });
    // 保留叶子方法的参数与返回类型,由 `satisfies` 对 `StepDeps['audit']` 做编译期校验(端口形状漂移会在此处报错,不靠 `never` / `as` 抹平)
    const audit = {
      append: (lines: Parameters<typeof auditLeaf.append>[0]) => auditLeaf.append(lines),
      appendKeyed: round.writeAdapter(
        'audit_append',
        (items: Parameters<typeof auditLeaf.appendKeyed>[0]) => auditLeaf.appendKeyed(items),
      ),
      appendObservation: round.writeAdapter(
        'audit_append',
        (row: Parameters<typeof auditLeaf.appendObservation>[0]) =>
          auditLeaf.appendObservation(row),
      ),
    } satisfies StepDeps['audit'];
    // W9b:`judge` 在 S3 装配里**必传**(类型上把可选的 `StepDeps.judge` 收紧为必传;`step_deps_literal_has_judge` 的 AST 门钉住)
    const stepDeps: StepDeps & { readonly judge: JudgeStepHook } = {
      store,
      working,
      revocations: homeRevocationReader(h),
      audit,
      effects: { apply: async () => undefined },
      env: makeEnvReader(c, d.phase),
      now: ctx.now,
      seal: makeEntrySeal(() => regions.open(), k.layers),
      growth: makeGrowthClaim({ round, readers, stage: D2B_GROWTH_STAGE, readRecord }),
      staged: reads.staged,
      signals: reads.signals,
      presets: reads.presets,
      facts,
      // 工作副本丢失后的重算(W0-13 达标日、R21-3.8 计数)
      readySince: reads.readySince,
      shadowCounts: counts,
      marks,
      fingerprint: makeFingerprint(key),
      locks: { rsi: ctx.lock, personal: held },
      judge: ra.ports.s2.judge as JudgeStepHook,
    };
    const out = await runPersonalStep(stepDeps);
    report.halted = out.halted;
    report.created = [...out.created];
    report.denied.push(...out.growthDenied.map((g) => ({ op: g.op, code: g.code })));
    report.effectsFailed = [...out.effectsFailed];
    await s3Aftermath({
      out,
      report,
      budget: ra.budget,
      trip: (reasons) => ra.ports.s2.reduce.tripAndMute(reasons),
      land: async () => {
        const land = round.writeAdapter('effects', () =>
          recoverTerminalEffects({ store, effects: k.rd.keyedEffects }),
        );
        const r = await land();
        return r.skipped !== null || r.failed.length > 0 || r.deferred.length > 0;
      },
    });
    // ---- 授予子步(D2 S1-c):canary_pending_grant 授予 → deploy_inject;个人步已中止 / 熔断时不进入 ----
    if (out.halted === null && out.breaker === null) {
      const mint = makeGrantPassMint({ round, readers, stage: D2B_GROWTH_STAGE, readRecord });
      const canaryDeps: CanaryWriterDeps = {
        io,
        rsiDir,
        locks: stepDeps.locks,
        revocations: stepDeps.revocations,
        store,
        bodyOf: makeBodySource((rec) => headAtoms.read(rec)),
        recheck: makeGrowthRecheck({
          round,
          readers,
          readRecord,
          revoked: async (id, sha) => {
            const r = await stepDeps.revocations.read();
            if (r.kind !== 'ok') throw new RsiFailClosedError('internal');
            return r.lines.some((l) => l.candidate_id === id && l.content_sha256 === sha);
          },
        }),
      };
      const sub = await runGrantStep<GrowthPass, GrantInput>({
        readAll: async () => {
          const r = await k.pure.readAll();
          return r.kind === 'ok' ? { kind: 'ok', value: r.value } : { kind: 'unreadable' };
        },
        readCanary,
        mintGrant: (c) => mint.mintGrant(c),
        plan: makeGrantPlan({
          admitted: admittedSources,
          payload: async () => {
            const l = await readSyncLedger(home);
            if (l.state === 'ok') return { kind: 'ok', sha256: l.ledger.payload_sha256 };
            return { kind: l.state === 'absent' ? 'absent' : 'unreadable' };
          },
          policyFp: currentPolicyFp,
        }),
        grant: makeGrantSinkPort({ round, canary: canaryDeps }),
        deploy: deployViaApply(stepDeps),
      });
      report.denied.push(...sub.denied);
      report.effectsFailed.push(...sub.effectsFailed);
      if (sub.halted !== null) report.halted = sub.halted;
    }
    return report;
  };
}

/**
 * 状态视图的自动配额占用(W0-53 M4c;只读,不参与判定):逐条取占用渲染预算的记录在私有仓库 HEAD 里的原子文件,与 G5 同一套读口和口径。没有这样的记录 = 不读 git、记 0。
 * 放在本文件:`personal/facts/*` 只许由增长装配根引入;`assemble-view.ts` 经 `assemble-worker.ts` 的 `viewBudgetPct` 取用。
 * 回滚已经把文件删掉、`deploy` 还没清完的记录不再占用,记 0:否则视图恰好在回滚没做完的时候停住。其余任何一条读不出、对不上、或档位不可用 → `null`(本次不写视图)。
 */
export async function readViewBudgetPct(
  d: Pick<AssembleReadDeps, 'home' | 'gitDir' | 'gitPath' | 'gitSpawn'> & {
    readonly cfg: Parameters<typeof resolveAutoConfig>[0];
  },
  records: readonly PersonalLifecycleRecord[],
): Promise<number | null> {
  const held = records.filter(
    (r) => r.deploy.claude !== 'none' || r.deploy.pi !== 'none' || r.deploy.codex !== 'none',
  );
  if (held.length === 0) return 0;
  const auto = resolveAutoConfig(d.cfg);
  if (auto.status !== 'ok') return null;
  const atoms = makeHeadAtomReader({ home: makeHomeReadPort(d.home), recorded: lazyRecorded(d) });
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
