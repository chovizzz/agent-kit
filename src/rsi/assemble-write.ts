/**
 * 装配块 B2 的**写侧组合根**(设计稿 v3 §F B2;SOLID 的 D:命令依赖 `write/ports.ts` 的窄端口,具体实现在这里注入)。读侧组合根是 `assemble-read.ts`,两者互不穿越。
 * 把写命令的端口接到 B1a 的存储核(事务协调器 / 账 / 审计 / `SealGuard`)与 A 段的只读适配器上:
 *  - `locks`:`makeCommandLocks`(rsi → personal → sync,试锁、逆序释放);**持有 rsi + personal 之后、`fn` 之前**用**真实句柄**装配存储核(`assembleRsiStore`,fs 带 root),
 *    所以真实句柄的 `release()` 经生命周期控制块(H1);存储核按「本次 `HeldLocks`」登记,`rollbackDeps` / `vetoLift` 从**本次持有**取,不从装配时的全局取;
 *  - 锁绑定端口(`pauseState` / `marks` / `vetoLift` / `rebase.rewriteHead` / `cache`):经 `CommandLockContext.current()` 断言正处于持锁期,锁外调用 = 抛,零写入;
 *  - 旧 `KeyedEffectSink` → 新端口:`legacyKeyedEffects`(映射规则见 `effects-adapter.ts`),完整三层信息记进 `layers`;封存拒绝经 `seal` 包装记进 `layers.sealed`;
 *  - `peekRecord(s)` / `recordedSha` 的**锁外读**用 A 段的只读适配器;**git 路径由部署组装(`auto/deps-write.ts`)传入 `resolveWiredGitPath`**(`gitPath` 缺省 / 解析不到 = 未装配 → 读恒 `invalid`;契约 W0-22 第 6 条前提由 W0-34 的 `.git` 0700 写侧收紧满足),
 *    所以相位提升后 `veto` / `rollback --to` 在锁外预读处仍 fail-closed(退 3),直到 D 合并;
 *  - `consumers`(CAP-LC,W0-49 占位)= `consumersFor(RSI_PRODUCTION_WIRED_CAPS)`:契约的生产已接线集合同时含 `ledger_consume_ingest` 与 `ledger_consume_g4` 才提供,否则缺省 = 未接线,`rsi veto` 不报完整成功(fail-closed)。
 * **工厂创建不写盘、不建目录、不取锁**(只做 `owner_repo_fp` 的 realpath / stat 只读解析);其余 I/O 在端口方法被调用时才发生。
 */
import { ownerRepoFingerprints, personalHome } from './personal/home-state.js';
import type { IoContext } from '../io/paths.js';
import { acquireLock as acquireSyncLock, ApplyError, type ApplyEnv } from '../sync/apply.js';
import {
  assertInsideLocks,
  makeCommandLocks,
  type AcquiredLock,
  type CommandLockContext,
  type LockAcquirers,
} from './auto/write/command-locks.js';
import { makePeekRecord, makePeekRecords } from './auto/read/peek.js';
import type { HeldLocks, LedgerConsumers, WritePorts } from './auto/write/ports.js';
import { RSI_PRODUCTION_WIRED_CAPS } from '../contracts/rsi-phase-caps.js';
import { makeEntryMarks, makePauseStatePort, type RsiDirResolver } from './canary/state-port.js';
import { makeBreakerMarkerReader } from './canary/pause-marker-read.js';
import { BUILT_PHASE } from '../contracts/rsi.js';
import { RsiLockError, type RsiLockErrorKind } from './lock-error.js';
import { acquireRsiLock } from './lock.js';
import { rsiDirReadonly, type RsiLockDeps } from './lock-read.js';
import { makeCacheCleanup } from './personal/cache-cleanup.js';
import { inspectPersonalRepo, type PersonalRepoDeps, type StepHook } from './personal/commit.js';
import { personalRepoPureReader, personalRepoStore } from './personal/candidate-repo.js';
import type { PersonalLocks } from './personal/commit.js';
import { isSealedInterval, type EntrySeal } from './personal/entry-stamp.js';
import { legacyKeyedEffects } from './personal/effects-adapter.js';
import { makeNearSourceFor } from './assemble-near.js';
import { newLayerRecorder, type LayerRecorder } from './personal/effects-layers.js';
import { makeHoldFacts } from './personal/hold-facts.js';
import { probeGateForResume } from './assemble-gate-probe.js';
import type { RsiConfigOn } from './config.js';
import { RsiFailClosedError } from './types.js';
import { acquirePersonalLock } from './personal/personal-lock.js';
import { makeRebasePort } from './personal/rebase-port.js';
import { makeHomeReadPort } from './personal/read/home-reads.js';
import { makeGitReadonly, type GitSpawn } from './personal/read/git-readonly.js';
import { unwiredRecordedRead, type RecordedReadPort } from './personal/read/recorded-port.js';
import {
  homeRevocationReader,
  homeRevocationWriter,
  homeTxnStore,
  v1PayloadSync,
} from './personal/rollback-ports.js';
import type { RollbackDeps } from './personal/rollback.js';
import {
  personalRepoRemoval,
  recordedRecordsReader,
  recordedShaReader,
} from './personal/rollback-repo.js';
import { keyedAuditSink } from './personal/effects-recover.js';
import type { ClearDeps } from './personal/clear.js';
import { PortNotWired } from './personal/rollback-ports.js';
import { createReconcileSource } from './store/reconcile-source.js';
import { snapshotRecordsPort } from './store/records-snapshot.js';
import { assembleRsiStore, type RsiStore } from './store/store.js';
import { safeStoreFs } from './store/fs-port.js';
import type { LockCap } from './store/ports.js';

export interface AssembleWriteDeps {
  /** 已就绪的 rsi io(`repoRoot` / `stateDir`) */
  io: IoContext;
  /** 已 realpath 且通过 `resolveAllowedHome` 的 HOME */
  home: string;
  /** `[rsi] repo`(`owner_repo_fp` 的来源) */
  repoPath: string;
  env: Readonly<Record<string, string | undefined>> | undefined;
  now: () => Date;
  /** 存储核的时钟(UTC 日:冷却裁剪 / 水位线 I1);缺省 = `now`。测试用它与 `now`(条目取时)分开,演练「锁外预取的旧时刻 / 时钟回拨」 */
  storeClock?: () => Date;
  /**
   * `[rsi]` 已开启时的配置(`resume` 对 `gate_internal` 的重查探针需要它:脱敏器 / `[rsi.auto]` 档位)。
   * 缺省 = 探针未接线 → 重查 fail-closed(`probe=unwired`),`gate_internal` 照旧不可解除。
   */
  cfg?: RsiConfigOn;
  /** 相位(缺省 `BUILT_PHASE`;测试注入,生产不传) */
  phase?: number;
  /** git 绝对路径解析(调用时才执行;缺省 / `null` = 未装配,锁外预读恒 `invalid`) */
  gitPath?: () => Promise<string | null>;
  /** 受限只读 git 的 spawn 出口(`gitPath` 给了才需要;生产 = `deps.ts` 的 `productionGitSpawn`) */
  gitSpawn?: GitSpawn;
  /** 测试缝:锁实现的时钟 / pid / 存活判据;崩溃注入 */
  lock?: RsiLockDeps;
  onRollbackStep?: (step: string) => void | Promise<void>;
  onRepoStep?: StepHook;
}

/** 账的消费方凭据由契约能力集推导(不手写自报):两键同在才提供;缺省 = 未接线(`rsi veto` 退 1,`consumer=unwired`) */
export function consumersFor(
  wired: ReadonlySet<string> = RSI_PRODUCTION_WIRED_CAPS,
): LedgerConsumers | undefined {
  return wired.has('ledger_consume_ingest') && wired.has('ledger_consume_g4')
    ? { ledgerRead: 'wired' }
    : undefined;
}

export { assembleDigestCooldown } from './assemble-digest.js';

export interface WriteAdapters {
  locks: CommandLockContext;
  layers: LayerRecorder;
  ports: Pick<
    WritePorts,
    | 'locks'
    | 'pauseState'
    | 'holds'
    | 'marks'
    | 'breaker'
    | 'rollbackDeps'
    | 'clearDeps'
    | 'peekRecord'
    | 'peekRecords'
    | 'vetoLift'
    | 'rebase'
    | 'layers'
    | 'consumers'
  >;
  /** 本次持有对应的存储核(测试断言路由用;生产代码只经 `rollbackDeps` / `vetoLift` 使用) */
  storeOf(held: HeldLocks): RsiStore | undefined;
}

const isLockCap = (x: unknown): x is LockCap =>
  typeof x === 'object' &&
  x !== null &&
  typeof (x as { path?: unknown }).path === 'string' &&
  typeof (x as { attachReleaseGate?: unknown }).attachReleaseGate === 'function';

function syncLockAcquirer(env: ApplyEnv): () => Promise<AcquiredLock> {
  return async () => {
    try {
      return await acquireSyncLock(env);
    } catch (e) {
      if (e instanceof ApplyError && e.code === 'SYNC_LOCKED') {
        const kind: RsiLockErrorKind = e.detail === 'held_over_ttl' ? 'locked_over_ttl' : 'locked';
        throw new RsiLockError(kind);
      }
      throw e;
    }
  };
}

export async function assembleWriteAdapters(d: AssembleWriteDeps): Promise<WriteAdapters> {
  const phase = d.phase ?? BUILT_PHASE;
  const h = personalHome(d.io, d.home);
  const ownerFps = await ownerRepoFingerprints(d.repoPath);
  const ownerFp = ownerFps.current;
  const repoDeps: PersonalRepoDeps = {
    h,
    ownerRepoFp: ownerFp,
    ownerRepoFpLegacy: ownerFps.legacy,
    now: d.now,
    ...(d.onRepoStep !== undefined ? { onStep: d.onRepoStep } : {}),
  };
  const layers = newLayerRecorder();
  const storeByHeld = new WeakMap<HeldLocks, RsiStore>();

  const rsiDir: RsiDirResolver = async () => {
    const r = await rsiDirReadonly(d.io);
    if (r.kind === 'ok') return r.dir;
    if (r.kind === 'missing') return null;
    throw new RsiLockError('state_dir_unsafe');
  };

  const syncEnv: ApplyEnv = {
    home: d.home,
    homeReal: d.home,
    tmpDir: d.io.tmpDir,
    env: d.env,
    deps: {},
  };
  const acquirers: LockAcquirers = {
    rsi: () => acquireRsiLock(d.io, d.lock ?? {}),
    personal: () => acquirePersonalLock(h, d.lock ?? {}),
    sync: syncLockAcquirer(syncEnv),
  };
  const personalLocksOf = (held: HeldLocks): PersonalLocks => ({
    personal: held.personal,
    ...(held.rsi !== null ? { rsi: held.rsi } : {}),
  });

  const locks = makeCommandLocks(acquirers, {
    async around(set, held, run) {
      if (set.rsi !== null) {
        const dir = await rsiDir();
        if (dir === null || !isLockCap(set.rsi) || !isLockCap(set.personal)) {
          throw new RsiLockError('internal');
        }
        // 真实句柄 + 带 root 的 fs(H1:真实句柄没有 root 的 fs 会被存储核拒绝)
        const store = assembleRsiStore({
          fs: safeStoreFs(d.io, dir),
          rsi: set.rsi,
          personal: set.personal,
          clock: d.storeClock ?? d.now,
          // 水位线之下 replay 的权威事件取回(缺省 = `sealed_unknown_event`):读本次持有的同一份权威记录(`personalRepoPureReader`,持个人锁的纯读:零写入);读不出 / 记录不合规一律抛,不以空集通过
          reconcile: createReconcileSource({
            records: snapshotRecordsPort(personalRepoPureReader(repoDeps, personalLocksOf(held))),
          }),
        });
        storeByHeld.set(held, store);
      }
      return run();
    },
  });

  const sealOf = (store: RsiStore, held: HeldLocks): EntrySeal => ({
    open: async () => {
      const region = await store.seal.open(held.personal);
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
  });

  const constEnv = {
    read: async () => ({
      phase,
      autoLoopEffective: false,
      autoPaused: false,
      marks: { enabled: false, paused: false, policyFp: '', resetGen: 0 },
    }),
  };

  const rollbackDeps = (held: HeldLocks): RollbackDeps => {
    const store = storeByHeld.get(held);
    if (store === undefined) throw new RsiLockError('internal'); // 没有存储核 = 不是 rsi_personal_sync 的持有
    const pl = personalLocksOf(held);
    const auth = personalRepoStore(repoDeps, pl);
    const keyedEffects = legacyKeyedEffects({
      sink: store.sink,
      userVeto: store.userVeto,
      store: auth,
      recorder: layers,
      // D3d(W0-40第 10 条):near 来源的唯一构造点;git 未装配 = 读 unreadable → 含黑名单的批次 deferred(绝不回落 `[]`)
      near: makeNearSourceFor({
        io: d.io,
        home: d.home,
        gitDir: `${h.repoDir}/.git`,
        gitPath: d.gitPath ?? (async () => null),
        gitSpawn:
          d.gitSpawn ??
          (() => {
            throw new RsiLockError('internal');
          }),
      }),
    });
    const revocations = homeRevocationReader(h);
    return {
      store: auth,
      working: {
        list: async () => [],
        put: async () => {
          throw new PortNotWired('working_store');
        },
      },
      revocations,
      audit: keyedAuditSink(keyedEffects),
      effects: { apply: async () => undefined },
      env: constEnv,
      now: d.now,
      locks: { personal: held.personal },
      txns: homeTxnStore(h),
      revoker: homeRevocationWriter(h, () => held.personal.assertHeld()),
      cache: makeCacheCleanup({ io: d.io, rsiDir, locks, revocations, now: d.now }),
      repo: personalRepoRemoval(repoDeps, pl),
      payload: v1PayloadSync(phase),
      keyedEffects,
      recordedSha: recordedShaReader(repoDeps, pl),
      seal: sealOf(store, held),
      ...(d.onRollbackStep !== undefined ? { onStep: d.onRollbackStep } : {}),
    };
  };

  const clearDeps = (held: HeldLocks): ClearDeps => {
    const pl: PersonalLocks = { personal: held.personal };
    return {
      store: personalRepoStore(repoDeps, pl),
      revocations: homeRevocationReader(h),
      locks: { personal: held.personal },
      txns: homeTxnStore(h),
      revoker: homeRevocationWriter(h, () => held.personal.assertHeld()),
      repo: personalRepoRemoval(repoDeps, pl),
      payload: v1PayloadSync(phase),
      now: d.now,
      recordedSha: recordedShaReader(repoDeps, pl),
      phase,
      syncLock: held.syncLock,
      recordedRecords: recordedRecordsReader(repoDeps, pl),
      ...(d.onRollbackStep !== undefined ? { onStep: d.onRollbackStep } : {}),
    };
  };

  // 锁外预读(A 段只读适配器);git 路径未装配 = 恒 invalid
  let recorded: Promise<RecordedReadPort> | undefined;
  const lazyRecorded: RecordedReadPort = (() => {
    const get = (): Promise<RecordedReadPort> =>
      (recorded ??= (async () => {
        const g = d.gitPath === undefined ? null : await d.gitPath();
        return g === null || d.gitSpawn === undefined
          ? unwiredRecordedRead
          : makeGitReadonly({ gitPath: g, gitDir: `${h.repoDir}/.git`, spawn: d.gitSpawn });
      })());
    return {
      readCommit: async (o) => (await get()).readCommit(o),
      listTree: async (o) => (await get()).listTree(o),
      readBlob: async (o) => (await get()).readBlob(o),
    };
  })();
  const src = { home: makeHomeReadPort(d.home), recorded: lazyRecorded };

  const rebase = makeRebasePort({ repo: repoDeps, locks });
  const consumers = consumersFor();
  const consumersPort = consumers !== undefined ? { consumers } : {};

  return {
    locks,
    layers,
    storeOf: (held) => storeByHeld.get(held),
    ports: {
      locks,
      layers,
      ...consumersPort,
      pauseState: makePauseStatePort({ io: d.io, rsiDir, locks }),
      marks: makeEntryMarks({ io: d.io, rsiDir, locks }),
      holds: makeHoldFacts({
        // 直接用保留 absent / invalid / ok 的检视结果:从未建仓(absent)不是「仓库无效」(`rebase.classify()` 会把 absent 折成 invalid,不能复用)
        repoInvalid: async () => (await inspectPersonalRepo(repoDeps)).kind === 'invalid',
        // W0-41:`gate_internal` 的重查 = 闸全局读口的同一份输入(`GateGlobalInputs`)逐项重读;只读,不拿额外锁
        gateProbe: () =>
          probeGateForResume({
            io: d.io,
            now: d.now,
            ...(d.cfg !== undefined ? { cfg: d.cfg } : {}),
            rsiDir,
            // 持锁期内经权威读口(与 worker 的 `pure.readAll` 同一份记录语义;不经 git 路径装配状态):从未建仓 = 没有候选 = `[]`,其余非 ok = 读不出
            records: async () => {
              const held = await assertInsideLocks(locks, false);
              const r = await personalRepoPureReader(repoDeps, personalLocksOf(held)).readAll();
              if (r.kind === 'absent') return [];
              if (r.kind !== 'ok') throw new RsiFailClosedError('internal');
              return r.value;
            },
            atoms: src,
          }),
      }),
      breaker: {
        read: async () => {
          const dir = await rsiDir();
          return dir === null ? null : makeBreakerMarkerReader(dir).read();
        },
      },
      rollbackDeps,
      clearDeps,
      peekRecord: makePeekRecord(src),
      peekRecords: makePeekRecords(src),
      rebase,
      vetoLift: {
        async lift(id, sha) {
          const held = await assertInsideLocks(locks, true);
          const store = storeByHeld.get(held);
          if (store === undefined) throw new RsiLockError('internal');
          return store.userVeto.lift(id, sha, d.now().toISOString());
        },
      },
    },
  };
}
