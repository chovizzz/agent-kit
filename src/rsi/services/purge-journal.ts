/**
 * purge journal 的读 / 写 / 删(R20-A2 B5 方案 §6.1;B5c 实装)。tmp + rename,0600,每个写点经 `Writer.op`(钩子 → `assertHeld` → 写)。
 * 全仓库**唯一**允许对 `purge-journal.json` 调写出口的文件(B5a 的静态用例 `b5a-journal-unreachable.test.ts` 以此为白名单,方案 §0.5 R7)。
 *
 * journal 不在快照清单的名字白名单里(清单只含 `state / projects / cursor / counts.json` 与月文件),所以它在 `commitUnderLock` 之后写 / 删不违反「提交之后不写受清单管辖的文件」,
 * 删掉它之后 `inspectSnapshot` 仍是 `consistent`。
 *
 * 读:{@link readPurgeJournal} 与 `taint.ts` 里私有的 `readJournal` 同口径(`rsi/` 不存在 = absent;读不出 / 元数据不合规 / 链接 = unreadable;能读但过不了
 * `RsiPurgeJournalSchema`(含超过 8MiB)= invalid)。`taint.ts` 不改,所以这里自带一份。
 */
import * as path from 'node:path';
import {
  RSI_PURGE_PHASES,
  RsiPurgeJournalSchema,
  type PersonalPurgeRecord,
  type RsiPurgeJournal,
} from '../../contracts/rsi.js';
import { canonicalJson } from '../../io/canonical-json.js';
import type { IoContext } from '../../io/paths.js';
import { readFileSafe } from '../../io/read-fs.js';
import { createExclusive, remove, rename } from '../../io/safe-fs.js';
import { RSI_FILE_OWNER, rsiDirReadonly, type RsiLockHandle } from '../lock.js';
import type { RsiServiceCtx } from '../types.js';
import { assertLockBelongs } from './lock-scope.js';
import { Writer, type ServiceHooks } from './staging.js';

const JOURNAL_MAX_BYTES = 8 * 1024 * 1024;
const JOURNAL_FILE = 'purge-journal.json';

export type PurgeJournalRead =
  | { state: 'absent' }
  | { state: 'present'; journal: RsiPurgeJournal }
  | { state: 'invalid' }
  | { state: 'unreadable' };

/** 只读;不拿锁、不写、不建目录。「读不出」不得当 absent */
export async function readPurgeJournal(io: IoContext): Promise<PurgeJournalRead> {
  let d;
  try {
    d = await rsiDirReadonly(io);
  } catch {
    return { state: 'unreadable' };
  }
  if (d.kind === 'missing') return { state: 'absent' };
  if (d.kind === 'unsafe') return { state: 'unreadable' };
  let r;
  try {
    r = await readFileSafe(path.join(d.dir, JOURNAL_FILE), {
      maxBytes: JOURNAL_MAX_BYTES,
      owner: RSI_FILE_OWNER,
    });
  } catch {
    return { state: 'unreadable' };
  }
  if (r.kind === 'missing') return { state: 'absent' };
  if (r.kind === 'unsafe') return { state: r.why === 'too_large' ? 'invalid' : 'unreadable' };
  try {
    const p = RsiPurgeJournalSchema.safeParse(JSON.parse(r.bytes.toString('utf8')));
    return p.success ? { state: 'present', journal: p.data } : { state: 'invalid' };
  } catch {
    return { state: 'invalid' };
  }
}

/** 原子写(创建或替换,含把 invalid 文件替换成合法 journal):清旧临时文件 → 建临时文件 → rename(提交点);三个写点各自 `assertHeld` */
export async function writePurgeJournal(
  ctx: RsiServiceCtx,
  lock: RsiLockHandle,
  journal: RsiPurgeJournal,
  hooks: ServiceHooks = {},
): Promise<void> {
  const dir = await assertLockBelongs(ctx, lock);
  const body = canonicalJson(RsiPurgeJournalSchema.parse(journal));
  const dest = path.join(dir, JOURNAL_FILE);
  const tmp = `${dest}.tmp`;
  const w = new Writer(ctx.io, lock, hooks);
  await w.op('tmp-remove:purge-journal', () => remove(ctx.io, tmp));
  await w.op('tmp-write:purge-journal', () => createExclusive(ctx.io, tmp, body, 0o600));
  await w.op('rename:purge-journal', () => rename(ctx.io, tmp, dest));
}

/** 删 journal(及残留临时文件);已不存在也不报错 */
export async function removePurgeJournal(
  ctx: RsiServiceCtx,
  lock: RsiLockHandle,
  hooks: ServiceHooks = {},
): Promise<void> {
  const dir = await assertLockBelongs(ctx, lock);
  const dest = path.join(dir, JOURNAL_FILE);
  const w = new Writer(ctx.io, lock, hooks);
  await w.op('remove:purge-journal', () => remove(ctx.io, dest));
  await w.op('remove:purge-journal-tmp', () => remove(ctx.io, `${dest}.tmp`));
}

// ---------------------------------------------------------------------------
// W0-33第 1 条:transition writer —— 管「前后关系与所有权」(parser 只管单份文档的静态有效性)
// ---------------------------------------------------------------------------
type PurgeShape = Extract<RsiPurgeJournal, { mode: 'purge' }>;

/** 转换被拒:`why` 是稳定的小写下划线码(只进测试与诊断,不含路径 / id) */
export class PurgeTransitionError extends Error {
  readonly code = 'RSI_PURGE_TRANSITION';
  constructor(readonly why: string) {
    super(`purge transition refused: ${why}`);
  }
}

const rankOf = (p: PurgeShape['phase']): number => RSI_PURGE_PHASES.indexOf(p);
const same = (a: unknown, b: unknown): boolean => canonicalJson(a) === canonicalJson(b);
const subset = (a: readonly string[], b: readonly string[]): boolean => {
  const s = new Set(b);
  return a.every((x) => s.has(x));
};
export const personalSettled = (r: PersonalPurgeRecord | undefined): boolean =>
  r !== undefined && (r.state === 'cleaned' || r.state === 'absent');

type Active = Exclude<PersonalPurgeRecord, { state: 'absent' }>;
const frozenGrows = (a: Active, b: Active): boolean =>
  subset(a.frozen.ids, b.frozen.ids) &&
  subset(a.frozen.paths, b.frozen.paths) &&
  subset(a.frozen.oids, b.frozen.oids) &&
  subset(a.frozen.shas, b.frozen.shas);

/** `personal` 子对象的单步转换(纯函数;`null` = 合法,否则返回拒绝码)。**唯一转换表**,E1 / E2 回边在内 */
export function personalEdgeProblem(
  prev: PersonalPurgeRecord | undefined,
  next: PersonalPurgeRecord,
): string | null {
  if (prev === undefined) {
    if (next.state === 'absent') return null;
    // 第 1 代的起点:没有任何 CAS 发生过(`rewritten_once` 不得出现)
    return next.state === 'frozen' && next.plan_gen === 1 && next.rewritten_once === undefined
      ? null
      : 'illegal_edge';
  }
  if (prev.state === 'cleaned' || prev.state === 'absent') return 'illegal_edge'; // 终态不再有边
  if (next.op_id !== prev.op_id) return 'op_id_change';
  if (next.state === 'absent') {
    // 私有仓库在 CAS 之前消失:允许;CAS 之后(rewritten / verified)消失 = 异常,不是 absent
    return prev.state === 'rewritten' || prev.state === 'verified' ? 'illegal_edge' : null;
  }
  const a = prev;
  const b = next;
  const keep = (): string | null => {
    if (b.plan_gen !== a.plan_gen) return 'plan_gen_change';
    if (!same(a.frozen, b.frozen)) return 'frozen_change';
    if (a.old_head !== b.old_head) return 'old_head_change';
    if (a.taint_runs_sha256 !== b.taint_runs_sha256) return 'taint_runs_change';
    return null;
  };
  const replan = (): string | null => {
    // E1 / E2:`plan_gen` 恰好 +1;`frozen` 只增不减(并集,取新值);整体回 R2
    if (b.state !== 'frozen') return 'illegal_edge';
    if (b.plan_gen < a.plan_gen) return 'plan_gen_regress';
    if (b.plan_gen !== a.plan_gen + 1) return 'plan_gen_step';
    if (!frozenGrows(a, b)) return 'frozen_shrink';
    return null;
  };
  /**
   * `rewritten_once`(W0-40第 8 条)单调:真不能变成缺;从缺变真**只许**在 `planned_rewrite → rewritten` 边(CAS 已发生);
   * 其余边(含 E1 / E2 回边)继承原值。`rewritten` / `verified` / `cleaned` 为真由解析器静态保证。
   */
  const flag = (): string | null => {
    const at = a.rewritten_once === true;
    const bt = b.rewritten_once === true;
    if (at && !bt) return 'rewritten_once_regress';
    if (!at && bt && !(a.state === 'planned_rewrite' && b.state === 'rewritten')) {
      return 'rewritten_once_set_off_cas_edge';
    }
    return null;
  };
  const edge = (): string | null => {
    switch (`${a.state}>${b.state}`) {
      case 'frozen>reduced':
        return keep();
      case 'reduced>planned_rewrite':
        return keep();
      case 'planned_rewrite>rewritten':
        return keep() ?? (a.target_tip === (b.target_tip as string) ? null : 'target_tip_change');
      case 'rewritten>verified': {
        const k = keep();
        return k ?? (a.target_tip === (b.target_tip as string) ? null : 'target_tip_change');
      }
      case 'verified>cleaned': {
        const k = keep();
        if (k !== null) return k;
        if (a.state !== 'verified' || b.state !== 'cleaned') return 'illegal_edge';
        return same(a.verified, b.verified) && a.target_tip === b.target_tip
          ? null
          : 'verified_change';
      }
      case 'verified>rewritten': {
        // 物理对象仍在(判据 e)→ 回 R5 重试:同一 plan_gen、同一 target_tip
        const k = keep();
        return k ?? (a.target_tip === (b.target_tip as string) ? null : 'target_tip_change');
      }
      case 'reduced>frozen':
      case 'planned_rewrite>frozen':
      case 'rewritten>frozen':
      case 'verified>frozen':
        return replan();
      default:
        return 'illegal_edge';
    }
  };
  return edge() ?? flag();
}

/** 整份 journal 的单步转换检查(纯函数) */
export function purgeTransitionProblem(prev: PurgeShape, next: PurgeShape): string | null {
  if (
    next.created_at !== prev.created_at ||
    !same(next.keys, prev.keys) ||
    !same(next.taint_targets, prev.taint_targets)
  ) {
    return 'identity_change';
  }
  if (rankOf(next.phase) < rankOf(prev.phase)) return 'phase_regress';
  const unchanged = same(prev.personal ?? null, next.personal ?? null);
  if (!unchanged) {
    if (next.personal === undefined) return 'personal_removed';
    const e = personalEdgeProblem(prev.personal, next.personal);
    if (e !== null) return e;
  }
  // 外层仅 `cleaned | absent` 可**进入** `personal_rewritten` 及其后的阶段(已定:被阻时信号删除也停住);
  // 旧版 journal 已停在这些阶段、无 `personal` 键时,补跑不推进外层阶段(`next.phase === prev.phase`),边照常合法,但仍不得越过它
  if (
    next.phase !== prev.phase &&
    rankOf(next.phase) >= rankOf('personal_rewritten') &&
    next.personal !== undefined &&
    !personalSettled(next.personal)
  ) {
    return 'personal_unsettled';
  }
  if (next.phase === 'personal_rewritten' && !personalSettled(next.personal)) {
    return 'personal_unsettled';
  }
  // 阶段只能逐级前进:唯一的跳级是无 `personal` 键的 journal(无私有仓库)从 `tainted` 直接到 `signals_rewritten`(不经 `personal_rewritten`)
  const step = rankOf(next.phase) - rankOf(prev.phase);
  if (
    step > 1 &&
    !(
      step === 2 &&
      prev.phase === 'tainted' &&
      next.phase === 'signals_rewritten' &&
      next.personal === undefined
    )
  ) {
    return 'phase_skip';
  }
  return null;
}

/**
 * 持 rsi 锁:把盘上 journal 从 `prev` 原子替换成 `next`。①转换合法(`purgeTransitionProblem`);②**所有权**:盘上现在的内容必须与调用方期望的 `prev` 逐字段一致
 * (否则计划已被别人替换,`stale_prev`,不覆盖);③经 `writePurgeJournal`(每个写点 `assertHeld`)。purge journal 的唯一写者仍是本文件。
 */
export async function writePurgeTransition(
  ctx: RsiServiceCtx,
  lock: RsiLockHandle,
  prev: PurgeShape,
  next: PurgeShape,
  hooks: ServiceHooks = {},
): Promise<void> {
  const problem = purgeTransitionProblem(prev, next);
  if (problem !== null) throw new PurgeTransitionError(problem);
  await lock.assertHeld();
  const cur = await readPurgeJournal(ctx.io);
  if (cur.state !== 'present' || !same(cur.journal, prev))
    throw new PurgeTransitionError('stale_prev');
  await writePurgeJournal(ctx, lock, next, hooks);
}
