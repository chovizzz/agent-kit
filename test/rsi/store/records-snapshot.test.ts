/**
 * `snapshotRecordsPort`(CAP-B r4;W0-46 第 2 条):单次装配内权威记录只真读一次;失败连同失败一起固定;不同包装实例互不共享(不跨装配缓存)。
 * 与 `createReconcileSource` 的组合:同一份快照下多次 `resolve` 只读一次,而未包装的来源仍每次重读(压缩器用的口径不变)。
 */
import { describe, expect, it } from 'vitest';
import { StoreError } from '../../../src/rsi/store/errors.js';
import { createReconcileSource } from '../../../src/rsi/store/reconcile-source.js';
import { snapshotRecordsPort } from '../../../src/rsi/store/records-snapshot.js';
import { rec } from '../personal/transition-fixture.js';

const counting = (
  result: () => Promise<{ kind: 'ok'; value: readonly unknown[] } | { kind: string }>,
) => {
  const port = {
    reads: 0,
    readAll: async () => {
      port.reads += 1;
      return result();
    },
  };
  return port;
};

describe('snapshotRecordsPort', () => {
  it('snapshot_reads_once:同一实例多次 readAll 只真读一次,结果同一份', async () => {
    const inner = counting(async () => ({ kind: 'ok', value: [1, 2] }));
    const p = snapshotRecordsPort(inner);
    const a = await p.readAll();
    const b = await p.readAll();
    expect(inner.reads).toBe(1);
    expect(b).toBe(a);
  });

  it('snapshot_pins_non_ok:非 ok 的读结果也固定,后续调用不再重读(整体失败,不会第二次恰好读成功)', async () => {
    let n = 0;
    const inner = counting(async () =>
      ++n === 1 ? { kind: 'invalid' } : { kind: 'ok', value: [] },
    );
    const p = snapshotRecordsPort(inner);
    expect(await p.readAll()).toEqual({ kind: 'invalid' });
    expect(await p.readAll()).toEqual({ kind: 'invalid' });
    expect(inner.reads).toBe(1);
  });

  it('snapshot_pins_rejection:读抛错也固定;经 createReconcileSource 折成 store_io,每次 resolve 同一个失败', async () => {
    let n = 0;
    const inner = counting(async () => {
      if (++n === 1) throw new Error('io');
      return { kind: 'ok', value: [] };
    });
    const src = createReconcileSource({ records: snapshotRecordsPort(inner) });
    for (let i = 0; i < 3; i++) {
      await expect(src.resolve({ kind: 'entry', ref: 'x:y' }, 'k')).rejects.toMatchObject({
        code: 'store_io',
      });
    }
    expect(inner.reads).toBe(1);
  });

  it('snapshot_not_shared_across_instances:每个包装实例各读各的(失效边界 = 一次装配,不跨装配缓存)', async () => {
    const inner = counting(async () => ({ kind: 'ok', value: [] }));
    await snapshotRecordsPort(inner).readAll();
    await snapshotRecordsPort(inner).readAll();
    expect(inner.reads).toBe(2);
  });

  it('resolve_many_with_snapshot_reads_once_unwrapped_rereads:包快照的来源多次 resolve 只读一次;不包的来源每次重读', async () => {
    const r = rec('shadow');
    const mk = () => counting(async () => ({ kind: 'ok', value: [r] }));
    const loc = { kind: 'entry', ref: `${r.id}:x` } as const;
    const snap = mk();
    const s1 = createReconcileSource({ records: snapshotRecordsPort(snap) });
    for (let i = 0; i < 4; i++) await s1.resolve(loc, 'nope');
    expect(snap.reads).toBe(1);
    const raw = mk();
    const s2 = createReconcileSource({ records: raw });
    for (let i = 0; i < 4; i++) await s2.resolve(loc, 'nope');
    expect(raw.reads).toBe(4);
  });

  it('snapshot_concurrent_calls_share_one_read:并发调用共享同一次读', async () => {
    const inner = counting(async () => ({ kind: 'ok', value: [] }));
    const p = snapshotRecordsPort(inner);
    await Promise.all([p.readAll(), p.readAll(), p.readAll()]);
    expect(inner.reads).toBe(1);
  });

  it('store_error_type_is_preserved:抛 StoreError 时原码透出', async () => {
    const inner = counting(async () => {
      throw new StoreError('state_invalid', 'x');
    });
    const src = createReconcileSource({ records: snapshotRecordsPort(inner) });
    await expect(src.resolve({ kind: 'entry', ref: 'a:b' }, 'k')).rejects.toMatchObject({
      code: 'state_invalid',
    });
  });
});
