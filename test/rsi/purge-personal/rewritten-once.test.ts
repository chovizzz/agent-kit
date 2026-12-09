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
  commitFiles,
  recordJson,
  drive,
  pathsAtTip,
  realPort,
  refsOf,
  seedHistory,
  step,
  tipOf,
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

describe('rewritten_once:交接 vs 真 CAS(R3-2,口径 D)', () => {
  type Pl = { target_tip: string; old_head: string; rewritten_once?: true };
  it('handoff_only_after_real_cas:三值相等(target_tip = old_head = HEAD)不走交接——照做一次真 CAS(recheck 被调用)才置真;对照:真 CAS 后崩溃重入(HEAD = target_tip ≠ old_head)走交接,不再做 CAS(recheck 未调用)且置真', async () => {
    // A:无命中 taint run → F 为空 → target_tip 与旧 tip 逐字相同
    const a = await makeWorld('ro-noop-');
    await seedHistory(a);
    const plA = await drive(realPort(a), null, ['run-nothing'], 'planned_rewrite');
    const pa = plA.rec as unknown as Pl;
    expect(plA.rec?.state).toBe('planned_rewrite');
    expect(pa.rewritten_once, 'R3 跑过 ≠ 已发生 CAS').toBeUndefined();
    expect(pa.target_tip, '前提:三值相等').toBe(pa.old_head);
    expect(tipOf(a)).toBe(pa.old_head);
    let recheckA = 0;
    const outA = await step(realPort(a), plA.rec, ['run-nothing'], {
      recheck: async () => (recheckA++, true),
    });
    expect(recheckA, '三值相等:没有交接,走了 CAS 前复核(= 真做了一次 CAS)').toBe(1);
    expect(outA).toMatchObject({
      kind: 'edge',
      next: { state: 'rewritten', rewritten_once: true },
    });
    expect(tipOf(a), '值相同的 CAS 不改引用').toBe(pa.old_head);

    // B:真改写 → CAS 之后崩溃(journal 还停在 planned_rewrite)重入
    const b = await makeWorld('ro-crash-');
    await seedHistory(b);
    const plB = await drive(realPort(b), null, [BAD_RUN], 'planned_rewrite');
    const pb = plB.rec as unknown as Pl;
    expect(pb.target_tip).not.toBe(pb.old_head);
    const first = await step(realPort(b), plB.rec);
    expect(first).toMatchObject({
      kind: 'edge',
      next: { state: 'rewritten', rewritten_once: true },
    });
    expect(tipOf(b), '前提:CAS 已落盘').toBe(pb.target_tip);
    let recheckB = 0;
    const again = await step(realPort(b), plB.rec, [BAD_RUN], {
      recheck: async () => (recheckB++, true),
    });
    expect(recheckB, '重入:交接,不再做 CAS').toBe(0);
    expect(again).toMatchObject({
      kind: 'edge',
      next: { state: 'rewritten', rewritten_once: true },
    });
  });
});

describe('rewritten_once:走真实换代边(R8-1)', () => {
  type Rec = { plan_gen: number; rewritten_once?: true };
  it('real_e1_generation_has_no_flag_then_reset_unclassifiable:真实 E1(planned_rewrite 之后出现新成员,经生产端口换代)产出的下一代不带标志;之后外部重置历史 → history_unclassifiable,refs 不动;对照:同一记录补上标志 → 放行', async () => {
    const w = await makeWorld('ro-real-e1-');
    const { c1 } = await seedHistory(w);
    const port = realPort(w);
    const planned = await drive(port, null, [BAD_RUN], 'planned_rewrite');
    expect(planned.rec?.state).toBe('planned_rewrite');
    const Z = 'ra_e5e5e5e5e5e5';
    await commitFiles(w, [
      { path: `lifecycle/${Z}.json`, content: recordJson(Z, BAD_RUN, 'f'.repeat(64)) },
    ]);
    const e1 = await step(port, planned.rec);
    if (e1.kind !== 'edge' || e1.next.state !== 'frozen')
      throw new Error(`应回 frozen:${JSON.stringify(e1)}`);
    expect((e1.next as unknown as Rec).plan_gen, '真实换代').toBe(2);
    expect(
      (e1.next as unknown as Rec).rewritten_once,
      'E1 发生在 CAS 之前:产出的下一代不带标志',
    ).toBeUndefined();
    await resetAndSync(w, c1);
    expect(pathsAtTip(w)).not.toContain(`lifecycle/${X}.json`);
    const before = refsOf(w);
    const out = await step(realPort(w), e1.next);
    expect(refsOf(w), '不得改写').toBe(before);
    expect(out).toMatchObject({ kind: 'stay', code: 'history_unclassifiable' });
    // 对照(只改标志一个变量):同一记录带标志 → 记录缺失被当作前一代改写所致,放行
    const withFlag = { ...(e1.next as object), rewritten_once: true as const } as typeof e1.next;
    expect(await step(realPort(w), withFlag)).toMatchObject({
      kind: 'edge',
      next: { state: 'reduced' },
    });
  });

  it('real_e2_generation_keeps_flag_and_proceeds:真实 E2(rewritten 之后重新引入冻结路径,经生产端口换代)产出的下一代带标志,凭它进 R2(记录已被前一代改写移除);对照:去掉标志 → history_unclassifiable', async () => {
    const w = await makeWorld('ro-real-e2-');
    await seedHistory(w);
    const port = realPort(w);
    const rw = await drive(port, null, [BAD_RUN], 'rewritten');
    expect(rw.rec?.state).toBe('rewritten');
    expect((rw.rec as unknown as Rec).rewritten_once, '前提:CAS 已发生').toBe(true);
    await commitFiles(w, [{ path: `rules/${X}.md`, content: 'SECRET-AGAIN\n' }]);
    const e2 = await step(port, rw.rec);
    if (e2.kind !== 'edge' || e2.next.state !== 'frozen')
      throw new Error(`应回 frozen:${JSON.stringify(e2)}`);
    expect((e2.next as unknown as Rec).plan_gen).toBe((rw.rec as unknown as Rec).plan_gen + 1);
    expect((e2.next as unknown as Rec).rewritten_once, 'E2 回边继承真(生产端口产出,不是手填)').toBe(
      true,
    );
    const before = refsOf(w);
    const stripped = { ...(e2.next as Record<string, unknown>) };
    delete stripped['rewritten_once'];
    const bad = await step(realPort(w), stripped as unknown as typeof e2.next);
    expect(bad, '对照:没有标志 → 记录缺失无法解释').toMatchObject({
      kind: 'stay',
      code: 'history_unclassifiable',
    });
    expect(refsOf(w), '对照不改引用').toBe(before);
    expect(await step(realPort(w), e2.next)).toMatchObject({
      kind: 'edge',
      next: { state: 'reduced', rewritten_once: true },
    });
  });
});
