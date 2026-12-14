/**
 * CAP-B2(W0-46 订正):replay 专用 resolver 在**单次装配内**惰性建一次经校验的键索引。
 * 钉住:底层读次数 = 1、校验(`PersonalLifecycleRecordSchema.safeParse`)次数 = 记录数(只一轮,不随待 replay 行数增长)、
 * 构建失败固定(同 snapshot 语义,不跨装配)、跨装配重建、首条命中语义、压缩源(未包快照)继续每次重读重校验。
 * 差分:对任意记录集与键序列,索引版(包快照)与原版(未包,逐次全量重读)的 resolve 结果序列逐项相等(含抛错的码)。
 */
import * as fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PersonalLifecycleRecordSchema } from '../../../src/contracts/rsi-personal.js';
import { createReconcileSource } from '../../../src/rsi/store/reconcile-source.js';
import { snapshotRecordsPort } from '../../../src/rsi/store/records-snapshot.js';
import { fakeRecords, terminalRecord } from './b1b-fixture.js';
import { ID, ID2, SHA, hex16 } from './store-fixture.js';

afterEach(() => vi.restoreAllMocks());

const LOC = { kind: 'entry', ref: 'x:y' } as const;
const recs = () => [
  terminalRecord(ID, SHA, [hex16(0xa1), hex16(0xa2)]),
  terminalRecord(ID2, SHA, [hex16(0xb1), hex16(0xb2)]),
  terminalRecord('ra_111111111111', SHA, [hex16(0xc1), hex16(0xc2)]),
];
const validations = () => vi.spyOn(PersonalLifecycleRecordSchema, 'safeParse');

describe('replay 索引:读 / 校验 / 构建次数', () => {
  it('many_rows_one_read_one_validation_round:多条待 replay 行,底层读 1 次,每条记录只校验 1 次', async () => {
    const records = fakeRecords(recs());
    const spy = validations();
    const src = createReconcileSource({ records: snapshotRecordsPort(records) });
    const keys = [0xa1, 0xa2, 0xb1, 0xb2, 0xc1, 0xc2, 0xdead, 0xa1].map(hex16);
    for (const k of keys) await src.resolve(LOC, k);
    expect(records.reads).toBe(1);
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it('concurrent_resolves_build_once:并发 resolve 共享同一次构建', async () => {
    const records = fakeRecords(recs());
    const spy = validations();
    const src = createReconcileSource({ records: snapshotRecordsPort(records) });
    await Promise.all([0xa1, 0xb2, 0xc1, 0xdead].map((k) => src.resolve(LOC, hex16(k))));
    expect(records.reads).toBe(1);
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it('invalid_locator_builds_nothing:locator 不合规时不读不建(与原版一致)', async () => {
    const records = fakeRecords(recs());
    const src = createReconcileSource({ records: snapshotRecordsPort(records) });
    expect(await src.resolve({ kind: 'bogus', ref: 'x' }, hex16(0xa1))).toBeNull();
    expect(await src.resolve({ kind: 'entry', ref: '' }, hex16(0xa1))).toBeNull();
    expect(records.reads).toBe(0);
  });

  it('rebuilt_per_assembly:不同装配(新包装实例)各建各的,不跨装配', async () => {
    const records = fakeRecords(recs());
    const spy = validations();
    for (let i = 0; i < 2; i++) {
      const src = createReconcileSource({ records: snapshotRecordsPort(records) });
      await src.resolve(LOC, hex16(0xa1));
      await src.resolve(LOC, hex16(0xb1));
    }
    expect(records.reads).toBe(2);
    expect(spy).toHaveBeenCalledTimes(6);
  });

  it('unwrapped_source_revalidates_each_call:未包快照的来源(压缩源口径)每次调用重读并重校验', async () => {
    const records = fakeRecords(recs());
    const spy = validations();
    const src = createReconcileSource({ records });
    for (let i = 0; i < 3; i++) await src.resolve(LOC, hex16(0xdead));
    expect(records.reads).toBe(3);
    expect(spy).toHaveBeenCalledTimes(9);
  });
});

describe('replay 索引:构建失败固定', () => {
  it('build_failure_pinned_non_ok:首次读非 ok,之后即使底层恢复也仍是同一个 store_io,不重读不重建', async () => {
    const records = fakeRecords(recs());
    records.failKind = 'invalid';
    const spy = validations();
    const src = createReconcileSource({ records: snapshotRecordsPort(records) });
    await expect(src.resolve(LOC, hex16(0xa1))).rejects.toMatchObject({ code: 'store_io' });
    records.failKind = null;
    for (let i = 0; i < 3; i++) {
      await expect(src.resolve(LOC, hex16(0xa1))).rejects.toMatchObject({ code: 'store_io' });
    }
    expect(records.reads).toBe(1);
    expect(spy).not.toHaveBeenCalled();
  });

  it('build_failure_pinned_invalid_record:记录不合规 = state_invalid,固定;底层随后被修好也不翻转', async () => {
    const records = fakeRecords(recs());
    const bad = { ...recs()[0], lifecycle: 'no_such_state' };
    records.list = [bad as never, ...recs().slice(1)];
    const spy = validations();
    const src = createReconcileSource({ records: snapshotRecordsPort(records) });
    await expect(src.resolve(LOC, hex16(0xb1))).rejects.toMatchObject({ code: 'state_invalid' });
    records.list = recs();
    await expect(src.resolve(LOC, hex16(0xb1))).rejects.toMatchObject({ code: 'state_invalid' });
    await expect(src.resolve(LOC, hex16(0xa1))).rejects.toMatchObject({ code: 'state_invalid' });
    expect(records.reads).toBe(1);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('failure_not_carried_across_assemblies:新装配不继承上一装配的失败', async () => {
    const records = fakeRecords(recs());
    records.failKind = 'invalid';
    const a = createReconcileSource({ records: snapshotRecordsPort(records) });
    await expect(a.resolve(LOC, hex16(0xa1))).rejects.toMatchObject({ code: 'store_io' });
    records.failKind = null;
    const b = createReconcileSource({ records: snapshotRecordsPort(records) });
    expect((await b.resolve(LOC, hex16(0xa1)))?.idem_key).toBe(hex16(0xa1));
  });
});

describe('replay 索引:语义', () => {
  it('first_hit_wins:同键出现在多条记录里,取按 id 排序后的第一条记录的行', async () => {
    const shared = hex16(0xee);
    const a = terminalRecord('ra_aaaaaaaaaaaa', SHA, [shared, hex16(0x01)]);
    const z = terminalRecord('ra_zzzzzzzzzzzz', SHA, [shared, hex16(0x02)]);
    const src = createReconcileSource({ records: snapshotRecordsPort(fakeRecords([z, a])) });
    expect((await src.resolve(LOC, shared))?.row.id).toBe('ra_aaaaaaaaaaaa');
  });

  it('returned_row_is_not_shared_mutable_state:调用方改返回值不污染索引', async () => {
    const src = createReconcileSource({ records: snapshotRecordsPort(fakeRecords(recs())) });
    const first = await src.resolve(LOC, hex16(0xa1));
    (first as { row: { reason: string } }).row.reason = 'tampered';
    expect((await src.resolve(LOC, hex16(0xa1)))?.row.reason).not.toBe('tampered');
  });
});

describe('replay 索引:与原版逐项相等(属性)', () => {
  const idArb = fc.constantFrom('ra_aaaaaaaaaaaa', 'ra_bbbbbbbbbbbb', 'ra_cccccccccccc', ID, ID2);
  // 键取小空间,保证跨记录同键(首条命中)与命中 / 未命中都被覆盖
  const keyArb = fc.integer({ min: 1, max: 12 }).map(hex16);
  const recArb = fc
    .tuple(idArb, fc.uniqueArray(keyArb, { minLength: 2, maxLength: 2 }))
    .map(([id, ks]) => terminalRecord(id, SHA, [ks[0] as string, ks[1] as string]));
  const locArb = fc.constantFrom(
    { kind: 'entry', ref: 'x:y' },
    { kind: 'protection', ref: 'x:y' },
    { kind: 'effects', ref: 'x:y' },
    { kind: 'bogus', ref: 'x:y' },
    { kind: 'entry', ref: '' },
  );
  const callArb = fc.tuple(locArb, fc.oneof(keyArb, fc.constant(hex16(0xdead))));
  const passesLocator = (l: { kind: string; ref: string }): boolean =>
    ['entry', 'protection', 'effects'].includes(l.kind) && l.ref !== '';

  const run = async (
    s: ReturnType<typeof createReconcileSource>,
    calls: readonly (readonly [{ kind: string; ref: string }, string])[],
  ) => {
    const out: unknown[] = [];
    for (const [loc, k] of calls) {
      try {
        out.push(await s.resolve(loc, k));
      } catch (e) {
        out.push({ threw: (e as { code?: string }).code ?? 'other' });
      }
    }
    return out;
  };

  it('property_indexed_equals_original:任意记录集(含坏记录 / 读失败)与键序列,结果序列相等', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(recArb, { maxLength: 6 }),
        fc.array(callArb, { maxLength: 12 }),
        fc.constantFrom<'ok' | 'bad_record' | 'fail' | 'throw'>(
          'ok',
          'ok',
          'bad_record',
          'fail',
          'throw',
        ),
        async (list, calls, mode) => {
          const mk = () => {
            const f = fakeRecords(list.slice());
            if (mode === 'bad_record' && list.length > 0) {
              f.list = [{ ...list[0], lifecycle: 'no_such_state' } as never, ...list.slice(1)];
            }
            if (mode === 'fail') f.failKind = 'invalid';
            if (mode === 'throw') f.throws = new Error('io');
            return f;
          };
          const original = await run(createReconcileSource({ records: mk() }), calls);
          const raw = mk();
          const indexed = await run(
            createReconcileSource({ records: snapshotRecordsPort(raw) }),
            calls,
          );
          expect(indexed).toEqual(original);
          expect(raw.reads).toBe(calls.some(([l]) => passesLocator(l)) ? 1 : 0);
        },
      ),
      { numRuns: 150 },
    );
  });
});
