/**
 * CAP-AS 审计派生扫描 `sweepDerivedAudits`(契约 W0-47 占位;W0-26 第 8 条①):真 `assembleRsiStore`(内存 `StoreFs`)+ 真 `createReconcileSource`,期望行由测试自己手写(`auditOf` + 键)。
 * 不变量:
 *  - I1 幂等:第二次扫描零写入(文件字节不变);I2 完备:W 之后每条转移条目(含创建待办派生行)恰一行且等于派生行;
 *  - I3 窗口:日 ≤ W 不补(`sealed_skipped`);I5 保护标记行(locator = protection)不补;
 *  - I6 隔离:一个候选的组失败不挡其余候选;I7 fail-closed:读权威记录 / 审计坏行抛 StoreError,零写入;I8 失锁原样上抛;
 *  - 崩溃矩阵 C1 追加前失败 / C2 追加后丢响应 / C3 撕裂尾 / C4 audit_full / C12 256 窗口截断(不造行、不报错)。
 */
import { describe, expect, it } from 'vitest';
import type { PersonalLifecycleRecord, RsiAuditLine } from '../../../src/contracts/rsi-personal.js';
import { RsiLockError } from '../../../src/rsi/lock-error.js';
import { auditOf } from '../../../src/rsi/personal/transition.js';
import { sweepDerivedAudits, type AuditSweepDeps } from '../../../src/rsi/store/audit-sweep.js';
import { StoreError } from '../../../src/rsi/store/errors.js';
import type { AuditAppender, DerivedRow } from '../../../src/rsi/store/ports.js';
import { createReconcileSource } from '../../../src/rsi/store/reconcile-source.js';
import { rec } from '../personal/transition-fixture.js';
import {
  FILES,
  compactionDoc,
  expectSameBytes,
  fullAuditText,
  hex16,
  jsonLine,
  makeWorld,
  rawAppend,
  seed,
  type World,
} from './store-fixture.js';

export const ID_A = 'ra_0123456789ab';
export const ID_B = 'ra_ba9876543210';
const day = (d: number): string => `2026-11-${String(d).padStart(2, '0')}T08:00:00.000Z`;

type Entry = PersonalLifecycleRecord['transitions'][number];
const tr = (i: number, from: string, to: string, at: string): Entry => ({
  dim: 'lifecycle',
  from,
  to,
  at,
  reason: 'gates_passed',
  idem_key: hex16(i),
});
/** 期望的审计行(与权威派生同形:条目 → `auditOf` + 条目键) */
const expectRow = (id: string, e: Entry): RsiAuditLine => ({
  ...auditOf(e, id),
  idem_key: e.idem_key,
});

const recOf = (id: string, entries: Entry[], over: Partial<PersonalLifecycleRecord> = {}) =>
  rec('shadow', { id, transitions: entries, ...over });

function sourceOf(records: PersonalLifecycleRecord[]): AuditSweepDeps['source'] {
  return createReconcileSource({
    records: { readAll: async () => ({ kind: 'ok', value: records }) },
  });
}
const depsOf = (w: World, records: PersonalLifecycleRecord[]): AuditSweepDeps => ({
  held: w.store.held,
  appender: w.store.appender,
  source: sourceOf(records),
});

async function fileRows(w: World): Promise<RsiAuditLine[]> {
  const b = await w.bytes(FILES.audit);
  if (b === null) return [];
  return b
    .toString('utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as RsiAuditLine);
}
const keysOf = (rows: RsiAuditLine[]): string[] => rows.map((r) => r.idem_key as string).sort();

describe('CAP-AS sweepDerivedAudits:补行与幂等', () => {
  it('sweep_lands_missing_rows_for_every_candidate:已在文件的行跳过,缺的恰补一行且内容 = 派生行(I2)', async () => {
    const w = await makeWorld('mem');
    const a = [tr(1, 'proposed', 'shadow', day(1)), tr(2, 'shadow', 'canary', day(2))];
    const b = [tr(3, 'proposed', 'shadow', day(3)), tr(4, 'shadow', 'canary', day(4))];
    const records = [recOf(ID_A, a), recOf(ID_B, b)];
    // 文件里已有 A 的第一行(提交后审计成功的那条)
    await seed(w, FILES.audit, jsonLine(expectRow(ID_A, a[0] as Entry)));
    const rep = await sweepDerivedAudits(depsOf(w, records));
    expect(rep).toMatchObject({ derived: 4, present: 1, sealed_skipped: 0, landed: 3, failed: [] });
    const rows = await fileRows(w);
    expect(keysOf(rows)).toEqual([hex16(1), hex16(2), hex16(3), hex16(4)]);
    for (const [id, es] of [
      [ID_A, a],
      [ID_B, b],
    ] as const) {
      for (const e of es) {
        expect(rows.find((r) => r.idem_key === e.idem_key)).toEqual(expectRow(id, e));
      }
    }
  });

  it('sweep_second_run_is_zero_write:连续两次扫描,第二次字节不变且 landed = 0(I1)', async () => {
    const w = await makeWorld('mem');
    const records = [
      recOf(ID_A, [tr(1, 'proposed', 'shadow', day(1)), tr(2, 'shadow', 'canary', day(2))]),
    ];
    await sweepDerivedAudits(depsOf(w, records));
    const first = await w.bytes(FILES.audit);
    const rep = await sweepDerivedAudits(depsOf(w, records));
    expect(rep).toMatchObject({ landed: 0, present: 2, failed: [] });
    expectSameBytes(await w.bytes(FILES.audit), first);
  });

  it('sweep_covers_creation_pending_derived_row:创建条目已被窗口挤出、只剩 creation_audit_pending → 照样补创建行(原 at、原键);记录不被改动', async () => {
    const w = await makeWorld('mem');
    const pending = { at: day(1), idem_key: hex16(900) };
    const r = recOf(ID_A, [tr(2, 'proposed', 'shadow', day(2))], {
      creation_audit_pending: pending,
    });
    const before = structuredClone(r);
    const rep = await sweepDerivedAudits(depsOf(w, [r]));
    expect(rep.landed).toBe(2);
    const rows = await fileRows(w);
    const created = rows.find((x) => x.idem_key === pending.idem_key);
    expect(created).toEqual(
      expectRow(ID_A, {
        dim: 'lifecycle',
        from: 'none',
        to: 'proposed',
        at: pending.at,
        reason: 'ingested',
        idem_key: pending.idem_key,
      }),
    );
    expect(r, '扫描不改记录(待办清除归 settleCreationAudits)').toEqual(before);
  });

  it('sweep_window_truncated_entries_make_no_rows_no_error:窗口外(transitions_dropped)的条目不在权威源里 → 只补留存条目,不报错(契约豁免)(C12)', async () => {
    const w = await makeWorld('mem');
    const r = recOf(ID_A, [tr(7, 'shadow', 'canary', day(7))], { transitions_dropped: 12 });
    const rep = await sweepDerivedAudits(depsOf(w, [r]));
    expect(rep).toMatchObject({ derived: 1, landed: 1, failed: [] });
    expect(keysOf(await fileRows(w))).toEqual([hex16(7)]);
  });
});

describe('CAP-AS sweepDerivedAudits:窗口与保护标记行', () => {
  it('sweep_skips_rows_at_or_below_watermark:日 ≤ W 的缺行不补(只进汇总),W 之后的补(I3)', async () => {
    const w = await makeWorld('mem');
    await seed(w, FILES.compaction, jsonLine(compactionDoc('2026-11-05')));
    const records = [
      recOf(ID_A, [
        tr(1, 'proposed', 'shadow', day(2)),
        tr(2, 'shadow', 'canary', day(5)),
        tr(3, 'canary', 'stable', day(6)),
      ]),
    ];
    const rep = await sweepDerivedAudits(depsOf(w, records));
    expect(rep).toMatchObject({ sealed_skipped: 2, landed: 1, failed: [] });
    expect(keysOf(await fileRows(w))).toEqual([hex16(3)]);
  });

  it('sweep_never_lands_protection_rows:locator = protection 的派生行不补(保护标记只随终态批次落;扫描裸追加会破坏「账先审计后」)(I5)', async () => {
    const w = await makeWorld('mem');
    const entryRow: DerivedRow = {
      idem_key: hex16(1),
      row: expectRow(ID_A, tr(1, 'proposed', 'shadow', day(1))),
      locator: { kind: 'entry', ref: `${ID_A}:${hex16(1)}` },
    };
    const markRow: DerivedRow = {
      idem_key: hex16(2),
      row: {
        at: day(2),
        kind: 'reconcile',
        id: ID_A,
        dim: 'lifecycle',
        from: 'rolling_back',
        to: 'rolled_back',
        reason: 'protection_unknown_origin',
        idem_key: hex16(2),
      },
      locator: { kind: 'protection', ref: `${ID_A}:${hex16(2)}` },
    };
    const rep = await sweepDerivedAudits({
      held: w.store.held,
      appender: w.store.appender,
      source: { derivedThrough: async () => [entryRow, markRow] },
    });
    expect(rep).toMatchObject({ derived: 1, landed: 1 });
    expect(keysOf(await fileRows(w))).toEqual([hex16(1)]);
  });
});

describe('CAP-AS sweepDerivedAudits:fail-closed 与隔离', () => {
  it('sweep_group_failure_is_isolated:B 的组追加失败(audit_full)只让 B 失败,A 仍补行;失败进 report.failed(I6)', async () => {
    const w = await makeWorld('mem');
    const records = [
      recOf(ID_A, [tr(1, 'proposed', 'shadow', day(1))]),
      recOf(ID_B, [tr(2, 'proposed', 'shadow', day(2))]),
    ];
    const real = w.store.appender;
    const appender: AuditAppender = {
      appendObservation: real.appendObservation.bind(real),
      appendKeyed: (async (items: readonly RsiAuditLine[], origin: never) => {
        if (items.some((i) => i.id === ID_B)) throw new StoreError('audit_full');
        return real.appendKeyed(items, origin);
      }) as AuditAppender['appendKeyed'],
    };
    const rep = await sweepDerivedAudits({ ...depsOf(w, records), appender });
    expect(rep.landed).toBe(1);
    expect(rep.failed).toEqual([{ id: ID_B, code: 'audit_full' }]);
    expect(keysOf(await fileRows(w))).toEqual([hex16(1)]);
    // 下一轮(B 的故障消失)补齐,且不重复 A
    const again = await sweepDerivedAudits(depsOf(w, records));
    expect(again).toMatchObject({ landed: 1, present: 1, failed: [] });
    expect(keysOf(await fileRows(w))).toEqual([hex16(1), hex16(2)]);
  });

  it('sweep_non_store_error_propagates_and_lock_loss_is_not_swallowed:非 StoreError(含失锁)原样上抛,不记成 failed(I8)', async () => {
    const w = await makeWorld('mem');
    const records = [recOf(ID_A, [tr(1, 'proposed', 'shadow', day(1))])];
    w.personal.held = false; // 事务入口 `assertHeld` → RsiLockError('lock_lost')
    await expect(sweepDerivedAudits(depsOf(w, records))).rejects.toBeInstanceOf(RsiLockError);
    expect(await w.bytes(FILES.audit)).toBeNull();
    const w2 = await makeWorld('mem');
    const boom = new Error('boom');
    const appender: AuditAppender = {
      appendObservation: w2.store.appender.appendObservation.bind(w2.store.appender),
      appendKeyed: (async () => {
        throw boom;
      }) as AuditAppender['appendKeyed'],
    };
    await expect(sweepDerivedAudits({ ...depsOf(w2, records), appender })).rejects.toBe(boom);
  });

  it('sweep_authoritative_read_failure_throws_and_writes_nothing:权威记录读不出 → 抛 StoreError,审计文件不被创建(不以空集通过)(I7)', async () => {
    const w = await makeWorld('mem');
    const source = createReconcileSource({
      records: { readAll: async () => ({ kind: 'deferred' }) },
    });
    await expect(sweepDerivedAudits({ ...depsOf(w, []), source })).rejects.toMatchObject({
      code: 'store_io',
    });
    expect(await w.bytes(FILES.audit)).toBeNull();
  });

  it('sweep_bad_audit_file_throws_and_leaves_bytes:审计文件有坏行 → 抛 StoreError(audit_bad_line),字节不变(I7)', async () => {
    const w = await makeWorld('mem');
    await seed(w, FILES.audit, 'not json\n');
    const before = await w.bytes(FILES.audit);
    const records = [recOf(ID_A, [tr(1, 'proposed', 'shadow', day(1))])];
    await expect(sweepDerivedAudits(depsOf(w, records))).rejects.toMatchObject({
      code: 'audit_bad_line',
    });
    expectSameBytes(await w.bytes(FILES.audit), before);
  });
});

describe('CAP-AS sweepDerivedAudits:崩溃矩阵', () => {
  const records = (): PersonalLifecycleRecord[] => [
    recOf(ID_A, [tr(1, 'proposed', 'shadow', day(1)), tr(2, 'shadow', 'canary', day(2))]),
  ];

  it('C1_append_fails_before_write:追加前失败 → 该组 failed、零写入;下一轮补齐', async () => {
    const w = await makeWorld('mem');
    const real = w.store.appender;
    const appender: AuditAppender = {
      appendObservation: real.appendObservation.bind(real),
      appendKeyed: (async () => {
        throw new StoreError('store_io', 'injected');
      }) as AuditAppender['appendKeyed'],
    };
    const rep = await sweepDerivedAudits({ ...depsOf(w, records()), appender });
    expect(rep.failed).toEqual([{ id: ID_A, code: 'store_io' }]);
    expect(await w.bytes(FILES.audit)).toBeNull();
    expect(await sweepDerivedAudits(depsOf(w, records()))).toMatchObject({ landed: 2, failed: [] });
  });

  it('C2_response_lost_after_append:追加已落盘但响应丢失(抛错)→ 本轮记 failed;重扫 present、字节不变,每键恰一行', async () => {
    const w = await makeWorld('mem');
    const real = w.store.appender;
    const appender: AuditAppender = {
      appendObservation: real.appendObservation.bind(real),
      appendKeyed: (async (items: readonly RsiAuditLine[], origin: never) => {
        await real.appendKeyed(items, origin);
        throw new StoreError('store_io', 'lost_response');
      }) as AuditAppender['appendKeyed'],
    };
    const first = await sweepDerivedAudits({ ...depsOf(w, records()), appender });
    expect(first.failed).toHaveLength(1);
    const after = await w.bytes(FILES.audit);
    const again = await sweepDerivedAudits(depsOf(w, records()));
    expect(again).toMatchObject({ landed: 0, present: 2, failed: [] });
    expectSameBytes(await w.bytes(FILES.audit), after);
    expect(keysOf(await fileRows(w))).toEqual([hex16(1), hex16(2)]);
  });

  it('C3_torn_tail_is_repaired_then_rows_appended_once:撕裂尾(部分写)→ 追加前修尾,缺行恰补一份,已有行不重复', async () => {
    const w = await makeWorld('mem');
    await seed(w, FILES.audit, jsonLine(expectRow(ID_A, tr(1, 'proposed', 'shadow', day(1)))));
    await rawAppend(w, FILES.audit, '{"at":"2026-11-0');
    const rep = await sweepDerivedAudits(depsOf(w, records()));
    expect(rep).toMatchObject({ present: 1, landed: 1, failed: [] });
    const text = (await w.bytes(FILES.audit))?.toString('utf8') ?? '';
    expect(text.endsWith('\n')).toBe(true);
    expect(keysOf(await fileRows(w))).toEqual([hex16(1), hex16(2)]);
  });

  it('C4_audit_full_fails_the_group_and_writes_nothing:审计已满 → 该组 failed(audit_full),文件字节不变', async () => {
    const w = await makeWorld('mem');
    await seed(w, FILES.audit, fullAuditText());
    const before = await w.bytes(FILES.audit);
    const rep = await sweepDerivedAudits(depsOf(w, records()));
    expect(rep.failed).toEqual([{ id: ID_A, code: 'audit_full' }]);
    expect(rep.landed).toBe(0);
    expectSameBytes(await w.bytes(FILES.audit), before);
  });

  it('C5_watermark_advances_between_rounds:两轮之间 W 推进 → 新 W 之下的缺行转 sealed_skipped,不再追加;已落行保留', async () => {
    const w = await makeWorld('mem');
    const recs = records();
    // 第一轮只落 key1(模拟 key2 的补行还没轮到)
    await seed(w, FILES.audit, jsonLine(expectRow(ID_A, tr(1, 'proposed', 'shadow', day(1)))));
    await seed(w, FILES.compaction, jsonLine(compactionDoc('2026-11-02')));
    const rep = await sweepDerivedAudits(depsOf(w, recs));
    expect(rep).toMatchObject({ present: 1, sealed_skipped: 1, landed: 0 });
    expect(keysOf(await fileRows(w))).toEqual([hex16(1)]);
  });
});
