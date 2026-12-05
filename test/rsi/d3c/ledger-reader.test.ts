/**
 * D3c:`EffectsLedgerReader` 生产适配器工厂(`store/effects-ledger-reader.ts`)——真 `RsiStore`(内存 / 真文件系统同跑)。
 * 覆盖:缺失 = 虚拟空账(gen 0);读到存储核写入的账(含 near_fp);**无锁读**(两把锁都丢了也能读,不调用 assertHeld);
 * 损坏 / 不安全 / I/O 错误 = 抛(从不返回空账冒充成功);返回值是独立副本(调用方改写不影响后续读)。
 */
import { describe, expect, it } from 'vitest';
import { RSI_EFFECTS_FILE } from '../../../src/contracts/rsi-store.js';
import { StoreError } from '../../../src/rsi/store/errors.js';
import type { EffectsLedgerReader } from '../../../src/rsi/personal/facts/facts-ports.js';
import { makeEffectsLedgerReader } from '../../../src/rsi/store/effects-ledger-reader.js';
import {
  AT1,
  ID,
  SHA,
  faulty,
  makeWorld,
  meta,
  seed,
  type FsKind,
  type World,
} from '../store/store-fixture.js';

const KINDS: readonly FsKind[] = ['mem', 'real'];
const NEAR = ['00000001', '00000002'];

const readerOf = (w: World): EffectsLedgerReader => makeEffectsLedgerReader({ fs: w.fs });
const rejects = async (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => undefined,
    (e: unknown) => e,
  );

describe.each(KINDS)('EffectsLedgerReader(%s)', (kind) => {
  it('账文件缺失 = 虚拟空账(gen 0,四个数组为空)', async () => {
    const w = await makeWorld(kind);
    const l = await readerOf(w).read();
    expect(l).toMatchObject({
      schema_version: 1,
      gen: 0,
      blacklist: [],
      tombstones: [],
      cooldowns: [],
    });
  });

  it('读到存储核写入的账:黑名单项带 near_fp;读不取锁(两把锁都丢了仍可读,assertHeld 计数不增)', async () => {
    const w = await makeWorld(kind);
    await w.store.userVeto.veto(ID, SHA, meta(AT1, { near_fp: NEAR }));
    const asserts = w.rsi.asserts + w.personal.asserts;
    w.rsi.held = false;
    w.personal.held = false;
    const l = await readerOf(w).read();
    expect(l.gen).toBe(1);
    expect(l.blacklist).toHaveLength(1);
    expect(l.blacklist[0]).toMatchObject({ candidate_id: ID, content_sha256: SHA, near_fp: NEAR });
    expect(w.rsi.asserts + w.personal.asserts).toBe(asserts);
  });

  it('返回值是独立副本:改写返回对象不影响下一次读', async () => {
    const w = await makeWorld(kind);
    await w.store.userVeto.veto(ID, SHA, meta(AT1, { near_fp: NEAR }));
    const a = await readerOf(w).read();
    a.blacklist.length = 0;
    a.gen = 99;
    const b = await readerOf(w).read();
    expect(b.gen).toBe(1);
    expect(b.blacklist).toHaveLength(1);
  });

  it.each([
    ['非 JSON', 'not json'],
    ['schema 不符', JSON.stringify({ schema_version: 1 })],
    ['空对象', '{}'],
  ])('损坏的账:%s → 抛 state_invalid(不返回空账冒充成功)', async (_n, text) => {
    const w = await makeWorld(kind);
    await seed(w, RSI_EFFECTS_FILE, text);
    const e = await rejects(readerOf(w).read());
    expect(e).toBeInstanceOf(StoreError);
    expect((e as StoreError).code).toBe('state_invalid');
  });

  it('不安全文件 → state_invalid(仅内存世界构造);I/O 错误 → store_io', async () => {
    if (kind === 'mem') {
      const w = await makeWorld('mem');
      (w.raw as unknown as { unsafe: Set<string> }).unsafe.add(RSI_EFFECTS_FILE);
      expect(((await rejects(readerOf(w).read())) as StoreError).code).toBe('state_invalid');
    }
    const w2 = await makeWorld(kind, { wrap: (i) => faulty(i, [{ op: 'read', code: 'EIO' }]) });
    expect(((await rejects(readerOf(w2).read())) as StoreError).code).toBe('store_io');
  });
});
