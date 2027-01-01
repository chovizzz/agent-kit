/**
 * §21 V1 装配块 C1b——worker 个人步(`PersonalStage`)的**生产装配**:真实 I/O 适配器 + 能力表 + 相位注入缝。
 * 照 `assemble-write.ts`:本文件是**唯一**拿真实写出口的装配层;`stage/*` 的纯逻辑经端口工厂注入它。
 *
 * 惰性保证:
 *  - **工厂求值零 IO**(`assembleWorkerStage` 只闭包捕获参数,不读盘、不建目录、不取锁);
 *  - **相位 0 一律不进**:`eligible()` = 相位 ≥ V1a ∧ `RSI_PHASE_REQUIRES` 在**契约导出的** `RSI_PRODUCTION_WIRED_CAPS` 下无缺项(能力缺 = 不进,fail-closed)。
 *    生产调用不传 `phase` / `wired`(缺省取 `BUILT_PHASE` 与契约集合,**没有环境变量旁路**);两个参数只是测试缝,不得被当作生产能力的交付证据;
 *  - 闭包全静态 import,**无动态 `import()` / `require`**;不 import 任何增影响模块(`grantCanary` 所在的 `canary-writer.ts`、`runPersonalStep`、`openPersonalRepo` / `bootstrapRepo`、`stage/growth.ts`、判决槽)。
 * C1b 不装配 `GrowthStage`(缺省 `growth_unwired`);S1 / S2 / 压缩 / 污染扫描(C2)与 D 的端口不存在,故不可能被误调。
 *
 * 状态写:S0 只持 rsi 锁,B2 的 `makePauseStatePort` 要两把锁 + 命令锁上下文,不能用;这里的 `PauseStatePort` 只需 rsi 锁,
 * 走与 worker 自己相同的 `readStateForWrite` + `writeStateFile` + `commitUnderLockWith`(整份合法才写,其它键保留,提交快照清单)。
 */
import * as path from 'node:path';
import { BUILT_PHASE, RsiStateSchema, phaseAtLeast, type RsiState } from '../contracts/rsi.js';
import {
  RSI_ASSEMBLY_CAPS,
  RSI_PRODUCTION_WIRED_CAPS,
  missingPhaseCaps,
  type RsiAssemblyCap,
} from '../contracts/rsi-phase-caps.js';
import type { IoContext } from '../io/paths.js';
import { lstat } from '../io/read-fs.js';
import { removeCanary, muteCanary } from './canary/canary-mute.js';
import { makeBreakerMarkerPort, makeUserMarkerPort } from './canary/pause-marker.js';
import { CANARY_FILES } from './canary/files.js';
import { RsiLockError } from './lock-error.js';
import type { RsiLockDeps, RsiLockHandle } from './lock.js';
import { rsiDirReadonly } from './lock-read.js';
import {
  NO_PAUSE,
  enforceMute,
  type AutoPauseState,
  type BreakerDeps,
  type PauseStatePort,
} from './personal/breaker.js';
import { acquirePersonalLock, type PersonalLockHandle } from './personal/personal-lock.js';
import { personalHome } from './personal/home-state.js';
import { isRsiLockLost } from './personal/stage/errors.js';
import {
  newFallbackTrack,
  planAfterFallback,
  runFallbackOnce,
  type FallbackTrack,
} from './personal/stage/fallback.js';
import { runEnforceLadder, type S0Ports, type S0StateKind } from './personal/stage/ladder.js';
import { createPersonalStage } from './personal/stage/personal-stage.js';
import type { BothRound } from './personal/stage/round.js';
import { makeGrowthStep, readViewBudgetPct } from './assemble-growth.js';
import {
  makeRoundAssembly,
  makeSafetyPort,
  type RoundAssembly,
  type PersonalToolkit,
  type StepsAssemblyDeps,
} from './assemble-personal.js';
import type { FallbackPorts, StateRead } from './personal/stage/ports.js';
import type {
  FallbackCtx,
  FallbackReport,
  PersonalCtx,
  PersonalRound,
  PersonalStage,
} from './personal/stage/types.js';
import { resolveWiredGitPath } from './auto/git-path.js';
import { productionGitSpawn } from './auto/deps.js';
import { readRsiFixed } from './services/attribution.js';
import { commitUnderLockWith } from './services/commit.js';
import { readStateForWrite, writeStateFile } from './services/fixed-write.js';
import { l0Due } from './services/breaker.js';
import { parseRsiStateDoc } from './state.js';
import { RsiFailClosedError, type RsiServiceCtx } from './types.js';
import type {
  PortFallbackCtx,
  PortFallbackReport,
  PortFallbackTrack,
  PortPersonalCtx,
  PortRoundView,
  WorkerPersonalPort,
  WorkerViewPort,
} from './worker-personal-port.js';

// ---------- 能力表 ----------
/**
 * 契约能力表(键 = `RSI_ASSEMBLY_CAPS` 全集)。**只有「生产装配里确实注入了该端口实例」才为真**,且必须与契约导出的 `RSI_PRODUCTION_WIRED_CAPS` 逐项一致(测试核对):
 *  - `worker_safety_skeleton`:P 点 + S0 阶梯 + 兜底协议 + 试锁状态机 + 写适配器 / `gen`(C1b 交付,本装配即其注入);
 *  - `taint_scan`:S1 / S2P / 污染扫描 / 压缩调度的真实现(C2;`makeBothPorts` 注入);
 *  - `gitdir_tight`(D3b):私有仓库 `.git` 0700 的写侧三处收紧点(bootstrap 的 init 之后 / planned+非空目录 / `openPersonalRepo` 体检)与 `git_dir_mode` 结构校验已装配;
 *  - `gitpath_wired`(D3b):命令面生产组装的只读 git 路径缺省 = `resolveWiredGitPath()`(只在 `gitdir_tight` 为真时解析);
 *  - `effects_ledger_write` / `audit_appender` / `audit_compaction`(CAP-B,W0-46 占位):两处生产装配(命令 `assemble-write.ts` / worker `assemble-personal.ts`)的存储核都已注入,
 *    且带 `reconcile`(水位线之下 replay 的权威事件取回 = 同一份权威记录的 `createReconcileSource`);账 / 追加器 / 压缩器真被副作用路径调用,证据见 `test/rsi/capb/capb-wiring.test.ts`;
 *  - `audit_sweep` / `recovery_scan`(CAP-AS,W0-47 占位):worker S1 第 6 步 `auditSweep`(`store/audit-sweep.ts`:权威记录 W 之后的转移条目对账审计文件、缺行按键补追加;保护标记行仍只随终态批次落)已注入 `BothPorts`;
 *    `recovery_scan` = S1 终态效果恢复(`recoverTerminalEffects`)+ 审计派生扫描,二者都被个人轮真调用(证据见 `test/rsi/capas/capas-wiring.test.ts`);
 *  - `ledger_consume_ingest` / `ledger_consume_g4`(CAP-LC,W0-49 占位):digest 生产入口注入冷却端口(读账)、命令装配提供 `consumers`(由这两键推导)、worker G4 读账;证据见 `test/rsi/capl/`;
 *  - `growth_storage_guard` / `seal_stamp_all_producers`(CAP-GS,W0-48 占位):G5 barrier 在可读性之后真读余量(账 / 审计任一达软线 = `store_full`);条目事件日只经封存区域取时,`rsi auto clear` 的无封存取时是唯一白名单例外,证据见 `test/rsi/capgs/`;
 *  - `near_fp_producer`(D3-nf,W0-50 占位):近似指纹算法冻结(阈值 / Unicode 口径 / 碰撞预算入契约),两处装配点的 `makeNearSourceFor` 与 FactsProvider 的 `near` 用同一份冻结常量;
 *    至此 V1a 的必备能力(`RSI_V1A_CAPS`)全部为真,相位 1 的缺口为空;
 *  - `admission_wired` / `agent_version_source` / `pi_canary_variant` / `grant_input_source` / `growth_guard` / `judge_source`(W10b,W0-53 占位):V1b 的必备能力,登记时为假(M3 起 `admission_wired` 为真,M4 起 `grant_input_source` / `growth_guard` / `judge_source` 为真);置真条件见 W0-53(M1 / M2 / M3 各一项,M4 三项);
 *  - `canary_grant_durable` / `shadow_counts_source` / `deployed_residents`(M4 补登):授予能持续、观测与命中计数有生产来源、已有部署时驻留占用算得出;登记时为假,M4b 起后两项为真,M4c 起 `canary_grant_durable` 为真(暂停解除后重授);
 *    相位 ≥ 2 在 V1b 九项齐全前不 eligible。
 */
export const PRODUCTION_CAPABILITY_TABLE: Readonly<Record<RsiAssemblyCap, boolean>> = Object.freeze(
  {
    // CAP-B(W0-46 占位):存储核三件套在两处装配点真接线(`reconcile` 已注入;调用计数验收见 `capb/capb-wiring.test.ts`)
    effects_ledger_write: true,
    audit_appender: true,
    audit_compaction: true,
    worker_safety_skeleton: true,
    // CAP-AS(W0-47 占位):审计派生扫描(S1 第 6 步,`assemble-personal.ts` 的 `auditSweep` 适配器)与恢复扫描(= S1 终态效果恢复 + 审计派生扫描)真接线;调用计数验收见 `capas/capas-wiring.test.ts`
    audit_sweep: true,
    recovery_scan: true,
    taint_scan: true,
    // CAP-GS(W0-48 占位):余量守卫经 G5 barrier 真接线、全产生者盖戳的装配闸 + 组合验收(调用计数见 `store/capgs-wiring.test.ts`)
    growth_storage_guard: true,
    seal_stamp_all_producers: true,
    // CAP-LC(W0-49 占位):digest 冷却端口(`digest-wired.ts` ← `assemble-digest.ts`)与命令侧 `consumers`(`assemble-write.ts` 的 `consumersFor`)已真接线;worker G4 读账由 `assemble-growth.ts` 注入
    ledger_consume_ingest: true,
    ledger_consume_g4: true,
    // D3-nf(W0-50 占位):近似指纹算法已冻结(`NEAR_ALGO.frozen = true`,阈值与 Unicode 口径见契约),两处装配点经 `assemble-near.ts` 注入产生方与能力来源;组合验收见 `d3nf/near-freeze-e2e.test.ts`
    near_fp_producer: true,
    gitdir_tight: true,
    gitpath_wired: true,
    // D3a:purge 改写端口由 `assemble-purge.ts` 经 `worker-entry.ts`(后台 worker 续做点)与 `purge.ts` 的 `subcommand`(前台命令)注入;`test/rsi/purge-personal/inject.test.ts` 钉住注入点
    purge_personal_rewrite: true,
    // D3d(W0-40第 7 条):各在注入它的提交里置真
    // 由 `assemble-growth.ts` 注入:FactsProvider 生产读适配器(`StepDeps.facts`)/ `FpKeyPort`(S3 步首 `ensure`、`read()` 进指纹)/ 真 `CreationExtra`(`readers.extra`)
    facts_provider_complete: true,
    fp_key: true,
    creation_ready_real: true,
    // W10b M3(W0-53 占位):`assemble-growth.ts` 的准入子步真调用 `stepAdmission`,pass 由 `growth/admission-mint.ts` 铸出;端到端证据 `w10b-m3/admission-e2e.test.ts`
    admission_wired: true,
    // W10b M0(W0-53 占位):其余两项等真机实测,不影响相位 1
    agent_version_source: false,
    pi_canary_variant: false,
    // W10b M4(W0-53 占位):三项的证据都在 `w10b-m4/grant-e2e.test.ts`(`assembleWorkerStage` + 真 `runWorker`,相位 2,跑到一次真实授予)
    grant_input_source: true,
    growth_guard: true,
    judge_source: true,
    // W10b M4c(W0-53 占位):健康轮不静音,暂停解除后重授;证据 `w10b-m4/grant-e2e.test.ts` 的 e2e_pause_regrant 与 `regrant-step` / `regrant-e2e` 两个文件
    canary_grant_durable: true,
    // W10b M4b(W0-53 占位):证据在 `w10b-m4/shadow-e2e.test.ts` 与 `grant-e2e.test.ts` 的 e2e_second_candidate(同一生产装配入口)
    shadow_counts_source: true,
    deployed_residents: true,
  },
);

/** 由契约能力表读出「已注入」的键集合(测试把它与契约导出的 `RSI_PRODUCTION_WIRED_CAPS` 逐项核对) */
export function wiredFromTable(
  table: Readonly<Record<RsiAssemblyCap, boolean>> = PRODUCTION_CAPABILITY_TABLE,
): ReadonlySet<RsiAssemblyCap> {
  return new Set(RSI_ASSEMBLY_CAPS.filter((k) => table[k] === true));
}

// ---------- 适配器 ----------
/** 受限只读 git 的生产出口(个人步与状态视图共用一份) */
const PRODUCTION_GIT = Object.freeze({
  path: () => resolveWiredGitPath(),
  spawn: productionGitSpawn,
});

/** 状态视图(`assemble-view.ts`)的配额占用读口;增长装配根只许由本文件引入,所以在这里绑定生产的 git 出口 */
export const viewBudgetPct = (
  d: Pick<Parameters<typeof readViewBudgetPct>[0], 'cfg' | 'home' | 'gitDir'>,
  records: Parameters<typeof readViewBudgetPct>[1],
): Promise<number | null> =>
  readViewBudgetPct(
    { ...d, gitPath: PRODUCTION_GIT.path, gitSpawn: PRODUCTION_GIT.spawn },
    records,
  );

export interface AssembleWorkerDeps {
  /** **测试缝**:相位(缺省 `BUILT_PHASE`;生产不传) */
  readonly phase?: number;
  /** **测试缝**:已注入的能力集合(缺省契约导出的 `RSI_PRODUCTION_WIRED_CAPS`;生产不传) */
  readonly wired?: ReadonlySet<string>;
  /** 个人锁取锁依赖(测试缝:存活判据 / 时钟) */
  readonly lock?: RsiLockDeps;
}

async function rsiDirOf(io: IoContext): Promise<string | null> {
  const r = await rsiDirReadonly(io);
  if (r.kind === 'ok') return r.dir;
  if (r.kind === 'missing') return null;
  throw new RsiLockError('state_dir_unsafe');
}

/** 取 worker 传入的真实 rsi 锁句柄(`HeldRsi` 只声明了 nonce / assertHeld;写 state / 清单要完整句柄):不是完整句柄 = fail-closed */
function fullRsiHandle(lock: PersonalCtx['lock']): RsiLockHandle {
  const h = lock as Partial<RsiLockHandle>;
  if (typeof h.path !== 'string' || typeof h.release !== 'function') {
    throw new RsiFailClosedError('internal');
  }
  return lock as RsiLockHandle;
}

const isPaused = (s: RsiState): boolean => {
  const ap = s.auto_pause;
  return ap !== undefined && (ap.reasons.length > 0 || ap.diverged || ap.owner_changed);
};

async function readStateKind(io: IoContext): Promise<S0StateKind> {
  let r;
  try {
    r = await readRsiFixed(io, 'state.json');
  } catch {
    return 'unreadable';
  }
  if (r.kind === 'missing') return 'missing';
  const doc = parseRsiStateDoc(r.bytes);
  return doc.kind === 'ok' ? 'valid' : 'schema';
}

/** 只需 rsi 锁的 `PauseStatePort`(S0 用) */
function rsiOnlyPauseState(sctx: RsiServiceCtx, lock: PersonalCtx['lock']): PauseStatePort {
  return {
    async read(): Promise<AutoPauseState> {
      const r = await readRsiFixed(sctx.io, 'state.json');
      if (r.kind === 'missing') return NO_PAUSE;
      const doc = parseRsiStateDoc(r.bytes);
      if (doc.kind !== 'ok') throw new RsiFailClosedError('state_invalid');
      const ap = doc.state.auto_pause;
      if (ap === undefined) return NO_PAUSE;
      return {
        reasons: [...ap.reasons],
        diverged: ap.diverged,
        owner_changed: ap.owner_changed,
        ...(ap.released_marker_id !== undefined
          ? { released_marker_id: ap.released_marker_id }
          : {}),
      };
    },
    async write(s: AutoPauseState): Promise<void> {
      const handle = fullRsiHandle(lock);
      const prev = await readStateForWrite(sctx.io); // 整份不合规 → 抛 state_invalid;不写、不覆盖
      if (prev.prev === null) throw new RsiFailClosedError('state_invalid'); // 绝不凭空创建
      const next = RsiStateSchema.parse({
        ...prev.prev,
        auto_pause: {
          reasons: [...s.reasons],
          diverged: s.diverged,
          owner_changed: s.owner_changed,
          ...(s.released_marker_id !== undefined
            ? { released_marker_id: s.released_marker_id }
            : {}),
        },
      });
      await writeStateFile(sctx, handle, next, prev.rawConfirm);
      await commitUnderLockWith(sctx, handle, { trigger: 'poke' });
    },
  };
}

interface Rsi {
  readonly sctx: RsiServiceCtx;
  readonly lock: PersonalCtx['lock'];
  readonly now: () => Date;
}

async function withDir<T>(io: IoContext, f: (dir: string) => Promise<T>): Promise<T> {
  const dir = await rsiDirOf(io);
  if (dir === null) throw new RsiLockError('state_dir_unsafe');
  return f(dir);
}

/**
 * S0 与阶梯共用的 B 标记端口:目录先解析 / 校验,rsi 锁复核由写点守卫在**实际创建 / unlink 之前**做(删除在回读之后);失锁 = 零写入。
 * `assertHeld` 不是 fencing,这里只保证最后一次复核与写之间没有额外的异步文件操作
 */
function guardedBreakerMarker(c: Rsi): BreakerDeps['marker']['breaker'] {
  const io = c.sctx.io;
  const port = (d: string) =>
    makeBreakerMarkerPort(io, d, c.now, undefined, () => c.lock.assertHeld());
  return {
    ensure: (reason) => withDir(io, (d) => port(d).ensure(reason)),
    read: () => withDir(io, (d) => port(d).read()),
    remove: () => withDir(io, (d) => port(d).remove()),
  };
}

function breakerDeps(c: Rsi, phase: number): BreakerDeps {
  const io = c.sctx.io;
  return {
    state: rsiOnlyPauseState(c.sctx, c.lock),
    canary: {
      mute: () => withDir(io, (rsiDir) => muteCanary({ io, rsiDir, locks: { rsi: c.lock } })),
    },
    marker: {
      breaker: guardedBreakerMarker(c),
      user: { exists: () => withDir(io, (d) => makeUserMarkerPort(io, d, c.now).exists()) },
    },
    phase,
  };
}

/** S0 / 兜底共用的阶梯写端口(显式字段构造) */
function ladderPorts(
  c: Rsi,
): Pick<FallbackPorts, 'muteCanary' | 'removeCanary' | 'ensureBreakerMarker' | 'assertHeld'> {
  const io = c.sctx.io;
  return {
    muteCanary: () => withDir(io, (rsiDir) => muteCanary({ io, rsiDir, locks: { rsi: c.lock } })),
    removeCanary: async () => {
      await withDir(io, (rsiDir) => removeCanary({ io, rsiDir, locks: { rsi: c.lock } }));
      return true;
    },
    ensureBreakerMarker: (cause) => {
      void cause;
      return guardedBreakerMarker(c).ensure('gate_internal');
    },
    assertHeld: () => c.lock.assertHeld(),
  };
}

async function lstatExists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
}

function fallbackPortsFor(ctx: FallbackCtx): FallbackPorts {
  const c: Rsi = { sctx: ctx.sctx, lock: ctx.lock, now: ctx.now };
  const io = ctx.sctx.io;
  return {
    async readStateRaw(): Promise<StateRead> {
      let r;
      try {
        r = await readRsiFixed(io, 'state.json');
      } catch {
        return { kind: 'unreadable' };
      }
      if (r.kind === 'missing') return { kind: 'ok', paused: false };
      const doc = parseRsiStateDoc(r.bytes);
      return doc.kind === 'ok' ? { kind: 'ok', paused: isPaused(doc.state) } : { kind: 'invalid' };
    },
    markers: () =>
      withDir(io, async (d) => ({
        B: await lstatExists(path.join(d, CANARY_FILES.pauseBreaker)),
        U: await lstatExists(path.join(d, CANARY_FILES.pause)),
      })),
    ...ladderPorts(c),
  };
}

/** 读盘上的两个标志(`PersonalRound.flags`);读不出 = `null`(按未知处理,不臆测) */
async function readFlags(
  io: IoContext,
): Promise<{ diverged: boolean; owner_changed: boolean } | null> {
  try {
    const r = await readRsiFixed(io, 'state.json');
    if (r.kind === 'missing') return { diverged: false, owner_changed: false };
    const doc = parseRsiStateDoc(r.bytes);
    if (doc.kind !== 'ok') return null;
    const ap = doc.state.auto_pause;
    return { diverged: ap?.diverged ?? false, owner_changed: ap?.owner_changed ?? false };
  } catch {
    return null;
  }
}

export function assembleWorkerStage(d: AssembleWorkerDeps = {}): PersonalStage {
  const phase = d.phase ?? BUILT_PHASE;
  const wired = d.wired ?? RSI_PRODUCTION_WIRED_CAPS;
  /** 本轮取到的原始个人锁句柄(个人步端口要真实 `LockCap`;`HeldPersonal` 包装不外泄) */
  const rawPersonal: { current: PersonalLockHandle | null } = { current: null };
  const toolkit: PersonalToolkit = {
    breakerDeps: (c, ph) => breakerDeps(c, ph),
    ladderPorts: (c) => ladderPorts(c),
    enforce: (c, ph) =>
      runEnforceLadder({
        ...ladderPorts(c),
        enforceFull: () => enforceMute(breakerDeps(c, ph)),
        stateKind: () => readStateKind(c.sctx.io),
      }),
  };
  const sd: StepsAssemblyDeps = {
    phase,
    toolkit,
    rawPersonal: () => rawPersonal.current,
    // D3d:near 来源的受限只读 git(生产缺省;`resolveWiredGitPath` 只在 `gitdir_tight` 为真时解析)
    git: PRODUCTION_GIT,
  };
  /** 回合 → 该回合的装配产物(`both` 登记,S3 取用) */
  const assemblies = new WeakMap<BothRound, RoundAssembly>();
  return createPersonalStage({
    steps: {
      both: (ctx, round, budget) => {
        const ra = makeRoundAssembly(ctx, round, budget, sd);
        assemblies.set(round, ra);
        return ra.ports;
      },
      growth: makeGrowthStep({ phase, wired, sd, assemblies }),
      rsiOnly: (ctx, round) =>
        makeSafetyPort({ sctx: ctx.sctx, lock: ctx.lock, now: ctx.now }, sd, round),
      flags: (ctx) => readFlags(ctx.sctx.io),
    },
    eligible: () => phaseAtLeast('V1a', phase) && missingPhaseCaps(phase, wired).length === 0,
    s0Ports(ctx: PersonalCtx): S0Ports {
      const c: Rsi = { sctx: ctx.sctx, lock: ctx.lock, now: ctx.now };
      const bd = breakerDeps(c, phase);
      return {
        ...ladderPorts(c),
        enforceFull: () => enforceMute(bd),
        stateKind: () => readStateKind(ctx.sctx.io),
      };
    },
    fallbackPorts: fallbackPortsFor,
    acquirePersonal(ctx: PersonalCtx) {
      return async () => {
        rawPersonal.current = null;
        const home = ctx.sctx.io.hostEnv['HOME'];
        if (home === undefined || !path.isAbsolute(home)) throw new RsiLockError('internal');
        const h = await acquirePersonalLock(personalHome(ctx.sctx.io, home), d.lock ?? {});
        rawPersonal.current = h;
        return h;
      };
    },
    async l0DueNow(ctx: PersonalCtx): Promise<boolean> {
      const r = await readStateForWrite(ctx.sctx.io);
      return l0Due(r.prev, ctx.nowMs());
    },
  });
}

// ---------- 依赖倒置的装配点:真实个人步 + 真实兜底协调器 → worker 的叶子端口 ----------
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type MustBeTrue<T extends true> = T;
/**
 * 编译期断言:叶子端口里的结构化视图与 C1a 冻结类型不得漂移(任一边改了,这里就编译失败)。
 * 口径:FallbackTrack / FallbackReport 是**双向等价**;ctx 与 round 是**方向性兼容**(worker 交出的 ctx 能当真实 ctx 用、真实回合能被 worker 的只读视图读),
 * 不是整类型镜像——端口只描述 worker 读写的最小字段(ISP);round 视图里的 `growth.code` 是宽的 string,worker 只比较 `personal_busy` / `personal_fault` 两个字面量。
 */
export type PortDriftChecks = [
  MustBeTrue<Same<FallbackTrack, PortFallbackTrack>>,
  MustBeTrue<Same<FallbackReport, PortFallbackReport>>,
  /** worker 交给个人步的 ctx 必须能当真实 ctx 用 */
  MustBeTrue<[PortPersonalCtx] extends [PersonalCtx] ? true : false>,
  MustBeTrue<[PortFallbackCtx] extends [FallbackCtx] ? true : false>,
  /** 真实回合必须能被 worker 的只读视图读 */
  MustBeTrue<[PersonalRound] extends [PortRoundView] ? true : false>,
];

/** 把个人步与真实协调器装成 worker 的 `personal` 注入物(`worker-entry.ts` 与测试共用;类型兼容由赋值检查保证) */
export function bindWorkerPersonal(
  stage: PersonalStage,
  view?: WorkerViewPort,
): WorkerPersonalPort {
  return {
    stage,
    ...(view !== undefined ? { view } : {}),
    runtime: {
      newTrack: newFallbackTrack,
      runFallbackOnce,
      planAfterFallback,
      isLockLost: isRsiLockLost,
    },
  };
}
