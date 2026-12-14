/**
 * 审计派生扫描(CAP-AS;契约 W0-47 占位;§21.24 W0-26 第 8 条①「W 之后每个转移最终有唯一 keyed 明细行,经派生扫描补行」、第 10 条「账原子、审计最终一致」、第 15 条「C = worker 派生扫描」)。
 *
 * 做什么:把**权威记录**里 W 之后的转移条目(含创建条目 / 创建待办派生行)与审计文件对账,缺的行按 `replay` 补追加。
 * 期望行的**唯一派生点**是 `reconcile-source.ts` 的 `derivedOf`(经 `derivedThrough`),与压缩器整行比较同源,这里不写第二份派生。
 *
 * 不做什么(契约 / 评审裁定,别「顺手」补上):
 *  - **保护标记行(`locator.kind = protection`)不补**:它与终态批次同键同批(`landTerminalEffects`:批 `deferred` 时标记也没落;W0-26 第 10 条「标记行在账提交后追加」),
 *    批已满足时 `applyOnce` 的审计步会重试追加,由 `recoverTerminalEffects` 收敛;裸追加会破坏「账先审计后」顺序(生产里近似指纹未冻结,含黑名单的批恒 `deferred`)。
 *  - **日 ≤ W 的缺行不补**(契约第 8 条②:W 及之前只进汇总,不再保证明细行);读水位线走事务内只读,**不用 `seal.open`**(它登记区域,紧随其后的压缩会 `region_open`)。
 *  - 键已在文件的行不重判内容:同键内容冲突归压缩器(`audit_key_conflict`),扫描只看键是否在。
 *  - 不 commit 权威记录:`creation_audit_pending` 的清除仍只归 `settleCreationAudits`;无游标 / 标记文件,每次全量枚举,幂等。
 *  - 已被 256 条窗口挤出 `transitions[]` 的条目不在 `derivedThrough` 里:不造行、不报错(契约豁免)。
 *
 * 失败分类:读权威记录 / 读审计文件失败 = 抛 `StoreError`(整次扫描零写入,装配层映射 `incomplete`,不当空集);按候选 id 分组追加,**组内失败只让该组失败**(记 `failed`,其余组继续);
 * 非 `StoreError`(含 `RsiLockError` / 个人失锁)原样上抛——扫描不吞锁丢失。
 */
import { utcDay, type UtcDay } from '../../contracts/rsi-store.js';
import type { RsiAuditLine } from '../../contracts/rsi-personal.js';
import { loadAuditState } from './audit-appender.js';
import { StoreError } from './errors.js';
import type { AuditAppender, HeldStore, ReconcileSource } from './ports.js';

/** 比任何真实事件日都晚的哨兵日:`derivedThrough(W)` 只按日过滤,这里要「全部」 */
const FAR_FUTURE: UtcDay = '9999-12-31';

export interface AuditSweepDeps {
  /** 只用 `transaction` 读水位线与审计文件(无写) */
  readonly held: Pick<HeldStore, 'transaction'>;
  /** 只用 `appendKeyed(…, replay)` */
  readonly appender: Pick<AuditAppender, 'appendKeyed'>;
  /** 权威记录派生行(`createReconcileSource`;调用方保证读口新鲜且只读一次) */
  readonly source: Pick<ReconcileSource, 'derivedThrough'>;
}

export interface AuditSweepFailure {
  readonly id: string;
  readonly code: string;
}

export interface AuditSweepReport {
  /** 权威源派生出的转移条目行总数(含已在文件的) */
  readonly derived: number;
  /** 键已在文件,跳过 */
  readonly present: number;
  /** 日 ≤ W,跳过(只进汇总) */
  readonly sealed_skipped: number;
  /** 本次真追加的行数 */
  readonly landed: number;
  /** 分组失败(该候选的缺行本轮没补上;其余候选不受影响) */
  readonly failed: readonly AuditSweepFailure[];
}

const byId = (a: RsiAuditLine, b: RsiAuditLine): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export async function sweepDerivedAudits(d: AuditSweepDeps): Promise<AuditSweepReport> {
  // ① 只读:水位线 + 已有键(审计坏行 / 重复键在这里抛,整次零写入)
  const st = await d.held.transaction((p) => loadAuditState(p.auditAppend));
  // ② 期望行:权威源的转移条目行(排除保护标记行)
  const derived = (await d.source.derivedThrough(FAR_FUTURE)).filter(
    (r) => r.locator.kind === 'entry',
  );
  let present = 0;
  let sealedSkipped = 0;
  const missing: RsiAuditLine[] = [];
  for (const r of derived) {
    if (st.cls.byKey.has(r.idem_key)) {
      present += 1;
    } else if (st.wm !== null && utcDay(r.row.at) <= st.wm) {
      sealedSkipped += 1;
    } else {
      missing.push(r.row);
    }
  }
  // ③ 按候选分组追加(组内失败只影响该组)
  const groups = new Map<string, RsiAuditLine[]>();
  for (const row of [...missing].sort(byId)) {
    const g = groups.get(row.id);
    if (g === undefined) groups.set(row.id, [row]);
    else g.push(row);
  }
  let landed = 0;
  const failed: AuditSweepFailure[] = [];
  for (const [id, rows] of groups) {
    try {
      const res = await d.appender.appendKeyed(rows, {
        kind: 'replay',
        source: { kind: 'entry', ref: `${id}:sweep` },
      });
      for (const r of res) {
        if (r === 'appended') landed += 1;
        else if (r === 'already') present += 1;
        else sealedSkipped += 1;
      }
    } catch (e) {
      if (!(e instanceof StoreError)) throw e;
      failed.push({ id, code: e.code });
    }
  }
  return { derived: derived.length, present, sealed_skipped: sealedSkipped, landed, failed };
}
