/**
 * §21 V1 装配块 D3d——S3(增影响阶段)的**生产装配**:`StepDeps` 的生产构造 + 13 个增影响读口的事实源 + bootstrap / 创建的授权接线。
 * 照 `assemble-personal.ts`:本文件是装配层;`stage/growth.ts`(授权)、`growth/*`(claim / 读口 / bootstrap / CreationExtra)、`candidate-step.ts`(`runPersonalStep`)与各读适配器(`personal/facts/*`)经端口注入。
 * 只被 `assemble-worker.ts` import(`cli.ts` / `src/cli.ts` 经动态 `import()` 加载 worker-entry 才进闭包;`test/rsi/stage/c1-inert.test.ts` 钉住入口集合)。
 *
 * **没有测试缝**:相位 / 能力集合(`phase` / `wired`)就是 `assembleWorkerStage` 的同一份(ED1 只靠这两个缝);git 出口取生产值;`NEAR_ALGO` 不可注入(`near_fp_producer` 仍假)。
 *
 * 包装粒度(W0-40第 6 条):S3 的叶子写端口**逐方法**各包一层 `round.writeAdapter`——`store.commit` / `working.put` / `marks.write` → `candidate_record`,
 * `audit.appendKeyed` / `appendObservation` → `audit_append`;整个 `runPersonalStep` 不包。`claim` 与提交之间没有被包装的写。判官叶子(`ra.ports.s2.judge`,自带一层 `rollback_transition` 包装,叶子用 `kit.rd` 的**未包装**实例)与 S3 的包装实例各自独立,不嵌套。
 * 终态效果(黑名单 / 墓碑 / 冷却)不经 `StepDeps.effects`(恒空操作):`runPersonalStep` 之后用 S1 同一个 `recoverTerminalEffects`(带键、幂等,`effects` 包装)按记录落地。
 */
import * as path from 'node:path';
import { RsiProjectIndexSchema } from '../contracts/rsi.js';
import { loadPayload, resolvePayloadRoot } from '../sync/payload-load.js';
import { lintRepo } from '../atoms/lint.js';
import { hasErrors } from '../contracts/diagnostics.js';
import { mergeAtoms } from '../merge/merge.js';
import { loadKitConfig, prepareBudgetInputsWith, strictLintOptions } from '../budget/prepare.js';
import { resolveAutoConfig } from './auto-config.js';
import { readIndex, readRsiFixed } from './services/attribution.js';
import { buildRsiPolicy } from './config.js';
import { rsiRedactor } from './redactor.js';
import { readPurgeJournal } from './services/purge-journal.js';
import { parseRsiStateDoc, loadRepoIdentity, rsiStateOf } from './state.js';
import { rsiDirReadonly } from './lock-read.js';
import { CANARY_FILES } from './canary/files.js';
import { RsiLockError } from './lock-error.js';
import { assembleReadAdapters, type ReadAdapters } from './assemble-read.js';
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
import { makeBudgetCollector } from './personal/facts/budget-collector.js';
import { makeSignalClassifier } from './personal/facts/classifier-reader.js';
import { makeExistingCollector, type KitAtomRow } from './personal/facts/existing-collector.js';
import { makeGateContextReader } from './personal/facts/gate-context-reader.js';
import { makeHeadAtomReader } from './personal/facts/head-atom-reader.js';
import { makePolicyReader } from './personal/facts/policy-reader.js';
import { makeProductionFactsProvider } from './personal/facts/production-facts.js';
import { makeRenderLevels } from './personal/facts/render-levels.js';
import { makeTaintInputsReader } from './personal/facts/taint-inputs-reader.js';
import { makeFingerprint } from './personal/fp/exact-fp.js';
import { makeFpKeyPort } from './personal/fp/fp-key.js';
import { makeNearFpProducer, makeNearHasher } from './personal/fp/near-algo.js';
import { makeNearFpCapabilitySource } from './personal/fp/near-capability.js';
import { makeBootstrapAuth } from './personal/growth/bootstrap-auth.js';
import { makeGrowthClaim, D3D_GROWTH_STAGE } from './personal/growth/claim.js';
import { makeCreationExtra } from './personal/growth/creation-extra-real.js';
import { makeGrowthReaders } from './personal/growth/readers.js';
import { PersonalLockLost, isRsiLockLost } from './personal/stage/errors.js';
import type { BothRound } from './personal/stage/round.js';
import type { RoundBudget } from './personal/stage/settle.js';
import type { PersonalCtx } from './personal/stage/types.js';
import type { GrowthStepFn, GrowthStepReport } from './personal/steps/steps-types.js';
import { makeMarksStore } from './store/marks-store.js';
import {
  makeAuditReadabilityProbe,
  makeEffectsLedgerReader,
} from './store/effects-ledger-reader.js';
import { makeCreationAuditSink, trackRegions } from './store/creation-audit-sink.js';
import { safeStoreFs } from './store/fs-port.js';
import { RsiFailClosedError } from './types.js';
import { homeRevocationReader } from './personal/rollback-ports.js';
import type { DedupeTarget } from '../reflect/dedupe.js';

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
    const kitRows = async (): Promise<readonly KitAtomRow[]> => {
      // kit.toml 读不出 / 不合规 → fail-closed(不退回 warn 预算);复扫与预算上限按显式策略执行(见 `strictLintOptions`)
      const kitCfg = loadKitConfig(io.repoRoot);
      if (kitCfg.config === undefined) {
        throw new RsiFailClosedError('internal', 'kit rows: kit.toml unavailable');
      }
      const lint = await lintRepo(io.repoRoot, strictLintOptions(kitCfg.config, redactor));
      // lintRepo 自身的 error(CODEOWNERS 缺失 / schema / 脱敏扫描出错)也 fail-closed
      if (hasErrors(lint.diagnostics) || lint.scanErrors > 0) {
        throw new RsiFailClosedError('internal', 'kit rows lint error');
      }
      const merged = mergeAtoms(lint.atoms);
      if (hasErrors(merged.diagnostics)) throw new RsiFailClosedError('internal');
      return merged.atoms.map(({ atom }) => ({
        id: atom.fm.id,
        title: atom.fm.title,
        layer: atom.fm.layer,
        do: atom.body.do,
        why: atom.body.why,
        status: atom.fm.status,
        signature:
          atom.fm.signature === undefined
            ? undefined
            : { type: atom.fm.signature.type, pattern: atom.fm.signature.pattern },
        strength: atom.fm.strength,
        org: atom.sourcePath.startsWith('rules/org/'),
      }));
    };
    const records = async () => {
      const all = await k.pure.readAll();
      if (all.kind !== 'ok') throw new RsiFailClosedError('internal');
      return all.value;
    };
    const existing = makeExistingCollector({
      kitAtoms: kitRows,
      frameworkSkillIds: async () => [
        'agent-kit-rsi',
        'agent-kit-capability',
        ...(await reads.presets.presets()).map((p) => p.id),
      ],
      // V1 没有 stable 候选(无法产生);若出现 = 未支持的状态 → 抛(fail-closed,不给空集合)
      stableCandidates: async (): Promise<readonly DedupeTarget[]> => {
        if ((await records()).some((r) => r.lifecycle === 'stable')) {
          throw new RsiFailClosedError('internal');
        }
        return [];
      },
      indexProjectNames: async () => {
        const idx = await readIndex(io);
        if (idx.kind !== 'ok') throw new RsiFailClosedError('internal');
        const parsed = RsiProjectIndexSchema.parse(idx.index);
        return parsed.entries.flatMap((e) => e.roots.map((r) => path.basename(r.path)));
      },
      excludeNames: () => cfg.excludeNames,
    });
    const budget = makeBudgetCollector({
      profile: async () => {
        const a = resolveAutoConfig(cfg);
        if (a.status !== 'ok') throw new RsiFailClosedError('internal');
        return a.profile;
      },
      renderLevels: makeRenderLevels({
        inputs: async () => {
          const p = await prepareBudgetInputsWith(io.repoRoot, () => undefined, undefined, {
            strictLint: true,
            redactor,
          });
          if (p.inputs === undefined) {
            // 仍 fail-closed;失败类别与诊断码带进 cause,不再被吞
            const codes = p.diagnostics.map((x) => x.code).join(',');
            throw new RsiFailClosedError(
              'internal',
              `budget inputs ${p.failure ?? 'merge'}: ${codes}`,
            );
          }
          return {
            config: p.inputs.config,
            files: p.inputs.rendered.files,
            enabled: p.inputs.config.agents.enabled,
          };
        },
      }),
      // V1 无占用渲染预算的候选(canary / adopted / stable 都不会出现);出现 = 未支持 → 抛
      residents: async () => {
        if (
          (await records()).some(
            (r) =>
              r.deploy.claude !== 'none' || r.deploy.pi !== 'none' || r.deploy.codex !== 'none',
          )
        ) {
          throw new RsiFailClosedError('internal');
        }
        return [];
      },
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
    const facts = makeProductionFactsProvider({
      readers: {
        staged: reads.staged,
        signals: reads.signals,
        presets: reads.presets,
        head: headAtoms,
        ledger: makeEffectsLedgerReader({ fs: safeStoreFs(io, rsiDir), clock: ctx.now }),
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

    // ---- 增影响读口 ----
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
        return productionStoreBarrier({ fs: safeStoreFs(io, rsiDir), clock: ctx.now });
      },
      purgeJournalPresent: async () => {
        const j = await readPurgeJournal(io);
        if (j.state === 'present') return true;
        if (j.state === 'absent') return false;
        throw new RsiFailClosedError('internal');
      },
      judge: {
        slot: ra.judgeGrowth,
        readRecord: async (id) => {
          const r = await k.pure.read(id);
          if (r.kind === 'ok') return r.record;
          if (r.kind === 'missing') return null;
          throw new RsiFailClosedError('internal');
        },
      },
      extra: makeCreationExtra({
        purgeJournal: async () => (await readPurgeJournal(io)).state,
        fpKey,
      }),
      externalVeto: externalVetoOf(ctx),
      locks: async () => {
        await ctx.lock.assertHeld();
        await held.assertHeld();
      },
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
      growth: makeGrowthClaim({ round, readers, stage: D3D_GROWTH_STAGE }),
      staged: reads.staged,
      signals: reads.signals,
      presets: reads.presets,
      facts,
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
    return report;
  };
}
