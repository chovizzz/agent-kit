/**
 * CAP-LC(契约 W0-49 占位):命令侧 `consumers` 凭据不是手写自报,而由契约能力集推导;未接线 = fail-closed。
 *  I4 `consumersFor(wired)`:wired 同时含 `ledger_consume_ingest` 与 `ledger_consume_g4` ⇔ 提供 `{ledgerRead:'wired'}`,否则 `undefined`(`rsi veto` 退 1,`consumer=unwired`);
 *     fast-check 对 `RSI_ASSEMBLY_CAPS` 的任意子集成立(含「只有一键」的负例);
 *  I5 生产默认入参 = 契约生产集合;能力表两键为真且与契约集合逐项一致,D3-nf(W0-50 占位)起缺口为空(精确相等在 c1b / b1b / d3c / ed1 的钉表里)。
 * 真装配的 veto 退出码(含剥离 consumers 的对照)见 `asm/b-commands-real.test.ts` 的 CAP-LC 用例。
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  RSI_ASSEMBLY_CAPS,
  RSI_PRODUCTION_WIRED_CAPS,
} from '../../../src/contracts/rsi-phase-caps.js';
import { PRODUCTION_CAPABILITY_TABLE } from '../../../src/rsi/assemble-worker.js';
import { consumersFor } from '../../../src/rsi/assemble-write.js';

const KEYS = ['ledger_consume_ingest', 'ledger_consume_g4'] as const;

describe('I4 consumersFor:两键同在才提供(fail-closed)', () => {
  it('property:任意能力子集 → 提供 ⇔ 两键同在;只有一键 / 都没有 → undefined', () => {
    fc.assert(
      fc.property(fc.subarray([...RSI_ASSEMBLY_CAPS]), (subset) => {
        const set = new Set<string>(subset);
        const both = KEYS.every((k) => set.has(k));
        expect(consumersFor(set)).toEqual(both ? { ledgerRead: 'wired' } : undefined);
      }),
      { numRuns: 200 },
    );
  });

  it('逐点负例:只有 ingest / 只有 g4 / 空集 → 未提供;两键齐 → 提供', () => {
    expect(consumersFor(new Set(['ledger_consume_ingest']))).toBeUndefined();
    expect(consumersFor(new Set(['ledger_consume_g4']))).toBeUndefined();
    expect(consumersFor(new Set())).toBeUndefined();
    expect(consumersFor(new Set(KEYS))).toEqual({ ledgerRead: 'wired' });
  });
});

describe('I5 能力表与契约集合', () => {
  it('两键在生产能力表与契约生产集合里同为真;缺省入参 = 契约生产集合(生产提供 consumers)', () => {
    for (const k of KEYS) {
      expect(PRODUCTION_CAPABILITY_TABLE[k], k).toBe(true);
      expect(RSI_PRODUCTION_WIRED_CAPS.has(k), k).toBe(true);
    }
    expect(consumersFor()).toEqual({ ledgerRead: 'wired' });
    expect(consumersFor(RSI_PRODUCTION_WIRED_CAPS)).toEqual(consumersFor());
  });
});
