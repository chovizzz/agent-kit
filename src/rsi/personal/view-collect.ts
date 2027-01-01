/**
 * `auto-view.json` 的快照汇总(契约 §21.24 W0-22 第 7 条;口径登记见 W0-52 注记)。
 * **纯函数**:不读盘、不读时钟;输入是装配层(`assemble-view.ts`)在 `rsi/lock` + `personal/lock` 内一次读出的权威记录(含由它派生的保护标记行)、分组账、审计行与上一版视图。
 */
import type {
  AutoView,
  CandidateWorkingCopy,
  PersonalLifecycleRecord,
  RsiAuditLine,
  RsiCanaryLedgerLine,
} from '../../contracts/rsi-personal.js';
import { RSI_PROTECTION_MARKS } from '../../contracts/rsi-personal.js';
import { VIEW_MARK_DAYS, type AutoViewSnapshot } from './view-build.js';

export interface ViewSources {
  now: Date;
  recordOid: string;
  records: readonly PersonalLifecycleRecord[];
  /** 工作副本(只取注入字节与观测会话计数;可重建,不参与任何判定) */
  working: readonly Pick<CandidateWorkingCopy, 'stats'>[];
  ledger: readonly RsiCanaryLedgerLine[];
  audit: readonly RsiAuditLine[];
  /** 权威记录派生的保护标记行(不依赖审计行是否还在:容量压缩可能删掉 90 日内的行) */
  authorityMarks: readonly RsiAuditLine[];
  /** 上一版合法视图(缺失 / 损坏 = `null`):审计压缩会删掉旧行,90 日内的保护标记从这里接续 */
  previous: AutoView | null;
  /** 有记录占用渲染预算时的自动配额占用百分比;`null` / 不给 = 算不出来 */
  budgetUsedPct?: number | null;
}

export type ViewCollect =
  { ok: true; snapshot: AutoViewSnapshot } | { ok: false; why: 'budget_unavailable' };

type Mark = AutoView['protection_marks'][number];

function marksOfAudit(audit: readonly RsiAuditLine[]): Mark[] {
  const out: Mark[] = [];
  for (const r of audit) {
    if (r.kind !== 'reconcile') continue;
    const mark = RSI_PROTECTION_MARKS.find((m) => m === r.reason);
    if (mark !== undefined) out.push({ id: r.id, mark, at: r.at });
  }
  return out;
}

function groupCountsOf(
  ledger: readonly RsiCanaryLedgerLine[],
): Map<string, { treat: number; control: number }> {
  const out = new Map<string, { treat: number; control: number }>();
  for (const l of ledger) {
    if (l.kind !== 'assign' || l.candidate_id === null || l.arm === 'excluded') continue;
    const g = out.get(l.candidate_id) ?? { treat: 0, control: 0 };
    g[l.arm] += 1;
    out.set(l.candidate_id, g);
  }
  return out;
}

export function collectViewSnapshot(x: ViewSources): ViewCollect {
  // 没有占用渲染预算的记录 → 占用是算出来的 0;有占用就要调用方给出实际占用,给不出 = 不产出,不写 0
  const occupied = x.records.some(
    (r) => r.deploy.claude !== 'none' || r.deploy.pi !== 'none' || r.deploy.codex !== 'none',
  );
  const budgetUsedPct = occupied ? (x.budgetUsedPct ?? null) : 0;
  // MUTATION-ANCHOR: view-budget-fail-closed
  if (budgetUsedPct === null) return { ok: false, why: 'budget_unavailable' };

  const counts = groupCountsOf(x.ledger);
  const groupCounts = new Map<string, { treat: number; control: number }>();
  let bytes = 0;
  let observed = 0;
  for (const w of x.working) {
    bytes += w.stats.bytes_injected;
    observed += w.stats.sessions_observed;
  }
  for (const r of x.records) {
    // 账里没有该候选的行 = 还没有会话被分组(账缺失 / 损坏在读阶段已区分),是算出来的 0
    if (r.lifecycle === 'canary') {
      groupCounts.set(r.id, counts.get(r.id) ?? { treat: 0, control: 0 });
    }
  }
  let s2Count = 0;
  for (const a of x.audit) s2Count += a.counts?.['s2_count'] ?? 0;

  return {
    ok: true,
    snapshot: {
      now: x.now,
      recordOid: x.recordOid,
      records: x.records,
      groupCounts,
      budgetUsedPct,
      cost: { injectedBytesMean: observed === 0 ? 0 : bytes / observed, s2Count },
      protectionMarks: [
        ...marksOfAudit(x.audit),
        // MUTATION-ANCHOR: view-marks-from-authority
        ...marksOfAudit(x.authorityMarks),
        // MUTATION-ANCHOR: view-marks-carry-over
        ...(x.previous?.protection_marks ?? []),
      ],
    },
  };
}

const utcDayMs = (iso: string): number => Math.floor(Date.parse(iso) / 86_400_000);

/**
 * 上一版已截断、且它保留的标记至今一个都没过期:被截掉的更旧标记可能仍在有效期内(审计若已压缩就再也读不到),保持 `truncated`。
 * 只要保留项里有一个过期,被截掉的(都更旧)必然也已过期。
 */
export function carryTruncated(view: AutoView, previous: AutoView | null, now: Date): AutoView {
  if (previous === null || !previous.protection_marks_truncated) return view;
  const today = utcDayMs(now.toISOString());
  const allLive = previous.protection_marks.every((m) => utcDayMs(m.at) + VIEW_MARK_DAYS > today);
  // MUTATION-ANCHOR: view-truncated-carry
  return allLive ? { ...view, protection_marks_truncated: true } : view;
}
