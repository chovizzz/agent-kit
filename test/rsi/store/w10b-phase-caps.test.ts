/**
 * W10b M0(W0-53 占位):V1b 的必备能力登记进能力闸(M0 六项,M4 补登三项)。
 *  - 生产集合下:相位 1 缺口为空,相位 2 缺口恰为尚未置真的两项、`assertPhaseCaps` 抛、worker 个人步不 eligible;
 *  - 九项不在 V1a;M3 起 `admission_wired`、M4 起 `grant_input_source` / `growth_guard` / `judge_source`、M4b 起 `shadow_counts_source` / `deployed_residents`、M4c 起 `canary_grant_durable` 在契约生产集合与装配能力表两侧都为真,其余两项两侧都为假;
 *  - 属性:缺口随相位单调不减;九项只在相位 ≥ 2 出现;越界 / 非整数相位的缺口是任一合法相位缺口的超集(默认拒绝)。
 * 键、数量与相位下标都用**字面量**写,不从被测表反推(否则表写错时期望值跟着错)。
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

const V1B = [
  'admission_wired',
  'agent_version_source',
  'pi_canary_variant',
  'grant_input_source',
  'growth_guard',
  'judge_source',
  'canary_grant_durable',
  'shadow_counts_source',
  'deployed_residents',
] as const;
/** M4 置真的三项;字面量 */
const M4 = ['grant_input_source', 'growth_guard', 'judge_source'] as const;
/** M4b 置真的两项;字面量 */
const M4B = ['shadow_counts_source', 'deployed_residents'] as const;
/** M4c 置真的一项;字面量 */
const M4C = ['canary_grant_durable'] as const;
/** 已置真的七项(M3 一项 + M4 三项 + M4b 两项 + M4c 一项) */
const DONE = ['admission_wired', ...M4, ...M4B, ...M4C] as const;
/** 尚未置真的两项(等真机实测);字面量,按能力全集的顺序 */
const PENDING = ['agent_version_source', 'pi_canary_variant'] as const;
/** V1b 的相位下标(字面量;`RSI_AUTO_PHASE_ORDER[2]` 由第一条用例核对) */
const V1B_PHASE = 2;
const LAST = RSI_AUTO_PHASE_ORDER.length - 1;

const wiredArb = fc.subarray([...RSI_ASSEMBLY_CAPS]).map((a) => new Set<string>(a));
const phaseArb = fc.integer({ min: 0, max: LAST });

describe('w10b_v1b_caps_registered:九项登记为 V1b 必备;M3 一项、M4 三项、M4b 两项与 M4c 一项已置真', () => {
  it('V1b 恰要求九项;V1a 不含任何一项;契约生产集合与装配能力表两侧一致:已置真的七项为真,其余两项为假', () => {
    expect(RSI_AUTO_PHASE_ORDER[V1B_PHASE]).toBe('V1b');
    expect([...RSI_PHASE_REQUIRES.V1b]).toEqual([...V1B]);
    for (const k of V1B) {
      expect([...RSI_ASSEMBLY_CAPS], k).toContain(k);
      expect([...RSI_V1A_CAPS] as string[], k).not.toContain(k);
    }
    for (const k of DONE) {
      expect(RSI_PRODUCTION_WIRED_CAPS.has(k), k).toBe(true);
      expect(PRODUCTION_CAPABILITY_TABLE[k], k).toBe(true);
    }
    for (const k of PENDING) {
      expect(RSI_PRODUCTION_WIRED_CAPS.has(k), k).toBe(false);
      expect(PRODUCTION_CAPABILITY_TABLE[k], k).toBe(false);
    }
    expect(RSI_PHASE_REQUIRES.V1b.length).toBe(9);
    expect(RSI_ASSEMBLY_CAPS.length).toBe(27);
    // V1a 的 18 项全为真:假的恰好只有这两项
    expect(RSI_ASSEMBLY_CAPS.filter((k) => !PRODUCTION_CAPABILITY_TABLE[k])).toEqual([...PENDING]);
  });

  it('w10b_phase2_blocked_in_production:生产集合下相位 1 放行,相位 2 缺口恰为两项、assertPhaseCaps 抛且 missing 精确相等、worker 个人步不 eligible', () => {
    expect(missingPhaseCaps(1)).toEqual([]);
    expect(assembleWorkerStage({ phase: 1 }).eligible()).toBe(true);
    for (let p = V1B_PHASE; p <= LAST; p++) {
      expect(missingPhaseCaps(p), String(p)).toEqual([...PENDING]);
      expect(assembleWorkerStage({ phase: p }).eligible(), String(p)).toBe(false);
    }
    let thrown: unknown;
    try {
      assertPhaseCaps(V1B_PHASE);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(PhaseCapsMissingError);
    expect((thrown as PhaseCapsMissingError).missing).toEqual([...PENDING]);
  });

  it('九项各缺一项都拦相位 2、不影响相位 1;九项齐全才放行(正向对照)', () => {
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

  it('w10b_m1_m3_alone_do_not_open_phase2:M1–M3 的三项置真后,授予来源与两项授予路径证据仍拦住相位 2', () => {
    const w = new Set<string>([
      ...RSI_PRODUCTION_WIRED_CAPS,
      'admission_wired',
      'agent_version_source',
      'pi_canary_variant',
      // M4 补登的三键不属本例要隔离的对象,一并给上
      ...M4C,
      ...M4B,
    ]);
    // 生产集合自 M4 起已含这三项:先去掉,还原成「只有 M1–M3」
    for (const k of M4) w.delete(k);
    expect(missingPhaseCaps(2, w)).toEqual(['grant_input_source', 'growth_guard', 'judge_source']);
    expect(assembleWorkerStage({ phase: 2, wired: w }).eligible()).toBe(false);
    // 授予输入与正文的来源单独成键:其余全齐、只缺它,仍不放行
    w.add('growth_guard');
    w.add('judge_source');
    expect(missingPhaseCaps(2, w)).toEqual(['grant_input_source']);
    expect(assembleWorkerStage({ phase: 2, wired: w }).eligible()).toBe(false);
  });

  it('w10b_last_two_gaps:生产集合补上两项真机键就没有缺口;只补一项仍拦住相位 2', () => {
    const full = new Set<string>([...RSI_PRODUCTION_WIRED_CAPS, ...PENDING]);
    expect(missingPhaseCaps(2, full)).toEqual([]);
    expect(assembleWorkerStage({ phase: 2, wired: full }).eligible()).toBe(true);
    for (const k of PENDING) {
      const w = new Set<string>([...RSI_PRODUCTION_WIRED_CAPS, k]);
      expect(missingPhaseCaps(2, w), k).toEqual(PENDING.filter((x) => x !== k));
      expect(assembleWorkerStage({ phase: 2, wired: w }).eligible(), k).toBe(false);
    }
  });

  it('w10b_m4c_key_blocks_phase2:其余八项齐全、只缺授予的持续性 → 相位 2 仍不放行', () => {
    const w = new Set<string>([...RSI_PRODUCTION_WIRED_CAPS, ...PENDING]);
    w.delete('canary_grant_durable');
    expect(missingPhaseCaps(2, w)).toEqual(['canary_grant_durable']);
    expect(assembleWorkerStage({ phase: 2, wired: w }).eligible()).toBe(false);
  });

  it('w10b_m4b_keys_block_phase2:其余八项齐全、只缺 M4b 两项之一 → 相位 2 仍不放行', () => {
    for (const k of M4B) {
      const w = new Set<string>([...RSI_PRODUCTION_WIRED_CAPS, ...PENDING]);
      w.delete(k);
      expect(missingPhaseCaps(2, w), k).toEqual([k]);
      expect(assembleWorkerStage({ phase: 2, wired: w }).eligible(), k).toBe(false);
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
        const later = new Set(missingPhaseCaps(Math.max(a, b), wired));
        for (const c of missingPhaseCaps(Math.min(a, b), wired)) expect(later.has(c)).toBe(true);
      }),
    );
  });

  it('任意合法相位与任意已接线子集:V1b 九项出现在缺口里 ⇔ 相位 ≥ 2 且该项未接线', () => {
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
