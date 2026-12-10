/**
 * D3c:创建审计的生产直连工厂(`store/creation-audit-sink.ts`)——真 `RsiStore`(内存 / 真文件系统同跑)。
 * 覆盖:区域内且每行 `at` = stamp → `first{region}`(区域随后自动关闭);无区域 / 区域已关 / `at` 与 stamp 不符 → `replay`(用**记录里的 at**,不是当前时钟);
 * `creation_audit_replay_uses_record_at`(真 RsiStore);重放零重复(first 之后 replay、replay 两次都只有一行);缺键 / 键冲突 → 抛且零写入;
 * `append`(无键)恒抛 `audit_key_missing`;`appendObservation` 经追加器规则;追踪器 `current()` 随区域关闭清空;stamp 之前的区域(`open`)不走 first。
 */
import { describe, expect, it } from 'vitest';
import type { RsiAuditLine } from '../../../src/contracts/rsi-personal.js';
import { creationAuditItems } from '../../../src/rsi/personal/creation-audit.js';
import { StoreError } from '../../../src/rsi/store/errors.js';
import { makeCreationAuditSink, trackRegions } from '../../../src/rsi/store/creation-audit-sink.js';
import { makeWorld as makeFactsWorld } from '../d1a/facts-world.js';
import {
  AT1,
  FILES,
  hex16,
  ID,
  makeWorld,
  obsRow,
  trow,
  type FsKind,
  type World,
} from '../store/store-fixture.js';

const K1 = hex16(1);
const K2 = hex16(2);
const K9 = hex16(9);
const KINDS: readonly FsKind[] = ['mem', 'real'];

const rows = async (w: World): Promise<RsiAuditLine[]> => {
  const t = (await w.bytes(FILES.audit))?.toString('utf8') ?? '';
  return t
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as RsiAuditLine);
};
const rejects = async (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => undefined,
    (e: unknown) => e,
  );

function wiring(w: World) {
  const tracker = trackRegions(() => w.store.seal.open(w.personal));
  const sink = makeCreationAuditSink({ appender: w.store.appender, regions: tracker });
  return { tracker, sink };
}

/** 真创建记录派生的审计项(唯一派生点 `creationAuditItems`):`at` = 记录里创建条目的时间,不是世界时钟 */
function creationItems() {
  const fw = makeFactsWorld();
  const items = creationAuditItems(fw.rec);
  if (items.length !== 1) throw new Error('夹具错误:应有一条创建审计');
  return {
    rec: fw.rec,
    items: items.map((i) => ({ line: i.line, idem_key: i.idem_key })),
    at: (items[0] as { line: RsiAuditLine }).line.at,
  };
}

describe.each(KINDS)('创建审计直连(%s)', (kind) => {
  it('first{region}:区域已 stamp 且行的 at = stamp → 落一行,区域随后自动关闭(tracker.current() 清空)', async () => {
    const w = await makeWorld(kind);
    const { tracker, sink } = wiring(w);
    const region = await tracker.open();
    const at = region.stampFirst(() => new Date(AT1));
    expect(at).toBe(AT1);
    expect(tracker.current()).toBe(region);
    await sink.appendKeyed?.([{ line: trow(K1, at), idem_key: K1 }]);
    expect((await rows(w)).map((r) => r.idem_key)).toEqual([K1]);
    expect(region.state).toBe('closed');
    expect(tracker.current()).toBeNull();
  });

  it('first 之后同一键再来(区域已关 → replay)= already,不重复', async () => {
    const w = await makeWorld(kind);
    const { tracker, sink } = wiring(w);
    const region = await tracker.open();
    const at = region.stampFirst(() => new Date(AT1));
    const item = { line: trow(K1, at), idem_key: K1 };
    await sink.appendKeyed?.([item]);
    await sink.appendKeyed?.([item]); // 区域已关 → replay
    expect(await rows(w)).toHaveLength(1);
  });

  it('creation_audit_replay_uses_record_at:无区域 → replay,行的 at = 记录里的创建条目时间(≠ 世界时钟);再来一次零重复', async () => {
    const w = await makeWorld(kind);
    const { sink } = wiring(w);
    const c = creationItems();
    expect(c.at).not.toBe(w.clock.iso);
    await sink.appendKeyed?.(c.items);
    const got = await rows(w);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ at: c.at, id: c.rec.id, idem_key: c.items[0]?.idem_key });
    await sink.appendKeyed?.(c.items);
    expect(await rows(w)).toHaveLength(1);
  });

  it('first 之后 replay 同一条创建审计:零重复(first / replay 共用同一个键空间)', async () => {
    const w = await makeWorld(kind);
    const { tracker, sink } = wiring(w);
    const c = creationItems();
    const region = await tracker.open();
    region.stampFirst(() => new Date(c.at));
    await sink.appendKeyed?.(c.items); // at = stamp → first
    expect(region.state).toBe('closed');
    await sink.appendKeyed?.(c.items); // 区域已关 → replay → already
    expect(await rows(w)).toHaveLength(1);
  });

  it('区域已打开但行的 at ≠ stamp:不走 first(不抛 stamp_mismatch),走 replay 落行;区域不被消耗(仍 stamped、仍开着)', async () => {
    const w = await makeWorld(kind);
    const { tracker, sink } = wiring(w);
    const region = await tracker.open();
    region.stampFirst(() => new Date('2026-11-15T09:00:00.000Z'));
    await sink.appendKeyed?.([{ line: trow(K1, AT1), idem_key: K1 }]);
    expect((await rows(w)).map((r) => r.idem_key)).toEqual([K1]);
    expect(region.state).toBe('stamped');
    expect(tracker.current()).toBe(region);
    region.close();
  });

  it('mixed_batch_not_all_stamped_uses_replay:混合时间批次(第一行 at = stamp、第二行 ≠ stamp)→ 整批走 replay,两行都落;区域未被消耗(仍 stamped、仍开着)', async () => {
    const w = await makeWorld(kind);
    const { tracker, sink } = wiring(w);
    const region = await tracker.open();
    const at = region.stampFirst(() => new Date(AT1));
    await sink.appendKeyed?.([
      { line: trow(K1, at), idem_key: K1 },
      { line: trow(K2, '2026-11-15T09:00:00.000Z'), idem_key: K2 },
    ]);
    expect((await rows(w)).map((r) => r.idem_key)).toEqual([K1, K2]);
    expect(region.state).toBe('stamped');
    expect(tracker.current()).toBe(region);
    region.close();
  });

  it('audit_mixed_batch_refused:批内行属不同候选 → audit_batch_mixed,零写入;区域不被消耗(D3d W0-40)', async () => {
    const w = await makeWorld(kind);
    const { tracker, sink } = wiring(w);
    const region = await tracker.open();
    const at = region.stampFirst(() => new Date(AT1));
    const e = await rejects(
      sink.appendKeyed?.([
        { line: trow(K1, at), idem_key: K1 },
        { line: trow(K2, at, { id: 'cand-other' }), idem_key: K2 },
      ]) ?? Promise.resolve(),
    );
    expect((e as StoreError).code).toBe('audit_batch_mixed');
    expect(await w.bytes(FILES.audit)).toBeNull();
    expect(region.state).toBe('stamped');
    region.close();
  });

  it('区域已打开但尚未 stamp(state = open):不走 first,走 replay', async () => {
    const w = await makeWorld(kind);
    const { tracker, sink } = wiring(w);
    const region = await tracker.open();
    expect(region.state).toBe('open');
    await sink.appendKeyed?.([{ line: trow(K1, AT1), idem_key: K1 }]);
    expect(region.state).toBe('open');
    expect((await rows(w)).map((r) => r.idem_key)).toEqual([K1]);
    region.close();
  });

  it('缺 idem_key → audit_key_missing,零写入;行里的键与 item 键不一致 → audit_key_conflict,零写入', async () => {
    const w = await makeWorld(kind);
    const { sink } = wiring(w);
    const e1 = await rejects(
      sink.appendKeyed?.([{ line: trow(K1, AT1) }] as never) ?? Promise.resolve(),
    );
    expect((e1 as StoreError).code).toBe('audit_key_missing');
    const e2 = await rejects(
      sink.appendKeyed?.([{ line: trow(K1, AT1), idem_key: K2 }]) ?? Promise.resolve(),
    );
    expect((e2 as StoreError).code).toBe('audit_key_conflict');
    expect(await w.bytes(FILES.audit)).toBeNull();
  });

  it('空批 = 不写;append(无键)恒抛 audit_key_missing;appendObservation 经追加器(观察行落,带键行 / 转移行被拒)', async () => {
    const w = await makeWorld(kind);
    const { sink } = wiring(w);
    await sink.appendKeyed?.([]);
    expect(await w.bytes(FILES.audit)).toBeNull();
    const e = await rejects(sink.append([trow(K1, AT1)]));
    expect((e as StoreError).code).toBe('audit_key_missing');
    await sink.appendObservation?.(obsRow());
    expect(await rows(w)).toHaveLength(1);
    const bad = await rejects(sink.appendObservation?.(trow(K9, AT1)) ?? Promise.resolve());
    expect(bad).toBeInstanceOf(StoreError);
    expect(await rows(w)).toHaveLength(1);
  });

  it('追踪器:从未打开 = null;包住的是同一个真区域(返回值就是 open 的结果,不是包装);关闭后 current() = null', async () => {
    const w = await makeWorld(kind);
    const { tracker } = wiring(w);
    expect(tracker.current()).toBeNull();
    const r = await tracker.open();
    expect(tracker.current()).toBe(r);
    r.close();
    expect(tracker.current()).toBeNull();
    expect(ID).toBe('ra_0123456789ab');
  });
});

describe('已 stamp 区域的取戳失败原样传播(验收评审中 2)', () => {
  it.each(['stamped', 'source_committed'] as const)(
    'creation_audit_stamp_error_propagates_%s:区域自报该状态而 stampFirst 抛 stamp_mismatch → 原样抛,追加器零调用(不降级为 replay)',
    async (state) => {
      const calls: string[] = [];
      const boom = new StoreError('stamp_mismatch', 'region_incoherent');
      const region = {
        state,
        watermark: null,
        stampFirst: () => {
          throw boom;
        },
        markSourceCommitted: () => undefined,
        close: () => undefined,
      };
      const sink = makeCreationAuditSink({
        appender: {
          appendKeyed: async () => {
            calls.push('appendKeyed');
            return 'appended' as never;
          },
          appendObservation: async () => {
            calls.push('appendObservation');
            return 'appended' as const;
          },
        },
        regions: { current: () => region },
      });
      const e = await rejects(
        sink.appendKeyed?.([{ line: trow(K1, AT1), idem_key: K1 }]) as Promise<unknown>,
      );
      expect(e).toBe(boom);
      expect(calls).toEqual([]);
    },
  );

  it('对照:区域状态为 open(未 stamp)仍走 replay,不调 stampFirst', async () => {
    const calls: unknown[] = [];
    let stamps = 0;
    const region = {
      state: 'open' as const,
      watermark: null,
      stampFirst: () => {
        stamps++;
        throw new Error('不该被调用');
      },
      markSourceCommitted: () => undefined,
      close: () => undefined,
    };
    const sink = makeCreationAuditSink({
      appender: {
        appendKeyed: async (_l, origin) => {
          calls.push(origin.kind);
          return 'appended' as never;
        },
        appendObservation: async () => 'appended' as const,
      },
      regions: { current: () => region },
    });
    await sink.appendKeyed?.([{ line: trow(K1, AT1), idem_key: K1 }]);
    expect(calls).toEqual(['replay']);
    expect(stamps).toBe(0);
  });
});
