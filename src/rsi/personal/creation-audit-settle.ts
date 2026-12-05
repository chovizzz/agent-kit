/**
 * 创建审计待办的结算(§21 V1 AUD;W0-32):把权威记录里的 `creation_audit_pending` 变成审计行,落地后删键。
 *
 * 待办随候选记录的创建提交一起持久化(不受 256 条窗口影响),所以:转移截断不再需要审计端可用;崩溃 / 审计端故障后,下一步由本函数从待办补写(同键幂等,原 `at`、原键)。
 * 一次结算 = 对每个带待办的记录:`appendKeyed(creationAuditItems)` 正常返回且非 `'deferred'`(含压缩后 replay 得 `compacted`)→ 删键提交。
 * `sealed_interval` **不是**清除依据:它只说明「该日已封存、拒绝写入」(entry-stamp 区域取时校验 `utcDay(at) ≤ W`),不证明该行已被压缩收录;所以保留待办(`kept`,why `sealed_interval`)——待办已由对账源并入派生行,压缩后下一次 replay 返回 `compacted` 时再清。
 *
 * **失败分两类,不混**:
 *  - 审计侧(缺端口 / `deferred` / `sealed_interval` / 普通错误):保留待办,进 `kept`,**不中止**;
 *  - 提交侧(首次读列表 / 新鲜读 / 提交返回 absent / deferred / invalid / 其它非 committed):映射成与创建提交同一套中止原因返回 `halt`(完整性不明,不继续);
 *  - 丢锁(`RsiLockError('lock_lost')` 与 `PersonalLockLost`)原样上抛。
 *
 * **删键提交是减影响写者**:只去掉一个可选键,不动 `lifecycle` / `deploy` / `rollback`,**没有** `beforeRefUpdate` 钩子(不增任何能力);它是 W0-30 第 7 条精确白名单之外新增的一个
 * `store.commit` 调用点(见 `growth-sinks-arch.test.ts` 的 `AUTH_EXITS_ALLOWED` 与形状检查)。写回基于 `store.read(id)` 的**新鲜**记录,不用 `readAll` 的快照。
 * 依赖方向:本文件在 `personal/`,不 import `store/`。
 */
import { createHash } from 'node:crypto';
import { PersonalLifecycleRecordSchema } from '../../contracts/rsi-personal.js';
import { canonicalJson } from '../../io/canonical-json.js';
import { RsiLockError } from '../lock-error.js';
import type { AuditSink, AuthoritativeStore, StepHalt } from './candidate-ports.js';
import { PERSONAL_LOCK_LOST_CODE } from './commit-reasons.js';
import { creationAuditItems } from './creation-audit.js';
import { isSealedInterval } from './entry-stamp.js';
import { txnId } from './ids.js';

export type SettleHalt = Extract<
  StepHalt,
  'repo_absent' | 'repo_deferred' | 'repo_invalid' | 'commit_failed'
>;

export interface SettleCreationAuditsResult {
  /** 待办已清除(含「读到时已被别处清除」) */
  settled: string[];
  /** 待办保留(审计侧失败 / 没落地);下一步再来 */
  kept: { id: string; why: string }[];
  /** 提交侧完整性不明:调用方按此中止本步 */
  halt: SettleHalt | null;
  /** 读权威副本不是 ok(没有任何动作;同时 `halt` 已设为对应 repo_*,调用方按 halt 中止) */
  skipped: string | null;
}

const digest = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

/** rsi 锁 `lock_lost` 与个人锁丢失(按 `code` 识别:不 import stage/)都是锁丢失,不是「落地失败」 */
function isLockLost(e: unknown): boolean {
  if (e instanceof RsiLockError && e.kind === 'lock_lost') return true;
  return (e as { code?: unknown } | null)?.code === PERSONAL_LOCK_LOST_CODE;
}

function keptWhy(e: unknown): string {
  if (isSealedInterval(e)) return 'sealed_interval';
  return e instanceof Error ? e.message : 'error';
}

const haltOfRead = (kind: string): SettleHalt =>
  kind === 'absent' ? 'repo_absent' : kind === 'deferred' ? 'repo_deferred' : 'repo_invalid';

export async function settleCreationAudits(d: {
  store: AuthoritativeStore;
  audit: Pick<AuditSink, 'appendKeyed'>;
}): Promise<SettleCreationAuditsResult> {
  const out: SettleCreationAuditsResult = { settled: [], kept: [], halt: null, skipped: null };
  const all = await d.store.readAll();
  if (all.kind !== 'ok') {
    // 读不出权威副本 = 完整性不明:本步不能当「没有待办」继续(随后的 reload 即使恢复,本轮也没结算过)→ 映射成 repo_* 中止
    out.skipped = all.kind;
    out.halt = haltOfRead(all.kind);
    return out;
  }
  const todo = all.value
    .filter((r) => r.creation_audit_pending !== undefined)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const rec of todo) {
    const pending = rec.creation_audit_pending;
    if (pending === undefined) continue;
    // 审计侧:同键幂等落地(原 at、原键)
    if (d.audit.appendKeyed === undefined) {
      out.kept.push({ id: rec.id, why: 'port_missing' });
      continue;
    }
    try {
      const landed = await d.audit.appendKeyed(
        creationAuditItems(rec).map((i) => ({ line: i.line, idem_key: i.idem_key })),
      );
      // `deferred` = 行没落地(缩减入口只记待对账):不能清待办
      if (landed === 'deferred') {
        out.kept.push({ id: rec.id, why: 'deferred' });
        continue;
      }
    } catch (e) {
      if (isLockLost(e)) throw e;
      // 创建日已封存(`sealed_interval`)只是「拒绝写入」,不证明已被压缩收录 → 与其它审计侧错误一样保留待办,等压缩后 replay 得 `compacted` 再清
      out.kept.push({ id: rec.id, why: keptWhy(e) });
      continue;
    }
    // 提交侧:基于新鲜读,核对仍是同一个待办,删键后经 schema 复核再提交(无钩子:只收紧)
    const fresh = await d.store.read(rec.id);
    if (fresh.kind === 'missing') {
      out.kept.push({ id: rec.id, why: 'record_missing' });
      continue;
    }
    if (fresh.kind !== 'ok') {
      out.halt = haltOfRead(fresh.kind);
      return out;
    }
    const cur = fresh.record.creation_audit_pending;
    if (cur === undefined) {
      out.settled.push(rec.id);
      continue;
    }
    if (cur.at !== pending.at || cur.idem_key !== pending.idem_key) {
      out.kept.push({ id: rec.id, why: 'pending_changed' });
      continue;
    }
    const next = structuredClone(fresh.record);
    delete next.creation_audit_pending;
    const json = canonicalJson(PersonalLifecycleRecordSchema.parse(next));
    const c = await d.store.commit({
      kind: 'transition',
      txnId: txnId('transition', [rec.id], fresh.head, digest(json)),
      candidateIds: [rec.id],
      upserts: [{ path: `lifecycle/${rec.id}.json`, content: json }],
    });
    if (c.status === 'committed') {
      out.settled.push(rec.id);
      continue;
    }
    out.halt =
      c.status === 'absent'
        ? 'repo_absent'
        : c.status === 'deferred'
          ? 'repo_deferred'
          : c.status === 'invalid'
            ? 'repo_invalid'
            : 'commit_failed';
    return out;
  }
  return out;
}
