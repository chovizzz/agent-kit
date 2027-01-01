/**
 * `auto-view.json` 快照汇总(W0-52):纯函数。期望值由测试手写 / 独立计数,不调用被测函数算期望。
 */
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type {
  AutoView,
  PersonalLifecycleRecord,
  RsiAuditLine,
  RsiCanaryLedgerLine,
} from '../../../src/contracts/rsi-personal.js';
import { RSI_LIFECYCLE_STATES, type RsiLifecycleState } from '../../../src/contracts/rsi.js';
import { buildAutoView } from '../../../src/rsi/personal/view-build.js';
import {
  carryTruncated,
  collectViewSnapshot,
  type ViewSources,
} from '../../../src/rsi/personal/view-collect.js';
import { entry, rec } from '../personal/transition-fixture.js';

const NOW = new Date('2026-11-15T10:00:00.000Z');
const OID = 'a'.repeat(40);
const cid = (n: number): string => `ra_${n.toString(16).padStart(12, '0')}`;

const recordOf = (n: number, lifecycle: RsiLifecycleState): PersonalLifecycleRecord =>
  rec(lifecycle, {
    id: cid(n),
    transitions: [entry(n * 2 + 1), entry(n * 2 + 2, lifecycle, '2026-11-01T00:00:00Z')],
  });

const sources = (over: Partial<ViewSources> = {}): ViewSources => ({
  now: NOW,
  recordOid: OID,
  records: [],
  working: [],
  ledger: [],
  audit: [],
  authorityMarks: [],
  previous: null,
  ...over,
});

function viewOf(x: ViewSources): AutoView {
  const c = collectViewSnapshot(x);
  expect(c.ok).toBe(true);
  if (!c.ok) throw new Error('unreachable');
  const b = buildAutoView(c.snapshot);
  expect(b).toMatchObject({ ok: true });
  if (!b.ok) throw new Error('unreachable');
  return b.view;
}

const assign = (id: string, arm: 'treat' | 'control' | 'excluded'): RsiCanaryLedgerLine =>
  ({ kind: 'assign', candidate_id: id, arm }) as RsiCanaryLedgerLine;

const mark = (n: number, at: string): RsiAuditLine => ({
  at,
  kind: 'reconcile',
  id: cid(n),
  reason: 'protection_unknown',
});

describe('汇总口径', () => {
  it('性质:任意记录集 → pipeline 计数 = 按 lifecycle 独立计数;灰度分组 = 账行按组计数', () => {
    const arb = fc.record({
      states: fc.array(fc.constantFrom(...RSI_LIFECYCLE_STATES), { maxLength: 24 }),
      arms: fc.array(fc.constantFrom('treat', 'control', 'excluded'), { maxLength: 30 }),
    });
    const out = fc.check(
      fc.property(arb, ({ states, arms }) => {
        let canary = false;
        const records = states.map((s, i) => {
          // 视图不变量:灰度至多一条
          const state = s === 'canary' && canary ? 'shadow' : s;
          canary ||= s === 'canary';
          return recordOf(i, state);
        });
        const c = records.find((r) => r.lifecycle === 'canary');
        const ledger = c === undefined ? [] : arms.map((a) => assign(c.id, a as 'treat'));
        const view = viewOf(sources({ records, ledger }));
        for (const s of RSI_LIFECYCLE_STATES) {
          expect(view.pipeline.states[s]).toBe(records.filter((r) => r.lifecycle === s).length);
        }
        expect(view.canary).toEqual(
          c === undefined
            ? null
            : {
                id: c.id,
                treat: arms.filter((a) => a === 'treat').length,
                control: arms.filter((a) => a === 'control').length,
              },
        );
      }),
      { numRuns: 100 },
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
  });

  it('cost:注入字节均值 = 工作副本字节和 / 观测会话和;S2 次数 = 审计 counts.s2_count 之和;无观测会话 = 0', () => {
    const stats = (sessions_observed: number, bytes_injected: number) => ({
      stats: { sessions_observed, sessions_treat: 0, sessions_control: 0, bytes_injected },
    });
    const audit: RsiAuditLine[] = [
      { at: '2026-11-01T00:00:00Z', kind: 'evaluation', id: cid(1), counts: { s2_count: 2 } },
      { at: '2026-11-02T00:00:00Z', kind: 'evaluation', id: cid(1), counts: { s2_count: 3 } },
    ];
    const v = viewOf(sources({ working: [stats(3, 100), stats(1, 300)], audit }));
    expect(v.cost).toEqual({ injected_bytes_mean: 100, s2_count: 5 });
    expect(viewOf(sources()).cost).toEqual({ injected_bytes_mean: 0, s2_count: 0 });
  });

  it('占用渲染预算的记录(deploy 非 none)→ budget_unavailable,不写 0', () => {
    const r = rec('canary', { deploy: { claude: 'injected', pi: 'none', codex: 'none' } });
    expect(collectViewSnapshot(sources({ records: [r] }))).toEqual({
      ok: false,
      why: 'budget_unavailable',
    });
  });

  it('有占用且调用方给得出百分比 → 照写;没有占用的记录时恒为 0(W0-53 M4c)', () => {
    const r = rec('canary', {
      transitions: [entry(1), entry(2, 'canary', '2026-11-05T00:00:00Z')],
      deploy: { claude: 'none', pi: 'injected', codex: 'none' },
    });
    expect(viewOf(sources({ records: [r], budgetUsedPct: 12.5 })).budget).toEqual({
      used_pct: 12.5,
    });
    expect(collectViewSnapshot(sources({ records: [r], budgetUsedPct: null })).ok).toBe(false);
    expect(viewOf(sources({ budgetUsedPct: 12.5 })).budget).toEqual({ used_pct: 0 });
  });

  it('gate_deferred:有回滚没清完部署且有 proposed → 写条数;缺任何一个条件都不写这个键(W0-53 M4c)', () => {
    const rolling = (
      lifecycle: RsiLifecycleState,
      pi: 'removal_pending' | 'none',
    ): PersonalLifecycleRecord => ({
      ...recordOf(9, lifecycle),
      deploy: { claude: 'none', pi, codex: 'none' },
    });
    const two = [recordOf(1, 'proposed'), recordOf(2, 'proposed')];
    const of = (records: PersonalLifecycleRecord[]) =>
      viewOf(sources({ records, budgetUsedPct: 0 }));
    expect(of([...two, rolling('rolling_back', 'removal_pending')]).gate_deferred).toEqual({
      rollback_pending: 2,
    });
    for (const records of [
      two,
      [recordOf(1, 'shadow'), rolling('rolling_back', 'removal_pending')],
      [...two, rolling('rolling_back', 'none')],
      [...two, rolling('canary', 'removal_pending')],
    ]) {
      expect(of(records)).not.toHaveProperty('gate_deferred');
    }
  });

  it('保护标记:审计行 + 上一版视图接续(审计已压缩);90 日外的移除;非保护原因的行不算', () => {
    const previous = viewOf(sources({ audit: [mark(1, '2026-11-01T00:00:00Z')] }));
    const audit: RsiAuditLine[] = [
      mark(2, '2026-11-02T00:00:00Z'),
      mark(3, '2026-08-01T00:00:00Z'),
      { at: '2026-11-03T00:00:00Z', kind: 'reconcile', id: cid(4), reason: 'vetoed' },
    ];
    const v = viewOf(sources({ audit, previous }));
    expect(v.protection_marks.map((m) => m.id)).toEqual([cid(2), cid(1)]);
  });

  it('保护标记:权威记录派生行与审计行合并,审计已删且无上一版也在;同一标记不重复', () => {
    const audit = [mark(2, '2026-11-02T00:00:00Z')];
    const authorityMarks = [mark(1, '2026-11-01T00:00:00Z'), mark(2, '2026-11-02T00:00:00Z')];
    const v = viewOf(sources({ audit, authorityMarks }));
    expect(v.protection_marks.map((m) => m.id)).toEqual([cid(2), cid(1)]);
  });

  it('截断接续:上一版已截断且保留项无一过期 → 仍为 truncated;有过期项 → 不接续', () => {
    const base = viewOf(sources());
    const prev = (at: string): AutoView => ({
      ...base,
      protection_marks: [{ id: cid(1), mark: 'protection_unknown', at }],
      protection_marks_truncated: true,
    });
    expect(carryTruncated(base, prev('2026-11-01T00:00:00Z'), NOW).protection_marks_truncated).toBe(
      true,
    );
    expect(carryTruncated(base, prev('2026-08-01T00:00:00Z'), NOW).protection_marks_truncated).toBe(
      false,
    );
  });
});
