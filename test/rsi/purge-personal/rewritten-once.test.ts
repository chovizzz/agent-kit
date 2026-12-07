/**
 * D3d(W0-40第 8 条;D3a 遗留「E1 换代后外部重置历史仍放行 R2 记录缺失」):journal `personal.rewritten_once` = **已发生过 CAS**(`planned_rewrite → rewritten` 边),不是「R3 跑过」,也不是 `plan_gen > 1`。
 * 纯判定部分(无 git):解析器静态约束、transition writer 的单调与「只在 CAS 边置真」;真 git 部分:E1 换代(CAS 之前)后外部重置历史 → `history_unclassifiable`;
 * 已发生过 CAS 的换代(E2)里记录已被改写移除 → 照常放行;缺字段按假(更严)。
 */
import { describe, expect, it } from 'vitest';
import { RsiPurgeJournalSchema } from '../../../src/contracts/rsi.js';
import { personalEdgeProblem } from '../../../src/rsi/services/purge-journal.js';
import { makeWorld, slowTests } from '../personal/repo-helpers.js';
import {
  BAD_RUN,
  X,
  drive,
  pathsAtTip,
  realPort,
  refsOf,
  seedHistory,
  step,
} from './git-fixture.js';
import { resetAndSync } from './retro-fixture.js';
import {
  F2,
  OLD2,
  cleaned,
  frozen,
  journal,
  planned,
  reduced,
  rewritten,
  verified,
} from './fixture.js';

slowTests();

const edge = personalEdgeProblem;
const ok = (v: unknown): boolean => RsiPurgeJournalSchema.safeParse(v).success;
const gen2 = { plan_gen: 2, frozen: F2, old_head: OLD2 };

describe('rewritten_once:解析器静态约束', () => {
  it('rewritten_once_required_after_cas:rewritten / verified / cleaned 缺该键 = 不合规(负向);带键合规(正向对照)', () => {
    for (const mk of [rewritten, verified, cleaned]) {
      const good = mk();
      expect(ok(journal(good)), good.state).toBe(true);
      const bad: Record<string, unknown> = { ...good };
      delete bad['rewritten_once'];
      expect(ok(journal(bad as never)), `${good.state} 缺键`).toBe(false);
    }
  });

  it('rewritten_once_only_literal_true:任何形态都不接受 false / 其它值(清除 = 删键,不写 false)', () => {
    for (const v of [false, 0, 1, 'true', null]) {
      expect(ok(journal({ ...frozen(), rewritten_once: v } as never)), String(v)).toBe(false);
      expect(ok(journal({ ...rewritten(), rewritten_once: v } as never)), String(v)).toBe(false);
    }
    expect(ok(journal(frozen({ rewritten_once: true }))), 'frozen 带真(E2 回边的形状)').toBe(true);
  });
});

describe('rewritten_once:transition writer(纯判定)', () => {
  it('rewritten_once_set_only_on_cas_edge:只有 planned_rewrite → rewritten 置真;其它边带真而前态缺 = 拒绝', () => {
    expect(edge(planned(), rewritten())).toBeNull();
    expect(edge(frozen(), reduced({ rewritten_once: true }))).toBe(
      'rewritten_once_set_off_cas_edge',
    );
    expect(edge(reduced(), planned({ rewritten_once: true }))).toBe(
      'rewritten_once_set_off_cas_edge',
    );
    expect(edge(reduced(), frozen({ ...gen2, rewritten_once: true }))).toBe(
      'rewritten_once_set_off_cas_edge',
    ); // E1 不能顺手置真
    expect(edge(undefined, frozen({ rewritten_once: true }))).toBe('illegal_edge');
  });

  it('rewritten_once_monotonic:真不能变成缺(E1 / E2 回边与普通边都继承)', () => {
    // E1(CAS 之前的换代,前一代已发生过 CAS 的情形):继承
    expect(
      edge(planned({ rewritten_once: true }), frozen({ ...gen2, rewritten_once: true })),
    ).toBeNull();
    expect(edge(planned({ rewritten_once: true }), frozen(gen2))).toBe('rewritten_once_regress');
    expect(edge(reduced({ rewritten_once: true }), frozen(gen2))).toBe('rewritten_once_regress');
    // E2:必须带真
    expect(edge(rewritten(), frozen({ ...gen2, rewritten_once: true }))).toBeNull();
    expect(edge(rewritten(), frozen(gen2))).toBe('rewritten_once_regress');
    expect(edge(verified(), frozen(gen2))).toBe('rewritten_once_regress');
    // 普通边继承
    expect(edge(frozen({ rewritten_once: true }), reduced({ rewritten_once: true }))).toBeNull();
    expect(edge(frozen({ rewritten_once: true }), reduced())).toBe('rewritten_once_regress');
    expect(edge(reduced({ rewritten_once: true }), planned({ rewritten_once: true }))).toBeNull();
    expect(edge(reduced({ rewritten_once: true }), planned())).toBe('rewritten_once_regress');
  });

  it('rewritten_once_e1_carries_prior_value:E1 回边对「前一代没发生过 CAS」的记录保持缺', () => {
    expect(edge(planned(), frozen(gen2))).toBeNull();
    expect(edge(reduced(), frozen(gen2))).toBeNull();
  });
});

describe('rewritten_once:真 git', () => {
  it('flag_set_on_cas_edge_not_before:planned_rewrite 之前(R3 已跑)没有该键;rewritten 起带键(经真端口)', async () => {
    const w = await makeWorld('ro-flag-');
    await seedHistory(w);
    const pl = await drive(realPort(w), null, [BAD_RUN], 'planned_rewrite');
    expect(pl.rec?.state).toBe('planned_rewrite');
    expect(
      (pl.rec as { rewritten_once?: true }).rewritten_once,
      'R3 跑过 ≠ 已发生 CAS',
    ).toBeUndefined();
    const rw = await drive(realPort(w), pl.rec, [BAD_RUN], 'rewritten');
    expect(rw.rec?.state).toBe('rewritten');
    expect((rw.rec as { rewritten_once?: true }).rewritten_once).toBe(true);
  });

  it('e1_generation_then_external_reset_stays_unclassifiable:E1 换代(plan_gen = 2、CAS 之前,无 rewritten_once)后用户把 rsi 重置到 X 出现之前 → history_unclassifiable,refs 不动', async () => {
    const w = await makeWorld('ro-e1-');
    const { c1 } = await seedHistory(w);
    const fz = await drive(realPort(w), null, [BAD_RUN], 'frozen');
    expect(fz.rec?.state, '前提:R1 已冻结').toBe('frozen');
    // E1 换代的形状:同一冻结集、plan_gen = 2、没有 rewritten_once(`plan_gen > 1` 旧判据会把它当「已改写过」放行)
    const e1Gen = { ...(fz.rec as object), plan_gen: 2 } as NonNullable<typeof fz.rec>;
    await resetAndSync(w, c1);
    expect(pathsAtTip(w)).not.toContain(`lifecycle/${X}.json`);
    const before = refsOf(w);
    const out = await step(realPort(w), e1Gen);
    expect(refsOf(w), '不得改写').toBe(before);
    expect(out).toMatchObject({ kind: 'stay', code: 'history_unclassifiable' });
  });

  it('e2_generation_record_removed_by_prior_rewrite_proceeds:已发生过 CAS 的换代(rewritten_once = true)里记录已不在历史 → 放行(原行为不变,对照)', async () => {
    const w = await makeWorld('ro-e2-');
    const { c1 } = await seedHistory(w);
    const fz = await drive(realPort(w), null, [BAD_RUN], 'frozen');
    expect(fz.rec?.state).toBe('frozen');
    const e2Gen = {
      ...(fz.rec as object),
      plan_gen: 2,
      rewritten_once: true as const,
    } as NonNullable<typeof fz.rec>;
    await resetAndSync(w, c1);
    const out = await step(realPort(w), e2Gen);
    expect(out).toMatchObject({ kind: 'edge', next: { state: 'reduced' } });
    expect((out as { next: { rewritten_once?: true } }).next.rewritten_once, '继承').toBe(true);
  });

  it('missing_flag_with_plan_gen_gt_1_is_treated_false:缺字段按假(更严)——与 e1 同形;对照 git 现场不被改动', async () => {
    const w = await makeWorld('ro-missing-');
    await seedHistory(w);
    const fz = await drive(realPort(w), null, [BAD_RUN], 'frozen');
    const before = refsOf(w);
    // 不重置历史:记录在 tip 里,按「只读 tip 树」判终态,不受该键影响(对照:键只管「tip 缺记录」的回溯)
    const out = await step(realPort(w), { ...(fz.rec as object), plan_gen: 3 } as NonNullable<
      typeof fz.rec
    >);
    expect(refsOf(w)).toBe(before);
    expect(out.kind).toBe('edge');
  });
});
