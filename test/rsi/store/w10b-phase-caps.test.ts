/**
 * W10b M0(W0-53 占位):V1b 的三项必备能力登记进能力闸。
 *  - 生产集合下:相位 1 缺口为空(行为不变),相位 2 缺口恰为三项、`assertPhaseCaps` 抛、worker 个人步不 eligible;
 *  - 三项不在 V1a;契约生产集合与装配能力表两侧都为假;
 *  - 属性:缺口随相位单调不减;三项只在相位 ≥ 2 出现;越界 / 非整数相位的缺口是任一合法相位缺口的超集(默认拒绝)。
 * 三项与相位下标都用**字面量**写,不从被测表反推(否则表写错时期望值跟着错)。
 */
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { RSI_AUTO_PHASE, RSI_AUTO_PHASE_ORDER } from '../../../src/contracts/rsi.js';
import {
  PhaseCapsMissingError,
  RSI_ASSEMBLY_CAPS,
  RSI_PHASE_REQUIRES,
  RSI_PRODUCTION_WIRED_CAPS,
  RSI_V1A_CAPS,
  assertPhaseCaps,
  missingPhaseCaps,
} from '../../../src/contracts/rsi-phase-caps.js';
import {
  PRODUCTION_CAPABILITY_TABLE,
  assembleWorkerStage,
} from '../../../src/rsi/assemble-worker.js';

const V1B = ['admission_wired', 'agent_version_source', 'pi_canary_variant'] as const;
/** V1b 的相位下标(字面量;`RSI_AUTO_PHASE_ORDER[2]` 由第一条用例核对) */
const V1B_PHASE = 2;
const LAST = RSI_AUTO_PHASE_ORDER.length - 1;

const wiredArb = fc.subarray([...RSI_ASSEMBLY_CAPS]).map((a) => new Set<string>(a));
const phaseArb = fc.integer({ min: 0, max: LAST });

describe('w10b_v1b_caps_registered:三项登记为 V1b 必备,登记时为假', () => {
  it('V1b 恰要求三项;V1a 不含任何一项;契约生产集合与装配能力表都没有它们', () => {
    expect(RSI_AUTO_PHASE_ORDER[V1B_PHASE]).toBe('V1b');
    expect([...RSI_PHASE_REQUIRES.V1b]).toEqual([...V1B]);
    for (const k of V1B) {
      expect([...RSI_ASSEMBLY_CAPS], k).toContain(k);
      expect([...RSI_V1A_CAPS] as string[], k).not.toContain(k);
      expect(RSI_PRODUCTION_WIRED_CAPS.has(k), k).toBe(false);
      expect(PRODUCTION_CAPABILITY_TABLE[k], k).toBe(false);
    }
    // V1a 的 18 项全为真:假的恰好只有三项
    expect(RSI_ASSEMBLY_CAPS.filter((k) => !PRODUCTION_CAPABILITY_TABLE[k])).toEqual([...V1B]);
  });

  it('w10b_phase2_blocked_in_production:生产集合下相位 1 放行,相位 2 缺口恰为三项、assertPhaseCaps 抛且 missing 精确相等、worker 个人步不 eligible', () => {
    expect(missingPhaseCaps(1)).toEqual([]);
    expect(assembleWorkerStage({ phase: 1 }).eligible()).toBe(true);
    for (let p = V1B_PHASE; p <= LAST; p++) {
      expect(missingPhaseCaps(p), String(p)).toEqual([...V1B]);
      expect(assembleWorkerStage({ phase: p }).eligible(), String(p)).toBe(false);
    }
    let thrown: unknown;
    try {
      assertPhaseCaps(V1B_PHASE);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(PhaseCapsMissingError);
    expect((thrown as PhaseCapsMissingError).missing).toEqual([...V1B]);
  });

  it('三项各缺一项都拦相位 2、不影响相位 1;三项齐全才放行(正向对照)', () => {
    const all = new Set<string>([...RSI_PRODUCTION_WIRED_CAPS, ...V1B]);
    expect(missingPhaseCaps(V1B_PHASE, all)).toEqual([]);
    expect(assembleWorkerStage({ phase: V1B_PHASE, wired: all }).eligible()).toBe(true);
    for (const k of V1B) {
      const w = new Set(all);
      w.delete(k);
      expect(missingPhaseCaps(V1B_PHASE, w), k).toEqual([k]);
      expect(assembleWorkerStage({ phase: V1B_PHASE, wired: w }).eligible(), k).toBe(false);
      expect(missingPhaseCaps(1, w), k).toEqual([]);
    }
  });

  it('当前相位常量下生产集合没有缺口(提相位的 PR 若不带齐能力,这里与 b1b-gate 同时变红)', () => {
    expect(missingPhaseCaps(RSI_AUTO_PHASE)).toEqual([]);
  });
});

describe('w10b_phase_gap_properties(fast-check)', () => {
  it('任意合法相位 p ≤ q 与任意已接线子集:p 的缺口 ⊆ q 的缺口(单调不减)', () => {
    fc.assert(
      fc.property(phaseArb, phaseArb, wiredArb, (a, b, wired) => {
        const [p, q] = a <= b ? [a, b] : [b, a];
        const later = new Set(missingPhaseCaps(q, wired));
        for (const c of missingPhaseCaps(p, wired)) expect(later.has(c)).toBe(true);
      }),
    );
  });

  it('任意合法相位与任意已接线子集:V1b 三项出现在缺口里 ⇔ 相位 ≥ 2 且该项未接线', () => {
    fc.assert(
      fc.property(phaseArb, wiredArb, (phase, wired) => {
        const missing = new Set<string>(missingPhaseCaps(phase, wired));
        for (const k of V1B) {
          expect(missing.has(k)).toBe(phase >= 2 && !wired.has(k));
        }
      }),
    );
  });

  it('缺口从不含已接线的键;越界 / 非整数相位的缺口 = 全部未接线的键,是任一合法相位缺口的超集', () => {
    const badArb = fc.oneof(
      fc.integer({ min: -1000, max: -1 }),
      fc.integer({ min: LAST + 1, max: 1000 }),
      fc.double({ min: 0.1, max: 8.9, noNaN: true }).filter((n) => !Number.isInteger(n)),
      fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
    );
    fc.assert(
      fc.property(badArb, phaseArb, wiredArb, (bad, phase, wired) => {
        const denied = missingPhaseCaps(bad, wired);
        expect(denied).toEqual(RSI_ASSEMBLY_CAPS.filter((c) => !wired.has(c)));
        const deniedSet = new Set(denied);
        for (const c of missingPhaseCaps(phase, wired)) {
          expect(wired.has(c)).toBe(false);
          expect(deniedSet.has(c)).toBe(true);
        }
      }),
    );
  });
});
