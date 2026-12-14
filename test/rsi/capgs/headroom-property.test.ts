/**
 * CAP-GS A:余量守卫的属性测试(fast-check)。
 *  P1 阈值边界单调:任一维度用量只增不减,`blocked` 不会由真变假;
 *  P2 与手写参考实现逐点相等(`blocked ⇔ 存在维度 used ≥ 手写软线`,dims 顺序 = 维度全集顺序);
 *  P3 只挡增影响:对任意用量 × `GROWTH_OPS` 全集,以真 `evaluateGrowth`(其余闸全绿,G5 barrier = 守卫判定)求值,
 *     `store_full` ⇔ 超线 ∧ 该 op 的 G5 为 on;被挡 op 集合恰为手写的 5 个(bootstrap 不增账,G5 off,是已知边界);
 *     超线时没有任何 op 得到「放行之外的别的码」(守卫只产出 store_full)。
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  GROWTH_OPS,
  OP_CHECK_PROFILE,
  evaluateGrowth,
  isGrowthPass,
  type GrowthReq,
} from '../../../src/rsi/personal/stage/growth.js';
import {
  STORAGE_DIMS,
  storageGuardVerdict,
  type StorageDim,
  type StorageUse,
} from '../../../src/rsi/store/headroom.js';
import { STAGE_ALL, cand, openBoth, readers } from '../stage/c1-fixture.js';

/** 手写参考:软线(硬线 × 0.9;字节维度为实数) */
const REF_SOFT: Readonly<Record<StorageDim, number>> = {
  blacklist: 900,
  tombstones: 4500,
  cooldowns: 1800,
  effects_bytes: 7549747.2,
  audit_rows: 18000,
};
/** 手写:G5 为 on 的 op(增影响;bootstrap 的 G5 为 off) */
const G5_ON = ['candidate_create', 'admission', 'shadow_to_canary', 'grant', 'deploy_inject'];

const useArb: fc.Arbitrary<StorageUse> = fc.record({
  blacklist: fc.integer({ min: 0, max: 1200 }),
  tombstones: fc.integer({ min: 0, max: 6000 }),
  cooldowns: fc.integer({ min: 0, max: 2400 }),
  effects_bytes: fc.integer({ min: 0, max: 9_000_000 }),
  audit_rows: fc.integer({ min: 0, max: 22000 }),
});
const dimArb = fc.constantFrom(...STORAGE_DIMS);
const blocked = (u: StorageUse): boolean => !storageGuardVerdict(u).ok;

const reqOf = (op: GrowthReq['op']): GrowthReq =>
  op === 'shadow_to_canary' || op === 'grant' || op === 'deploy_inject'
    ? { op, cand: cand() }
    : ({ op } as GrowthReq);

describe('CAP-GS A:余量守卫属性', () => {
  it('P1 threshold_monotone:任一维度用量只增不减,blocked 不会由真变假', () => {
    fc.assert(
      fc.property(useArb, dimArb, fc.integer({ min: 0, max: 5000 }), (u, dim, delta) => {
        const bigger: StorageUse = { ...u, [dim]: u[dim] + delta };
        if (blocked(u)) expect(blocked(bigger)).toBe(true);
      }),
      { numRuns: 500 },
    );
  });

  it('P1b threshold_edge_exact:每个维度的最小阻断用量恰为手写软线的上整(低一格放行)', () => {
    fc.assert(
      fc.property(useArb, dimArb, (u, dim) => {
        const edge = Math.ceil(REF_SOFT[dim]);
        // 其它维度压到软线以下,只让 dim 单独决定结论
        const base: StorageUse = {
          blacklist: Math.min(u.blacklist, 899),
          tombstones: Math.min(u.tombstones, 4499),
          cooldowns: Math.min(u.cooldowns, 1799),
          effects_bytes: Math.min(u.effects_bytes, 7549747),
          audit_rows: Math.min(u.audit_rows, 17999),
        };
        expect(blocked({ ...base, [dim]: edge - 1 })).toBe(false);
        expect(blocked({ ...base, [dim]: edge })).toBe(true);
      }),
      { numRuns: 200 },
    );
  });

  it('P2 matches_reference:blocked 与 dims 逐点等于手写参考实现', () => {
    fc.assert(
      fc.property(useArb, (u) => {
        const dims = STORAGE_DIMS.filter((d) => u[d] >= REF_SOFT[d]);
        const v = storageGuardVerdict(u);
        if (dims.length === 0) expect(v).toEqual({ ok: true });
        else expect(v).toEqual({ ok: false, code: 'store_full', dims });
      }),
      { numRuns: 500 },
    );
  });

  it('P3 only_growth_ops_blocked:store_full ⇔ 超线 ∧ G5 为 on;G5 为 on 的 op 集合恰为手写的 5 个', async () => {
    // 与真表交叉核对(手写集合不是从表派生的,这里只是确认两者一致)
    expect(GROWTH_OPS.filter((op) => OP_CHECK_PROFILE[op].G5 === 'on').sort()).toEqual(
      [...G5_ON].sort(),
    );
    expect(OP_CHECK_PROFILE.bootstrap.G5).toBe('off');
    await fc.assert(
      fc.asyncProperty(useArb, fc.constantFrom(...GROWTH_OPS), async (u, op) => {
        const w = await openBoth();
        const r = readers({ barrier: () => Promise.resolve(storageGuardVerdict(u)) });
        const v = await evaluateGrowth(w.round, reqOf(op), r, STAGE_ALL);
        const code = isGrowthPass(v) ? 'PASS' : (v as { code: string }).code;
        expect(code, `${op} ${JSON.stringify(u)}`).toBe(
          blocked(u) && G5_ON.includes(op) ? 'store_full' : 'PASS',
        );
      }),
      { numRuns: 120 },
    );
  });
});
