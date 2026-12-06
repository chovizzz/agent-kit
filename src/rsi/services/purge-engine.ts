/**
 * purge 阶段机(R20-3.8.4;R20-A2 B5 方案 §6.1 / §6.2 / §0.5 R1 / R5;B5c 实装;tick 也调它)。
 *
 * `resumePurgeUnderLock` 按 journal `mode` 分派:`'purge'` → 五阶段 `planned → tainted → signals_rewritten → indexed → done`;
 * `'salvage'` → 三阶段 `planned → tainted → done`(Q-A:journal 不合规时的可重入出路)。两者 `phase === 'done'` 都**只** `commitUnderLock` 加删 journal(R5):
 * 不重写月文件、不碰 cursor / 索引 / counts,所以续做第二遍、以及 journal 已删之后再续做都零写入。
 *
 * 每阶段幂等,每个写点之前 `assertHeld`(经 `Writer.op`;月文件重写经 {@link monthGate},同样是「钩子 → `assertHeld`」):
 *  - tainted:`taintNewlyExcludedWith({source:'purge', journal})`(只读 journal 里**已记下**的目标,不重新推导)+ `resumeTaintWith`(补已有标记但没清完的目录);
 *  - signals_rewritten:信号库与会话计数的**全部**月文件逐个 `rewriteMonthFileWithout`(只重写,永不删;没命中的文件不动);
 *  - indexed:cursor 删 `project_key ∈ K` 的条目(有变化才写)→ 索引删 K 的条目(generation + 1;索引无效 / 缺失不动,留给 rebuild)→ counts 四段全量重算;
 *  - done:`commitUnderLock`(日志 + 快照清单,**最后一步**)→ journal 写 `done` → 删 journal。journal 不在清单名字白名单里,所以它在 commit 之后写 / 删合规。
 * 每个阶段结束、写 journal 之前调 `deps.beforeWrite(stage)`(故障注入点)。续做一律以 journal 记下的集合为准:**不**从信号库重推(信号可能已删)。
 *
 * salvage 残余(如实写明):invalid journal 的 K 不可知,salvage 只 taint + 刷新 staged + 提交,**不清** cursor / 索引里 K 的条目,`counts.per_key` 也保留已删 key 的计数
 * (如果被 salvage 的那次 purge 已经删了信号);靠下一次 L0 提交的全量重算与下一次 `purge --excluded`(索引里的 key 仍判 X)自愈。S1 的目标集合是列目录那一刻的快照,
 * 列目录与写 journal 之间新建的暂存目录不在其内,由下一次 purge 兜底。
 * 已知残余(如实写明):汇总计数只反映**本次调用**做了什么(续做时已完成的阶段计 0);崩在 commit 之后、journal 写 `done` 之前,重跑会多追加一行日志。
 */
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import {
  PersonalPurgeRecordSchema,
  RSI_PURGE_PHASES,
  type PersonalPurgeRecord,
  type RsiCursor,
  type RsiPurgeJournal,
} from '../../contracts/rsi.js';
import type { Redactor } from '../../contracts/redact.js';
import { canonicalJson } from '../../io/canonical-json.js';
import { lstat } from '../../io/read-fs.js';
import { remove } from '../../io/safe-fs.js';
import { projectKeyOf, listMonthFiles } from '../../signals/store-scan.js';
import { rewriteMonthFileWithout } from '../../signals/store-rewrite.js';
import type { WriteGate } from '../../signals/state-store.js';
import { mapWriteError, readCursorDoc } from '../l0/commit.js';
import { buildRedactor } from '../l0/run.js';
import type { RsiLockHandle } from '../lock.js';
import { PERSONAL_REPO_REL } from '../personal/home-paths.js';
import { RsiFailClosedError, type RsiServiceCtx } from '../types.js';
import { readIndex } from './attribution.js';
import { commitUnderLockWith } from './commit.js';
import { writeCursorFile, writeIndexFile } from './fixed-write.js';
import { refreshStagedUnderLock, writeAllCountsUnderLock } from './projections.js';
import {
  personalSettled,
  readPurgeJournal,
  removePurgeJournal,
  writePurgeJournal,
  writePurgeTransition,
} from './purge-journal.js';
import type { PurgeTargets } from './purge-plan.js';
import { listStaging, type ServiceHooks } from './staging.js';
import { assertNoPurgeInProgress, resumeTaintWith, taintNewlyExcludedWith } from './taint.js';

// ---------------------------------------------------------------------------
// 私有仓库改写端口(W0-33;只有类型,**不 import 任何 git / home-fs 代码**——worker.ts / tick.ts 的闭包经本文件到达)
// ---------------------------------------------------------------------------
/**
 * `stay` 的原因码。分两类(calling 语义不同,见 {@link PurgeStay}):
 *  - 暂态:引擎**返回**(`PurgeResult.personal`),不抛、不熔断,journal 原样,下一轮再续;
 *  - 需人处置:抛 {@link PurgeStayError}(`purge_incomplete`,后台按 safety 熔断,前台 exit 3 并附 hint)。
 * 联合是冻结签名:新增码要走契约变更,不得把新情形并进已有码。
 */
export const PURGE_TRANSIENT_STAY_CODES = Object.freeze([
  'lock_busy',
  'rollback_pending',
  'personal_busy',
  'personal_unwired',
] as const);
export const PURGE_HUMAN_STAY_CODES = Object.freeze([
  'diverged_after_rewrite',
  'extra_refs',
  'history_not_linear',
  'history_unclassifiable',
  'history_unstable',
  'gc_incomplete',
  'frozen_set_too_large',
  'journal_recovery_diverged',
  'personal_probe_failed',
  'owner_changed',
  'worktree_conflict',
  // D3a 追加(openPersonalRepo 的结果必须全部有归宿;落进「问题」):
  'personal_repo_invalid',
  'personal_repo_diverged',
  'personal_record_invalid',
] as const);
export type PurgeTransientStayCode = (typeof PURGE_TRANSIENT_STAY_CODES)[number];
export type PurgeHumanStayCode = (typeof PURGE_HUMAN_STAY_CODES)[number];
export type PurgeStayCode = PurgeTransientStayCode | PurgeHumanStayCode;
export const isTransientStay = (c: PurgeStayCode): c is PurgeTransientStayCode =>
  (PURGE_TRANSIENT_STAY_CODES as readonly string[]).includes(c);

/** `hint` 只许是**固定文案**(不含路径 / id / 内容):它会原样进 stderr */
export interface PurgeStay {
  readonly kind: 'stay';
  readonly code: PurgeStayCode;
  readonly hint: string;
}

/** 端口的一次推进:至多一条状态边,或停留 */
export type PersonalAdvance = { kind: 'edge'; next: PersonalPurgeRecord } | PurgeStay;

/**
 * 私有仓库改写端口(窄端口;引擎是 journal 的**唯一**写者,端口不拿持久化回调,不读 / 写 purge journal)。
 *  - `probe`:只读探测(不拿锁、不 spawn git):私有仓库是否存在;
 *  - `advance`:从**已持久化**的 `record`(`null` = pending)出发执行**一条边**的动作并返回目标记录;动作必须幂等(重入同一 `record` 得同一 `next`);
 *    内部顺序:先 tryAcquire personal 锁(失败 → `stay{lock_busy}`,零写入)→ 持锁后才打开仓库 → 复核本边前置(真实 ref / 树 / owner,不信 journal 自述)→ 动作 → finally 放锁。
 * 引擎循环:`edge` → `writePurgeTransition`(先持久化)→ 再 `advance`;直到 `record.state ∈ {cleaned, absent}` 或 `stay`。
 */
export interface PersonalPurgePort {
  probe(): Promise<'absent' | 'present' | 'unreadable'>;
  advance(a: {
    held: { rsi: RsiLockHandle };
    record: PersonalPurgeRecord | null;
    taintRuns: readonly string[];
    /** 本次 purge 的操作 id(引擎由 journal 派生,同一 journal 恒定):`pending → frozen` 与 `absent` 记录用 */
    opId: string;
    /** 盘上 journal 的 `personal` 是否仍等于入参 `record`(`beforeRefUpdate` 的「计划未被替换」复核;端口自己不读 journal) */
    recheck(): Promise<boolean>;
  }): Promise<PersonalAdvance>;
}

/** 部署组装处给的端口工厂:每次运行按**锁内最新**的服务上下文(配置 / 仓库根)现造,不缓存跨轮状态 */
export type PersonalPurgePortFactory = (sctx: RsiServiceCtx) => PersonalPurgePort;

/** 需人处置类 `stay`:`purge_incomplete`(契约 R20-3.8.5 原义:无法完成的 journal;后台 safety 熔断,前台 exit 3 附 hint) */
export class PurgeStayError extends RsiFailClosedError {
  constructor(readonly stay: PurgeStay) {
    super('purge_incomplete');
  }
}

/** 测试缝:`hooks.point` 同其它服务;`beforeWrite` 在每个阶段结束、写 journal 之前调用(故障注入点) */
export interface PurgeDeps {
  hooks?: ServiceHooks;
  beforeWrite?: (stage: string) => Promise<void> | void;
  /**
   * 私有仓库改写端口(部署组装处注入)。缺省 = 纯 fs 探测:无私有仓库 → 当 `absent` 通过;有仓库而无端口 → 暂态 `stay{personal_unwired}`(不跳过、不进 `signals_rewritten`)。
   * 必注入清单:worker 续做点与 `rsi purge` 命令;`tick` 明确排除(测试 `purge_callers_inject_personal_port` 钉住)。
   */
  personal?: PersonalPurgePort;
}

export interface PurgeResult {
  keys: number;
  signalsRemoved: number;
  sessionRowsRemoved: number;
  cursorRemoved: number;
  indexRemoved: number;
  runsTainted: number;
  promotesTainted: number;
  /** 仅暂态 `stay` 时存在:私有仓库改写尚未完成,本次调用停在 `personal` 步(journal 原样,后续阶段未执行);完成时**没有**该键 */
  personal?: PurgeStay;
}

export interface SalvageResult {
  runsTainted: number;
  promotesTainted: number;
}

type PurgeJournal = Extract<RsiPurgeJournal, { mode: 'purge' }>;
type SalvageJournal = Extract<RsiPurgeJournal, { mode: 'salvage' }>;
type PurgePhase = (typeof RSI_PURGE_PHASES)[number];

const nowOf = (ctx: RsiServiceCtx): Date => (ctx.now ?? ((): Date => new Date()))();
const rank = (p: PurgePhase): number => RSI_PURGE_PHASES.indexOf(p);

/** 月文件重写的写点闸:测试钩子(`before:month:<相对 .state 的路径>:<op>`)→ `assertHeld`;钩子抛错 = 该写点之后零写入 */
function monthGate(ctx: RsiServiceCtx, lock: RsiLockHandle, hooks: ServiceHooks): WriteGate {
  return async (op, p) => {
    await hooks.point?.(`before:month:${path.relative(ctx.io.stateDir, p)}:${op}`);
    await lock.assertHeld();
  };
}

/**
 * R20-3.8.3 / R20-16.12 ③:purge 删除整个 `.state/rsi/digests/`(槽位文件、预留、槽位锁一并,让所有未过期的 digest 作废;幂等,不在场则什么也不做)。
 * 持 `rsi/lock`(调用方保证)。`digests/` 是符号链接 / 不是目录 → fail-closed `state_dir_unsafe`(不跟随、不删)。持槽位锁的 digest 进程之后的
 * `assertHeld()` 会发现锁文件不在而失败(`lock_lost`),不会再发布——这是撤销的预期效果。
 */
async function purgeDigests(
  ctx: RsiServiceCtx,
  lock: RsiLockHandle,
  hooks: ServiceHooks,
): Promise<void> {
  const dir = path.join(ctx.io.stateDir, 'rsi', 'digests');
  try {
    const st = await lstat(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new RsiFailClosedError('state_dir_unsafe');
  } catch (e) {
    if (e instanceof RsiFailClosedError) throw e;
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new RsiFailClosedError('state_dir_unsafe');
  }
  await hooks.point?.('before:digests:remove');
  await lock.assertHeld();
  try {
    await remove(ctx.io, dir);
  } catch {
    throw new RsiFailClosedError('write_denied');
  }
}

async function rewriteStores(
  ctx: RsiServiceCtx,
  lock: RsiLockHandle,
  kset: ReadonlySet<string>,
  hooks: ServiceHooks,
): Promise<{ signals: number; sessions: number }> {
  const gate = monthGate(ctx, lock, hooks);
  const out = { signals: 0, sessions: 0 };
  try {
    for (const kind of ['signals', 'sessions'] as const) {
      for (const file of await listMonthFiles(ctx.io, kind)) {
        const r = await rewriteMonthFileWithout(ctx.io, file, kset, projectKeyOf, gate);
        if (r !== 'unchanged') out[kind] += r.removed;
      }
    }
  } catch (e) {
    return mapWriteError(e);
  }
  return out;
}

/** cursor 删 K 的条目,返回删掉的个数(没有变化不写) */
async function pruneCursor(
  ctx: RsiServiceCtx,
  lock: RsiLockHandle,
  kset: ReadonlySet<string>,
  hooks: ServiceHooks,
): Promise<number> {
  const cursor = await readCursorDoc(ctx.io);
  if (cursor === null) return 0;
  const keep: RsiCursor['files'] = {};
  let removed = 0;
  for (const [ref, f] of Object.entries(cursor.files)) {
    if (f.project_key !== null && kset.has(f.project_key)) removed++;
    else keep[ref] = f;
  }
  if (removed > 0) await writeCursorFile(ctx, lock, { ...cursor, files: keep }, hooks);
  return removed;
}

/** 索引删 K 的条目(generation + 1),返回删掉的个数;索引缺失 / 无效不动(留给 `projects --rebuild-index`) */
async function pruneIndex(
  ctx: RsiServiceCtx,
  lock: RsiLockHandle,
  kset: ReadonlySet<string>,
  hooks: ServiceHooks,
): Promise<number> {
  const idx = await readIndex(ctx.io);
  if (idx.kind !== 'ok') return 0;
  const entries = idx.index.entries.filter((e) => !kset.has(e.key));
  const removed = idx.index.entries.length - entries.length;
  if (removed > 0) {
    await writeIndexFile(
      ctx,
      lock,
      { ...idx.index, generation: idx.index.generation + 1, entries },
      hooks,
    );
  }
  return removed;
}

async function tainted(
  ctx: RsiServiceCtx,
  lock: RsiLockHandle,
  journal: RsiPurgeJournal,
  hooks: ServiceHooks,
): Promise<{ runs: number; promotes: number }> {
  const t = await taintNewlyExcludedWith(ctx, lock, { source: 'purge', journal }, hooks);
  const r = await resumeTaintWith(ctx, lock, hooks);
  return { runs: t.runsMarked + r.runsCompleted, promotes: t.promotesMarked + r.promotesCompleted };
}

const MAX_PERSONAL_EDGES = 32;

/** 本次 purge 的操作 id:由 journal 的 `created_at` / `keys` / `taint_targets` 派生(同一 journal 恒定;新 purge 的 journal 不同) */
const opIdOf = (j: PurgeJournal): string =>
  createHash('sha256')
    .update(['purge_op', j.created_at, ...j.keys, '|', ...j.taint_targets.runs].join('\n'), 'utf8')
    .digest('hex')
    .slice(0, 16);

const DEFAULT_UNWIRED: PurgeStay = Object.freeze({
  kind: 'stay',
  code: 'personal_unwired',
  hint: '私有仓库存在,本入口未装配改写端口;由后台 worker 或 rsi purge --resume 完成',
});
const PROBE_FAILED: PurgeStay = Object.freeze({
  kind: 'stay',
  code: 'personal_probe_failed',
  hint: '私有仓库状态无法确认(目录不可读);修复权限或路径后重试 rsi purge --resume',
});
const RECORD_INVALID: PurgeStay = Object.freeze({
  kind: 'stay',
  code: 'personal_record_invalid',
  hint: '私有仓库改写端口返回了不合规的记录;journal 原样保留,不再前进',
});
const UNSTABLE: PurgeStay = Object.freeze({
  kind: 'stay',
  code: 'history_unstable',
  hint: '私有仓库历史在改写期间持续变化;停止写入后重试 rsi purge --resume',
});

/** 缺省探测:纯 fs(`lstat <repoDir>/.git`;不 spawn git)。仅 `ENOENT` 判 `absent`,其它错误 fail-closed */
async function defaultProbe(ctx: RsiServiceCtx): Promise<'absent' | 'present' | 'unreadable'> {
  const home = ctx.io.hostEnv['HOME'];
  if (typeof home !== 'string' || !path.isAbsolute(home)) return 'unreadable';
  try {
    await lstat(path.join(home, ...PERSONAL_REPO_REL.split('/'), '.git'));
    return 'present';
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unreadable';
  }
}

/**
 * 私有仓库改写步(`tainted` 之后、`signals_rewritten` 之前):按端口逐边推进,**先持久化后动作**(每条边经 `writePurgeTransition` 落盘,再进入下一次 `advance`)。
 * 无私有仓库 → 不写任何东西(b5 既有用例零变化);已 `cleaned | absent` → 直接放行。
 */
async function personalStep(
  ctx: RsiServiceCtx,
  lock: RsiLockHandle,
  start: PurgeJournal,
  deps: PurgeDeps,
  hooks: ServiceHooks,
): Promise<{ j: PurgeJournal; stay: PurgeStay | null }> {
  let j = start;
  if (personalSettled(j.personal)) return { j, stay: null };
  const port = deps.personal;
  const probe = port !== undefined ? await port.probe() : await defaultProbe(ctx);
  if (probe === 'unreadable') return { j, stay: PROBE_FAILED };
  if (probe === 'absent' && j.personal === undefined) return { j, stay: null };
  if (port === undefined) return { j, stay: DEFAULT_UNWIRED };
  for (let i = 0; i < MAX_PERSONAL_EDGES; i++) {
    await lock.assertHeld();
    const at = j;
    const r = await port.advance({
      held: { rsi: lock },
      record: at.personal ?? null,
      taintRuns: at.taint_targets.runs,
      opId: opIdOf(at),
      recheck: async () => {
        const cur = await readPurgeJournal(ctx.io);
        return (
          cur.state === 'present' &&
          cur.journal.mode === 'purge' &&
          canonicalJson(cur.journal) === canonicalJson(at) // 整份计划(阶段 / keys / taint 目标 / personal)都仍是进入这条边时的那份
        );
      },
    });
    if (r.kind === 'stay') return { j, stay: r };
    // 跨信任边界:端口返回值先过 strict schema(失败 = 不信,journal 原样)
    const parsed = PersonalPurgeRecordSchema.safeParse(r.next);
    if (!parsed.success) return { j, stay: RECORD_INVALID };
    const nj: PurgeJournal = { ...j, personal: parsed.data };
    await deps.beforeWrite?.(`personal_${parsed.data.state}`);
    await writePurgeTransition(ctx, lock, j, nj, hooks);
    j = nj;
    if (personalSettled(j.personal)) return { j, stay: null };
  }
  return { j, stay: UNSTABLE };
}

async function advancePurge(
  ctx: RsiServiceCtx,
  lock: RsiLockHandle,
  start: PurgeJournal,
  deps: PurgeDeps,
  redactor?: Pick<Redactor, 'pass2'>,
): Promise<PurgeResult> {
  const hooks = deps.hooks ?? {};
  let j = start;
  const res: PurgeResult = {
    keys: j.keys.length,
    signalsRemoved: 0,
    sessionRowsRemoved: 0,
    cursorRemoved: 0,
    indexRemoved: 0,
    runsTainted: 0,
    promotesTainted: 0,
  };
  const kset = new Set(j.keys);
  // 普通阶段推进走受检入口(转换表 + `stale_prev`);直接 `writePurgeJournal` 只留给初始化 / salvage / 旧 journal 兼容
  const setPhase = async (next: PurgePhase): Promise<void> => {
    await deps.beforeWrite?.(next);
    const prev = j;
    j = { ...j, phase: next };
    await writePurgeTransition(ctx, lock, prev, j, hooks);
  };
  // done:不重做任何前序阶段(R5)
  if (rank(j.phase) < rank('tainted')) {
    const t = await tainted(ctx, lock, j, hooks);
    res.runsTainted = t.runs;
    res.promotesTainted = t.promotes;
    await setPhase('tainted');
  }
  if (j.phase !== 'done') {
    // W0-33 第 1 条:续做判据看 `personal.state`,不看阶段下标(无 `personal` 键的旧 journal 在 `done` 前补跑)
    const p = await personalStep(ctx, lock, j, deps, hooks);
    j = p.j;
    if (p.stay !== null) {
      // 外层仅 `cleaned | absent` 可进入后续阶段(被阻时信号删除也停住)
      if (!isTransientStay(p.stay.code)) throw new PurgeStayError(p.stay);
      return { ...res, personal: p.stay };
    }
    if (j.personal !== undefined && rank(j.phase) < rank('personal_rewritten')) {
      await deps.beforeWrite?.('personal_rewritten');
      const nj: PurgeJournal = { ...j, phase: 'personal_rewritten' };
      await writePurgeTransition(ctx, lock, j, nj, hooks);
      j = nj;
    }
  }
  if (rank(j.phase) < rank('signals_rewritten')) {
    const s = await rewriteStores(ctx, lock, kset, hooks);
    res.signalsRemoved = s.signals;
    res.sessionRowsRemoved = s.sessions;
    await setPhase('signals_rewritten');
  }
  if (rank(j.phase) < rank('indexed')) {
    res.cursorRemoved = await pruneCursor(ctx, lock, kset, hooks);
    res.indexRemoved = await pruneIndex(ctx, lock, kset, hooks);
    await writeAllCountsUnderLock(ctx, lock, redactor ?? (await buildRedactor(ctx.config)), hooks);
    await setPhase('indexed');
  }
  await commitUnderLockWith(
    ctx,
    lock,
    {
      trigger: 'purge',
      log: {
        action: 'purged',
        code: 'ok',
        counts: {
          keys: res.keys,
          signals_removed: res.signalsRemoved,
          session_rows_removed: res.sessionRowsRemoved,
          cursor_removed: res.cursorRemoved,
          index_removed: res.indexRemoved,
          runs_tainted: res.runsTainted,
          promotes_tainted: res.promotesTainted,
        },
      },
    },
    hooks,
  );
  if (j.phase !== 'done') await setPhase('done');
  await removePurgeJournal(ctx, lock, hooks);
  return res;
}

async function advanceSalvage(
  ctx: RsiServiceCtx,
  lock: RsiLockHandle,
  start: SalvageJournal,
  deps: PurgeDeps,
): Promise<SalvageResult> {
  const hooks = deps.hooks ?? {};
  let j = start;
  const res: SalvageResult = { runsTainted: 0, promotesTainted: 0 };
  const setPhase = async (next: SalvageJournal['phase']): Promise<void> => {
    await deps.beforeWrite?.(`salvage_${next}`);
    j = { ...j, phase: next };
    await writePurgeJournal(ctx, lock, j, hooks);
  };
  if (j.phase === 'planned') {
    const t = await tainted(ctx, lock, j, hooks); // S2
    res.runsTainted = t.runs;
    res.promotesTainted = t.promotes;
    await setPhase('tainted');
  }
  if (j.phase !== 'done') {
    // S3:投影 + 提交。盐缺失时 refresh 跳过(没有 counts 可写)
    await refreshStagedUnderLock(ctx, lock, await buildRedactor(ctx.config), hooks);
  }
  await commitUnderLockWith(
    ctx,
    lock,
    {
      trigger: 'purge',
      log: {
        action: 'purged',
        code: 'journal_salvaged',
        counts: { runs_tainted: res.runsTainted, promotes_tainted: res.promotesTainted },
      },
    },
    hooks,
  );
  if (j.phase !== 'done') await setPhase('done');
  await removePurgeJournal(ctx, lock, hooks); // S4
  return res;
}

/** 新 purge:写 journal(`planned`)之后走续做。已有任何 journal(含 invalid / unreadable)→ fail-closed(Q-J:必须先 `--resume`) */
export async function runPurgeUnderLock(
  ctx: RsiServiceCtx,
  lock: RsiLockHandle,
  plan: { keys: readonly string[]; targets: PurgeTargets },
  deps: PurgeDeps = {},
): Promise<PurgeResult> {
  await assertNoPurgeInProgress(ctx);
  await purgeDigests(ctx, lock, deps.hooks ?? {});
  // 预检:counts 重算要用脱敏器(overlay 不合规 → overlay_invalid)。放在写 journal 之前,免得删完信号才发现算不了 counts、留下一个卡死的 journal
  const redactor = await buildRedactor(ctx.config);
  const journal: PurgeJournal = {
    schema_version: 1,
    created_at: nowOf(ctx).toISOString(),
    mode: 'purge',
    phase: 'planned',
    keys: [...plan.keys].sort(),
    taint_targets: {
      runs: [...plan.targets.runs].sort(),
      promotes: [...plan.targets.promotes].sort(),
    },
  };
  await deps.beforeWrite?.('planned');
  await writePurgeJournal(ctx, lock, journal, deps.hooks);
  return advancePurge(ctx, lock, journal, deps, redactor);
}

/** 按 journal 已记下的集合续做(不重新从信号库推导) */
export async function resumePurgeUnderLock(
  ctx: RsiServiceCtx,
  lock: RsiLockHandle,
  deps: PurgeDeps = {},
): Promise<PurgeResult> {
  const r = await readPurgeJournal(ctx.io);
  if (r.state === 'invalid') throw new RsiFailClosedError('journal_invalid');
  if (r.state === 'unreadable') throw new RsiFailClosedError('purge_incomplete');
  if (r.state === 'absent') throw new RsiFailClosedError('internal');
  if (r.journal.mode === 'salvage') {
    const s = await advanceSalvage(ctx, lock, r.journal, deps);
    return {
      keys: 0,
      signalsRemoved: 0,
      sessionRowsRemoved: 0,
      cursorRemoved: 0,
      indexRemoved: 0,
      runsTainted: s.runsTainted,
      promotesTainted: s.promotesTainted,
    };
  }
  if (r.journal.phase === 'done') return advancePurge(ctx, lock, r.journal, deps);
  await purgeDigests(ctx, lock, deps.hooks ?? {});
  // 与 runPurgeUnderLock 同理:counts 重算要脱敏器,在动手前就确认它能建(overlay 中途失效不要等信号删完才发现)
  const redactor =
    rank(r.journal.phase) < rank('indexed') ? await buildRedactor(ctx.config) : undefined;
  return advancePurge(ctx, lock, r.journal, deps, redactor);
}

/** Q-A:S1–S4(方案 §0.5 R1);入口是 invalid 或 `mode: 'salvage'` 的 journal */
export async function salvageInvalidJournal(
  ctx: RsiServiceCtx,
  lock: RsiLockHandle,
  deps: PurgeDeps = {},
): Promise<SalvageResult> {
  const hooks = deps.hooks ?? {};
  const r = await readPurgeJournal(ctx.io);
  if (r.state === 'unreadable') throw new RsiFailClosedError('purge_incomplete');
  if (r.state === 'present' && r.journal.mode === 'salvage') {
    return advanceSalvage(ctx, lock, r.journal, deps);
  }
  if (r.state !== 'invalid') throw new RsiFailClosedError('internal');
  // S1:先列全部暂存目录(超过 5000 → staging_too_large,先于任何写;先 promote 后 run,与 taint 同序),再原子替换 invalid 文件
  const promotes = (await listStaging(ctx.io, 'promote')).sort();
  const runs = (await listStaging(ctx.io, 'run')).sort();
  const journal: SalvageJournal = {
    schema_version: 1,
    created_at: nowOf(ctx).toISOString(),
    mode: 'salvage',
    phase: 'planned',
    keys: [],
    taint_targets: { runs, promotes },
  };
  await deps.beforeWrite?.('salvage_planned');
  await writePurgeJournal(ctx, lock, journal, hooks);
  return advanceSalvage(ctx, lock, journal, deps);
}
