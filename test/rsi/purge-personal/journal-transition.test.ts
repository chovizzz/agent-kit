/**
 * D3a(W0-33第 1 条):purge journal 的 `personal` 子对象——**parser 只管单份文档的静态有效性**,**transition writer 管前后关系与所有权**。
 * 负向用例全部调真实实现:`journal_target_tip_without_state_rejected`(parser)、`transition_writer_plan_gen_regress_rejected`、`transition_writer_frozen_shrink_rejected`、
 * `transition_writer_illegal_edge_rejected`、`transition_writer_op_id_change_rejected`、`old_reader_rejects_personal_journal_keys`、`stale_plan_cannot_overwrite_new_purge_plan`。
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  RSI_PURGE_FROZEN_MAX,
  RSI_PURGE_PHASES,
  RsiCandidateIdSchema,
  RsiPurgeJournalSchema,
} from '../../../src/contracts/rsi.js';
import {
  readPurgeJournal,
  writePurgeJournal,
  writePurgeTransition,
  PurgeTransitionError,
  personalEdgeProblem,
  purgeTransitionProblem,
} from '../../../src/rsi/services/purge-journal.js';
import { makeSc } from '../b5c-fixture.js';
import { withLock } from '../services-fixture.js';
import {
  F1,
  F2,
  ID_A,
  OID_A,
  OLD2,
  absent,
  cleaned,
  frozen,
  journal,
  planned,
  reduced,
  rewritten,
  verified,
} from './fixture.js';

const ok = (v: unknown): boolean => RsiPurgeJournalSchema.safeParse(v).success;
const edge = personalEdgeProblem;

describe('parser:单份文档的静态有效性', () => {
  it('每个相位的合法记录都能解析(正向对照)', () => {
    for (const r of [
      frozen(),
      reduced(),
      planned(),
      rewritten(),
      verified(),
      cleaned(),
      absent(),
    ]) {
      expect(ok(journal(r)), r.state).toBe(true);
    }
  });

  it('journal_target_tip_without_state_rejected:target_tip 与相位不一致一律不合规', () => {
    expect(ok(journal({ ...frozen(), target_tip: 'a'.repeat(40) } as never))).toBe(false);
    expect(ok(journal({ ...planned(), target_tip: null } as never))).toBe(false);
    expect(ok(journal({ ...rewritten(), target_tip: null } as never))).toBe(false);
  });

  it('verified / cleaned 必带快照;其它相位不得带(strict)', () => {
    const { verified: _v, ...noSnap } = verified() as Record<string, unknown>;
    void _v;
    expect(ok(journal(noSnap as never))).toBe(false);
    expect(
      ok(
        journal({
          ...rewritten(),
          verified: (verified() as { verified: unknown }).verified,
        } as never),
      ),
    ).toBe(false);
  });

  it('planned 阶段不得带 personal;未知键 / 未升序 / 超限 / 路径越界都拒绝', () => {
    expect(ok(journal(frozen(), 'planned'))).toBe(false);
    expect(ok(journal({ ...frozen(), extra: 1 } as never))).toBe(false);
    expect(ok(journal(frozen({ frozen: { ...F1, ids: [ID_A, ID_A] } })))).toBe(false);
    expect(ok(journal(frozen({ frozen: { ...F1, oids: [OID_A, '0'.repeat(40)] } })))).toBe(false);
    const many = Array.from(
      { length: RSI_PURGE_FROZEN_MAX.ids + 1 },
      (_, i) => `ra_${i.toString(16).padStart(12, '0')}`,
    );
    expect(ok(journal(frozen({ frozen: { ...F1, ids: many } })))).toBe(false);
    for (const bad of ['/abs', '../x', 'a//b', 'a\\b', '']) {
      expect(ok(journal(frozen({ frozen: { ...F1, paths: [bad] } }))), bad).toBe(false);
    }
  });

  it('personal_rewritten_requires_settled_personal:本版新增的阶段,parser 也要求 personal 为 cleaned | absent(续做读端不得绕过转换写端)', () => {
    expect(ok(journal(cleaned(), 'personal_rewritten'))).toBe(true);
    expect(ok(journal(absent(), 'personal_rewritten'))).toBe(true);
    expect(ok(journal(undefined, 'personal_rewritten'))).toBe(false);
    for (const r of [frozen(), reduced(), planned(), rewritten(), verified()]) {
      expect(ok(journal(r, 'personal_rewritten')), r.state).toBe(false);
    }
  });

  it('done_with_unsettled_personal_rejected:done 阶段的 personal 只能是 cleaned | absent;旧版没有 personal 的 done 仍合法', () => {
    expect(ok(journal(undefined, 'done'))).toBe(true);
    expect(ok(journal(cleaned(), 'done'))).toBe(true);
    expect(ok(journal(absent(), 'done'))).toBe(true);
    for (const r of [frozen(), reduced(), planned(), rewritten(), verified()]) {
      expect(ok(journal(r, 'done')), r.state).toBe(false);
    }
  });

  it('本地候选 id 正则与契约的 RsiCandidateIdSchema 接受集一致(模块求值顺序导致的副本)', () => {
    for (const id of [
      'ra_0123456789ab',
      'ra_ABCDEF012345',
      'ra_0123456789a',
      'xx_0123456789ab',
      'ra_0123456789abc',
    ]) {
      expect(ok(journal(frozen({ frozen: { ...F1, ids: [id] } }))), id).toBe(
        RsiCandidateIdSchema.safeParse(id).success,
      );
    }
  });

  it('old_reader_rejects_personal_journal_keys:旧读取器(无 personal 键、五阶段)对新 journal fail-closed', () => {
    const OldSchema = z.strictObject({
      schema_version: z.literal(1),
      created_at: z.string(),
      mode: z.literal('purge'),
      phase: z.enum(['planned', 'tainted', 'signals_rewritten', 'indexed', 'done']),
      keys: z.array(z.string()),
      taint_targets: z.strictObject({ runs: z.array(z.string()), promotes: z.array(z.string()) }),
    });
    expect(OldSchema.safeParse(journal(undefined)).success).toBe(true); // 对照:无 personal 的 journal 旧读取器照读
    expect(OldSchema.safeParse(journal(frozen())).success).toBe(false);
    expect(OldSchema.safeParse(journal(undefined, 'personal_rewritten')).success).toBe(false);
    expect(RSI_PURGE_PHASES).toContain('personal_rewritten');
    expect(RSI_PURGE_PHASES.indexOf('personal_rewritten')).toBe(
      RSI_PURGE_PHASES.indexOf('tainted') + 1,
    );
  });
});

describe('transition writer:唯一转换表(纯判定)', () => {
  it('合法边:主路径与 E1 / E2 回边 / 物理类回退', () => {
    expect(edge(undefined, frozen())).toBeNull();
    expect(edge(undefined, absent())).toBeNull();
    expect(edge(frozen(), reduced())).toBeNull();
    expect(edge(reduced(), planned())).toBeNull();
    expect(edge(planned(), rewritten())).toBeNull();
    expect(edge(rewritten(), verified())).toBeNull();
    expect(edge(verified(), cleaned())).toBeNull();
    // E1:reduced / planned_rewrite → frozen,plan_gen 恰 +1,frozen 只增,old_head 取新值
    expect(edge(reduced(), frozen({ plan_gen: 2, frozen: F2, old_head: OLD2 }))).toBeNull();
    expect(edge(planned(), frozen({ plan_gen: 2, frozen: F2, old_head: OLD2 }))).toBeNull();
    // E2:rewritten / verified → frozen
    // E2 回边继承 `rewritten_once = true`(W0-40第 8 条)
    const e2 = { plan_gen: 2, frozen: F2, old_head: OLD2, rewritten_once: true as const };
    expect(edge(rewritten(), frozen(e2))).toBeNull();
    expect(edge(verified(), frozen(e2))).toBeNull();
    // 物理对象仍在(判据 e)→ verified → rewritten(同一 plan_gen)
    expect(edge(verified(), rewritten())).toBeNull();
    // CAS 之前私有仓库消失
    expect(edge(frozen(), absent())).toBeNull();
    expect(edge(planned(), absent())).toBeNull();
  });

  it('transition_writer_illegal_edge_rejected:禁止的边与终态之后的任何边', () => {
    expect(edge(rewritten(), planned())).toBe('illegal_edge'); // 不得不经 R2 重新 CAS
    expect(edge(frozen(), planned())).toBe('illegal_edge'); // 跳过 R2
    expect(edge(frozen(), rewritten())).toBe('illegal_edge');
    expect(edge(reduced(), verified())).toBe('illegal_edge');
    expect(edge(undefined, reduced())).toBe('illegal_edge');
    expect(edge(undefined, frozen({ plan_gen: 2 }))).toBe('illegal_edge');
    expect(edge(cleaned(), frozen({ plan_gen: 2 }))).toBe('illegal_edge');
    expect(edge(absent(), frozen())).toBe('illegal_edge');
    expect(edge(rewritten(), absent())).toBe('illegal_edge'); // CAS 之后消失不是 absent
    expect(edge(verified(), absent())).toBe('illegal_edge');
  });

  it('transition_writer_plan_gen_regress_rejected / 步长 / 普通边不得改 plan_gen', () => {
    expect(edge(planned({ plan_gen: 3 }), frozen({ plan_gen: 2, frozen: F2 }))).toBe(
      'plan_gen_regress',
    );
    expect(edge(reduced(), frozen({ plan_gen: 1, frozen: F2 }))).toBe('plan_gen_step');
    expect(edge(reduced(), frozen({ plan_gen: 3, frozen: F2 }))).toBe('plan_gen_step');
    expect(edge(frozen(), reduced({ plan_gen: 2 }))).toBe('plan_gen_change');
  });

  it('transition_writer_frozen_shrink_rejected / 普通边不得改 frozen、old_head、target_tip、快照', () => {
    expect(edge(planned({ frozen: F2 }), frozen({ plan_gen: 2, frozen: F1 }))).toBe(
      'frozen_shrink',
    );
    expect(edge(frozen(), reduced({ frozen: F2 }))).toBe('frozen_change');
    expect(edge(frozen(), reduced({ old_head: OLD2 }))).toBe('old_head_change');
    expect(edge(planned(), { ...rewritten(), target_tip: 'f'.repeat(40) } as never)).toBe(
      'target_tip_change',
    );
    expect(
      edge(verified(), {
        ...cleaned(),
        verified: { ...(cleaned() as { verified: object }).verified, tip: 'e'.repeat(40) },
      } as never),
    ).toBe('verified_change');
  });

  it('transition_writer_op_id_change_rejected:同一 journal 里 op_id 不变', () => {
    expect(edge(frozen(), { ...reduced(), op_id: 'f'.repeat(16) })).toBe('op_id_change');
  });

  it('整份 journal:identity 不得变;阶段不得回退;personal 不得被删;未 settled 不得进入 personal_rewritten 及其后', () => {
    const base = journal(frozen());
    expect(purgeTransitionProblem(base, journal(reduced()))).toBeNull();
    expect(
      purgeTransitionProblem(base, { ...journal(reduced()), keys: ['p_bbbbbbbbbbbbbbbb'] }),
    ).toBe('identity_change');
    expect(
      purgeTransitionProblem(base, {
        ...journal(reduced()),
        created_at: '2026-11-11T00:00:00.000Z',
      }),
    ).toBe('identity_change');
    expect(
      purgeTransitionProblem(journal(frozen(), 'signals_rewritten'), journal(frozen(), 'tainted')),
    ).toBe('phase_regress');
    expect(purgeTransitionProblem(base, journal(undefined))).toBe('personal_removed');
    // personal 未 settled 时,阶段不得推进到 personal_rewritten / signals_rewritten / indexed / done
    for (const ph of ['personal_rewritten', 'signals_rewritten', 'indexed', 'done'] as const) {
      expect(purgeTransitionProblem(base, journal(frozen(), ph)), ph).toBe('personal_unsettled');
    }
    expect(
      purgeTransitionProblem(journal(cleaned()), journal(cleaned(), 'personal_rewritten')),
    ).toBeNull();
    expect(
      purgeTransitionProblem(journal(absent()), journal(absent(), 'personal_rewritten')),
    ).toBeNull();
    // 旧版 journal 已停在 signals_rewritten / indexed(无 personal 键):补跑的边在**不推进外层阶段**时合法;越过当前阶段仍须 settled
    for (const ph of ['signals_rewritten', 'indexed'] as const) {
      expect(purgeTransitionProblem(journal(undefined, ph), journal(frozen(), ph)), ph).toBeNull();
      expect(purgeTransitionProblem(journal(frozen(), ph), journal(reduced(), ph)), ph).toBeNull();
    }
    expect(
      purgeTransitionProblem(journal(undefined, 'signals_rewritten'), journal(frozen(), 'indexed')),
    ).toBe('personal_unsettled');
    expect(
      purgeTransitionProblem(journal(frozen(), 'signals_rewritten'), journal(frozen(), 'done')),
    ).toBe('personal_unsettled');
    // 无 personal 的旧 journal(无私有仓库)照常推进(b5 既有路径)
    expect(
      purgeTransitionProblem(
        journal(undefined, 'tainted'),
        journal(undefined, 'signals_rewritten'),
      ),
    ).toBeNull();
    // 进入 personal_rewritten 必须带 settled 的 personal
    expect(
      purgeTransitionProblem(
        journal(undefined, 'tainted'),
        journal(undefined, 'personal_rewritten'),
      ),
    ).toBe('personal_unsettled');
  });
});

describe('writePurgeTransition:真实写盘与所有权', () => {
  it('合法转换落盘;盘上内容不是调用方期望的 prev → stale_prev,不覆盖(stale_plan_cannot_overwrite_new_purge_plan)', async () => {
    const sc = await makeSc('pp-trans-');
    const { s } = sc;
    await withLock(s, async (lock) => {
      const j1 = journal(frozen());
      await writePurgeJournal(s.ctx, lock, j1);
      // 正向:frozen → reduced
      const j2 = journal(reduced());
      await writePurgeTransition(s.ctx, lock, j1, j2);
      const r = await readPurgeJournal(s.io);
      expect(r.state === 'present' && r.journal).toEqual(j2);
      // 负向:另一个计划已经把盘上换成 planned_rewrite(plan_gen 相同但 target_tip 不同的「新计划」),旧计划的持有者还拿着 j2
      const other = journal({ ...planned(), target_tip: 'c'.repeat(40) } as never);
      await writePurgeJournal(s.ctx, lock, other);
      const stale = journal(planned());
      await expect(writePurgeTransition(s.ctx, lock, j2, stale)).rejects.toMatchObject({
        why: 'stale_prev',
      });
      const again = await readPurgeJournal(s.io);
      expect(again.state === 'present' && again.journal).toEqual(other); // 逐字未动
    });
  });

  it('非法转换在读盘之前就拒绝,盘上逐字不动', async () => {
    const sc = await makeSc('pp-trans-bad-');
    const { s } = sc;
    await withLock(s, async (lock) => {
      const j1 = journal(rewritten());
      await writePurgeJournal(s.ctx, lock, j1);
      await expect(
        writePurgeTransition(s.ctx, lock, j1, journal(planned())),
      ).rejects.toBeInstanceOf(PurgeTransitionError);
      const r = await readPurgeJournal(s.io);
      expect(r.state === 'present' && r.journal).toEqual(j1);
    });
  });
});
