/**
 * 终态效果的**单一事实源**(owner 2026-11-12 决定 1「保留原保护」;docs/contracts.md R21-11.1 / R21-11.3 / R21-11.4):
 * `terminalEffectsOf(final)` 由已提交的终态记录确定性算出终态效果批次 E2,转移引擎的尾部(非终态 → 终态)与恢复(`effects-recover.ts` 的 `effectsForTerminal`)同调它,不再各写一份。
 * 批次顺序固定:`blacklist_veto`(`terminal_reason === 'vetoed'`)→ `write_tombstone` → 冷却 → 保护审计标记(`protection_mark`,W0-23:与其余同一批、同一次 `applyOnce`,不走审计键)。落地键仍是 `terminalEffectKey`。
 *
 * 冷却口径(「原来发什么就发什么」,不加新规则):
 *  1. 改前规则(终态事实):`terminal_reason === 'auto_rollback'` → 90 天 `auto_rollback`;否则 `lifecycle === 'expired'` → 30 天 `expired`;
 *  2. 按进入回滚的起因补(并集)({@link originProtection}):`known`:起因的终态理由为 `auto_rollback`(harm_c1 / c2 / c3 / c4 / c6)→ 90 天;起因目标 `expired`(`limit_reached`)→ 30 天;
 *     判定类(`judge_*`)现行无冷却,不新增;`cleared / vetoed / tainted` 作起因照现行。**至多一条冷却**(改前规则 ∪ origin 规则同时有 90 天与 30 天时只发 90 天;例:`limit_reached` 进入回滚、补偿期间又收到 `harm_c1`);
 *  3. `unknown_rollback_origin`(回滚路径的起因条目因截断丢失):改前规则没给冷却时按保守方向补 90 天 `auto_rollback` 并发审计标记;`unclassified`(自相矛盾的记录,R3-H3):无条件贡献 90 天 + 独立标记(最终冷却仍至多一条),各发一条审计标记
 *     (`reason = protection_unknown` / `protection_unclassified`;既有 `kind = reconcile`,不新增 schema 键或枚举;`at` 取终态那条 lifecycle 条目的时间,所以即时与恢复得同一行)。
 *     撤销、墓碑、清理照常完成,不因分类失败而阻塞。
 * 本文件不 import `transition.ts` 的值(只取类型),避免引擎与恢复互相依赖。
 */
import { RSI_COOLDOWN_DAYS, RSI_COOLDOWN_REJECT_STREAK } from '../../contracts/rsi.js';
import type { PersonalLifecycleRecord, RsiAuditLine } from '../../contracts/rsi-personal.js';
import { idemKey } from './ids.js';
import type { TransitionEffect } from './transition.js';
import { isTerminalLifecycle, originProtection, terminalReasonOf } from './transition-table.js';

/** 同一候选的同一份内容只有一次终态效果 */
export const terminalEffectKey = (
  rec: Pick<PersonalLifecycleRecord, 'id' | 'content_sha256'>,
): string => `terminal:${rec.id}:${rec.content_sha256}`;

/** E1(veto 事件的即时黑名单)的落地键;与 {@link terminalEffectKey} 不同,所以 E1 与 E2 可含同一 `blacklist_veto(id, sha)`,正确性靠 effect 级「按 (id, sha) 集合插入、重复为空操作」 */
export const vetoEffectKey = (
  rec: Pick<PersonalLifecycleRecord, 'id' | 'content_sha256'>,
): string => `veto:${rec.id}:${rec.content_sha256}`;

export const PROTECTION_UNKNOWN_REASON = 'protection_unknown';
export const PROTECTION_UNCLASSIFIED_REASON = 'protection_unclassified';

type Cooldown = Extract<TransitionEffect, { type: 'start_cooldown' }>;

const cooldown = (rec: PersonalLifecycleRecord, kind: Cooldown['kind']): Cooldown => ({
  type: 'start_cooldown',
  cluster_id: rec.cluster_id,
  kind,
  days: RSI_COOLDOWN_DAYS[kind],
});

/** 改前规则:只看终态事实 */
function legacyCooldown(rec: PersonalLifecycleRecord): Cooldown | null {
  if (rec.terminal_reason === 'auto_rollback') return cooldown(rec, 'auto_rollback');
  if (rec.lifecycle === 'expired') return cooldown(rec, 'expired');
  return null;
}

/** 保护审计标记行(确定性:`at` = 终态那条 lifecycle 条目的时间,取不到最后一条条目的;都没有 → 不发标记) */
function protectionAudit(
  rec: PersonalLifecycleRecord,
  reason: string,
): Extract<TransitionEffect, { type: 'protection_mark' }> | null {
  const terminalEntry = [...rec.transitions]
    .reverse()
    .find((e) => e.dim === 'lifecycle' && e.to === rec.lifecycle);
  const at = (terminalEntry ?? rec.transitions[rec.transitions.length - 1])?.at;
  if (at === undefined) return null;
  const line: RsiAuditLine = {
    at,
    kind: 'reconcile',
    id: rec.id,
    dim: 'lifecycle',
    from: 'rolling_back',
    to: rec.lifecycle,
    reason,
    counts: { cooldown_days: RSI_COOLDOWN_DAYS.auto_rollback },
  };
  return {
    type: 'protection_mark',
    line,
    idem_key: idemKey({
      id: rec.id,
      dim: 'lifecycle',
      from: 'rolling_back',
      to: rec.lifecycle,
      evidence: `${reason}:${rec.content_sha256}`,
    }),
  };
}

/**
 * 「能力未接通」的拒绝(`pitfall_unwired`,W0-40 第 14 条):拒绝的是装配缺口而非内容,所以**不写墓碑、不起冷却**
 * (写墓碑会让接通后的同内容被 `g4_tombstone` 永久拒)。判据只看终态记录:`rejected` ∧ 终态理由 `rejected_gate` ∧ 进入 `rejected` 的那条 lifecycle 条目 `reason === 'pitfall_unwired'`。
 */
export const NOT_CONTENT_REJECTION_REASONS: readonly string[] = ['pitfall_unwired'];
function rejectedForUnwiredCapability(rec: PersonalLifecycleRecord): boolean {
  if (rec.lifecycle !== 'rejected' || rec.terminal_reason !== 'rejected_gate') return false;
  const entry = [...rec.transitions]
    .reverse()
    .find((e) => e.dim === 'lifecycle' && e.to === 'rejected');
  return entry?.reason !== undefined && NOT_CONTENT_REJECTION_REASONS.includes(entry.reason);
}

/** E2:终态记录的效果批次;非终态返回空。纯函数,只读记录 */
export function terminalEffectsOf(rec: PersonalLifecycleRecord): TransitionEffect[] {
  if (!isTerminalLifecycle(rec.lifecycle)) return [];
  const tr = rec.terminal_reason;
  const out: TransitionEffect[] = [];
  if (tr === 'vetoed') {
    out.push({ type: 'blacklist_veto', id: rec.id, content_sha256: rec.content_sha256 });
  }
  // 能力未接通的拒绝:无墓碑、无冷却(见 rejectedForUnwiredCapability);其余终态照旧
  if (rejectedForUnwiredCapability(rec)) return out;
  out.push({
    type: 'write_tombstone',
    id: rec.id,
    terminal: rec.lifecycle,
    reason: tr ?? 'unknown',
  });
  const legacy = legacyCooldown(rec);
  const origin = originProtection(rec);
  let fromOrigin: Cooldown | null = null;
  let markReason: string | null = null;
  switch (origin.kind) {
    case 'not_applicable':
      break;
    case 'known':
      if (terminalReasonOf(origin.origin_reason) === 'auto_rollback') {
        fromOrigin = cooldown(rec, 'auto_rollback');
      } else if (origin.origin_target === 'expired') {
        fromOrigin = cooldown(rec, 'expired');
      }
      break;
    case 'unknown_rollback_origin':
      // 起因条目因截断丢失:改前规则已给冷却则不变(也不发标记);否则保守方向 90 天 + 标记
      if (legacy === null) {
        fromOrigin = cooldown(rec, 'auto_rollback');
        markReason = PROTECTION_UNKNOWN_REASON;
      }
      break;
    case 'unclassified':
      // 自相矛盾的记录(R3-H3):无条件按保守方向贡献 90 天 + 独立标记;最终冷却至多一条由下面的取强保证
      fromOrigin = cooldown(rec, 'auto_rollback');
      markReason = PROTECTION_UNCLASSIFIED_REASON;
      break;
  }
  // 冷却至多一条:改前规则 ∪ origin 规则,同时有 90 天与 30 天时只留 90 天(保护取强)
  const chosen = [legacy, fromOrigin].filter((c): c is Cooldown => c !== null);
  const strongest = chosen.find((c) => c.kind === 'auto_rollback') ?? chosen[0];
  if (strongest !== undefined) out.push(strongest);
  if (markReason !== null) {
    const mark = protectionAudit(rec, markReason);
    if (mark !== null) out.push(mark);
  }
  return out;
}

// ---------------------------------------------------------------------------
// R21-11.1:同一聚类 `rejected` 连续 5 次 → 冷却 7 天
// ---------------------------------------------------------------------------
/**
 * 不并进 E2:E2 的内容只许由本记录决定(即时 / 恢复 / 对账同键同内容),而连续计数依赖同聚类的其它记录,所以单独成批、单独的键。
 * 批内容同样只由本记录决定(聚类 + 常量天数),`event_at` = 本记录的终态时间,重放幂等。
 */
export const streakEffectKey = (
  rec: Pick<PersonalLifecycleRecord, 'id' | 'content_sha256'>,
): string => `streak:${rec.id}:${rec.content_sha256}`;

export interface RejectStreakBatch {
  id: string;
  key: string;
  effects: TransitionEffect[];
}

interface Outcome {
  at: number;
  rec: PersonalLifecycleRecord;
  rejected: boolean;
}

/**
 * 一条记录对连续计数的贡献:终态 `rejected` = 计一次;其它终态、以及进入过 `adopted` / `stable` = 归零;其余(在途)不计也不归零。
 * 「能力未接通」的拒绝(W0-40 第 14 条,不起冷却)不计也不归零。
 */
function outcomesOf(rec: PersonalLifecycleRecord): Outcome[] {
  const out: Outcome[] = [];
  for (const e of rec.transitions) {
    if (e.dim === 'lifecycle' && (e.to === 'adopted' || e.to === 'stable')) {
      out.push({ at: Date.parse(e.at), rec, rejected: false });
    }
  }
  if (!isTerminalLifecycle(rec.lifecycle)) return out;
  const unwired = rejectedForUnwiredCapability(rec);
  // MUTATION-ANCHOR: streak_unwired_rejection_neutral
  if (unwired) return out;
  const last =
    [...rec.transitions].reverse().find((e) => e.dim === 'lifecycle' && e.to === rec.lifecycle) ??
    rec.transitions[rec.transitions.length - 1];
  if (last === undefined) return out;
  out.push({ at: Date.parse(last.at), rec, rejected: rec.lifecycle === 'rejected' });
  return out;
}

/**
 * 按聚类、按终态时间(同刻按 id)数连续 `rejected`;第 5 次及之后每一次各出一批(保持「最近一次起 7 天」)。
 * 本记录的 E2 已带更长的冷却(90 / 30 天)时不再出(冷却至多一条、取强)。纯函数。
 */
export function rejectStreakBatches(
  records: readonly PersonalLifecycleRecord[],
): RejectStreakBatch[] {
  const byCluster = new Map<string, Outcome[]>();
  for (const rec of records) {
    const list = byCluster.get(rec.cluster_id) ?? [];
    list.push(...outcomesOf(rec));
    byCluster.set(rec.cluster_id, list);
  }
  const out: RejectStreakBatch[] = [];
  for (const list of byCluster.values()) {
    list.sort((a, b) => a.at - b.at || (a.rec.id < b.rec.id ? -1 : a.rec.id > b.rec.id ? 1 : 0));
    let streak = 0;
    for (const o of list) {
      if (!o.rejected) {
        // MUTATION-ANCHOR: streak_reset_on_non_rejected
        streak = 0;
        continue;
      }
      streak += 1;
      // MUTATION-ANCHOR: streak_threshold
      if (streak < RSI_COOLDOWN_REJECT_STREAK) continue;
      // MUTATION-ANCHOR: streak_yields_to_stronger_cooldown
      if (terminalEffectsOf(o.rec).some((e) => e.type === 'start_cooldown')) continue;
      out.push({
        id: o.rec.id,
        key: streakEffectKey(o.rec),
        effects: [cooldown(o.rec, 'rejected_streak')],
      });
    }
  }
  return out;
}
