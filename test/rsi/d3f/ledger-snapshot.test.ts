/**
 * D3f 第 3 轮:命令路径的账读口 `readLedgerSnapshot`(store/ledger-snapshot.ts)与 S3 装配用的 `makeEffectsLedgerReader(...).read()` 等价
 * (缺失 = 虚拟空账 gen 0;存储核写入的账读得到;损坏 = 两者同样抛);并钉住它不把登记的工厂带进命令入口闭包。
 */
import { describe, expect, it } from 'vitest';
import { makeEffectsLedgerReader } from '../../../src/rsi/store/effects-ledger-reader.js';
import { readLedgerSnapshot } from '../../../src/rsi/store/ledger-snapshot.js';
import { closureOf } from '../closure-util.js';
import { AT1, ID, SHA, makeWorld, meta, type FsKind } from '../store/store-fixture.js';

const KINDS: readonly FsKind[] = ['mem', 'real'];

describe.each(KINDS)('readLedgerSnapshot 与 makeEffectsLedgerReader 等价(%s)', (kind) => {
  it('账缺失:两者都是 gen 0 的虚拟空账', async () => {
    const w = await makeWorld(kind);
    const a = await readLedgerSnapshot(w.fs);
    expect(a).toEqual(await makeEffectsLedgerReader({ fs: w.fs }).read());
    expect(a.gen).toBe(0);
  });
  it('存储核写过账:两者读到同一份', async () => {
    const w = await makeWorld(kind);
    await w.store.userVeto.veto(ID, SHA, meta(AT1, { near_fp: ['00000001', '00000002'] }));
    const a = await readLedgerSnapshot(w.fs);
    expect(a).toEqual(await makeEffectsLedgerReader({ fs: w.fs }).read());
    expect(a.gen).toBe(1);
    expect(a.blacklist).toHaveLength(1);
  });
});

describe('闭包', () => {
  it('ledger-snapshot.ts 的闭包(含类型)不含 effects-ledger-reader.ts', () => {
    for (const includeTypes of [false, true]) {
      const c = closureOf(['src/rsi/store/ledger-snapshot.ts'], { includeTypes });
      expect(c.files.has('src/rsi/store/ledger-snapshot.ts')).toBe(true);
      expect(c.files.has('src/rsi/store/effects-ledger-reader.ts')).toBe(false);
    }
  });
});
