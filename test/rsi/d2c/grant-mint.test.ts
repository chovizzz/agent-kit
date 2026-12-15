/**
 * D2 S1-c(W0-43 第 20 条):`makeGrantPassMint.mintGrant` 的正负例。真回合(`openBoth`)+ 真 `evaluateGrowth` / `checkGrowthVeto` / `requireGrowth`;
 * 只有读端口与记录读口是假件(遵守同一契约:读失败 = 抛错或拒绝,绝不返回放行默认值)。夹具抄 `d2b/claim-ops.test.ts`。
 */
import { describe, expect, it } from 'vitest';
import type { PersonalLifecycleRecord } from '../../../src/contracts/rsi-personal.js';
import { D2B_GROWTH_STAGE } from '../../../src/rsi/personal/growth/claim.js';
import { makeGrantPassMint } from '../../../src/rsi/personal/growth/grant-mint.js';
import { PersonalLockLost, StaleGrowth } from '../../../src/rsi/personal/stage/errors.js';
import {
  requireGrowth,
  type GrowthOpName,
  type GrowthReaders,
  type GrowthStage,
} from '../../../src/rsi/personal/stage/growth.js';
import { rec } from '../personal/transition-fixture.js';
import { openBoth, readers } from '../stage/c1-fixture.js';

const SRC = { run_id: 'run-20261105T000000Z-abc', proposal_id: '2026-11-05-001' } as const;
const canaryRec = (o: Partial<PersonalLifecycleRecord> = {}): PersonalLifecycleRecord =>
  rec('canary', { source_proposal: { ...SRC }, ...o });
const candOf = (r: PersonalLifecycleRecord) => ({ id: r.id, content_sha256: r.content_sha256 });

async function rig(
  o: {
    stage?: GrowthStage;
    over?: Partial<GrowthReaders>;
    record?: () => Promise<PersonalLifecycleRecord | null>;
  } = {},
) {
  const w = await openBoth();
  const rd = readers(o.over ?? {});
  const reads: string[] = [];
  const record = o.record ?? (async () => canaryRec());
  const m = makeGrantPassMint({
    round: w.round,
    readers: rd,
    stage: o.stage ?? D2B_GROWTH_STAGE,
    readRecord: async (id: string) => {
      reads.push(id);
      return record();
    },
  });
  return { m, rd, reads, w };
}

describe('mintGrant:装配与请求校验(先于任何读)', () => {
  it('stage.ops 不含 grant → growth_unwired,零读口、零记录读(即使 cand 畸形)', async () => {
    const ops = new Set<GrowthOpName>(D2B_GROWTH_STAGE.ops);
    ops.delete('grant');
    const t = await rig({ stage: { ops } });
    expect(await t.m.mintGrant(candOf(canaryRec()))).toEqual({ ok: false, code: 'growth_unwired' });
    expect(await t.m.mintGrant(null as never)).toEqual({ ok: false, code: 'growth_unwired' });
    expect(t.rd.calls).toEqual([]);
    expect(t.reads).toEqual([]);
  });

  it('stage.ops 形状不对(缺 has / has 抛错)→ growth_unwired(fail-closed)', async () => {
    for (const stage of [
      { ops: {} },
      { ops: null },
      {
        ops: {
          has: () => {
            throw new Error('boom');
          },
        },
      },
    ]) {
      const t = await rig({ stage: stage as unknown as GrowthStage });
      expect(await t.m.mintGrant(candOf(canaryRec()))).toEqual({
        ok: false,
        code: 'growth_unwired',
      });
      expect(t.rd.calls).toEqual([]);
    }
  });

  it('身份畸形 → claim_bad_request,零读口、零记录读', async () => {
    const t = await rig();
    for (const bad of [
      null,
      {},
      { id: '', content_sha256: 'a'.repeat(64) },
      { id: 'x', content_sha256: '' },
      { id: 1, content_sha256: 'a'.repeat(64) },
      { id: 'x', content_sha256: 5 },
      'x',
    ]) {
      expect(await t.m.mintGrant(bad as never)).toEqual({ ok: false, code: 'claim_bad_request' });
    }
    expect(t.rd.calls).toEqual([]);
    expect(t.reads).toEqual([]);
  });
});

describe('mintGrant:权威记录现读', () => {
  it('记录缺 → candidate_absent;sha 不符 / id 串位 → candidate_changed;读抛错 → record_unreadable;全部零读口', async () => {
    const r0 = canaryRec();
    const a = await rig({ record: async () => null });
    expect(await a.m.mintGrant(candOf(r0))).toEqual({ ok: false, code: 'candidate_absent' });
    const b = await rig({ record: async () => ({ ...r0, content_sha256: 'b'.repeat(64) }) });
    expect(await b.m.mintGrant(candOf(r0))).toEqual({ ok: false, code: 'candidate_changed' });
    const e = await rig({ record: async () => ({ ...r0, id: 'ra_ffffffffffff' }) });
    expect(await e.m.mintGrant(candOf(r0))).toEqual({ ok: false, code: 'candidate_changed' });
    const c = await rig({
      record: async () => {
        throw new Error('eio');
      },
    });
    expect(await c.m.mintGrant(candOf(r0))).toEqual({ ok: false, code: 'record_unreadable' });
    for (const t of [a, b, c, e]) expect(t.rd.calls).toEqual([]);
  });

  it('读口返回非法值(undefined / 非对象)或字段 getter 抛错 → record_unreadable;getter 抛个人失锁 → 原样抛出', async () => {
    const r0 = canaryRec();
    const bad: unknown[] = [
      undefined,
      7,
      'x',
      {
        ...r0,
        get lifecycle(): never {
          throw new Error('eio');
        },
      },
    ];
    for (const b of bad) {
      const t = await rig({ record: async () => b as PersonalLifecycleRecord });
      expect(await t.m.mintGrant(candOf(r0))).toEqual({ ok: false, code: 'record_unreadable' });
      expect(t.rd.calls).toEqual([]);
    }
    const lost = await rig({
      record: async () =>
        ({
          ...r0,
          get lifecycle(): never {
            throw new PersonalLockLost();
          },
        }) as unknown as PersonalLifecycleRecord,
    });
    await expect(lost.m.mintGrant(candOf(r0))).rejects.toBeInstanceOf(PersonalLockLost);
    const lost2 = await rig({
      record: async () => {
        throw new PersonalLockLost();
      },
    });
    await expect(lost2.m.mintGrant(candOf(r0))).rejects.toBeInstanceOf(PersonalLockLost);
  });

  it('请求里的 lifecycle / source 取自现读记录:(lifecycle 与 op 是否相配由 candidateExtra 读口判,见 d2b 用例);旧版记录无来源 → source_unknown', async () => {
    const r0 = canaryRec();
    const seen: unknown[] = [];
    const t = await rig({
      over: {
        extra: async (_round, req) => {
          seen.push(req);
          return { ok: true as const };
        },
      },
    });
    expect((await t.m.mintGrant(candOf(r0))).ok).toBe(true);
    expect(seen[0]).toMatchObject({
      op: 'grant',
      cand: { id: r0.id, content_sha256: r0.content_sha256, lifecycle: 'canary', source: SRC },
    });
    const nosrc = await rig({ record: async () => canaryRec({ source_proposal: null }) });
    expect(await nosrc.m.mintGrant(candOf(r0))).toEqual({ ok: false, code: 'source_unknown' });
  });
});

describe('mintGrant:判定与否决', () => {
  const denies: [string, Partial<GrowthReaders>][] = [
    [
      'paused',
      { state: async () => ({ valid: true, paused: true, flags: false, safetyFault: false }) },
    ],
    [
      'flags',
      { state: async () => ({ valid: true, paused: false, flags: true, safetyFault: false }) },
    ],
    ['purge', { purge: async () => ({ capabilityReady: true, journalPresent: true }) }],
    [
      'judge_unavailable',
      { judge: async () => ({ ok: false as const, code: 'judge_unavailable' as const }) },
    ],
    [
      'admission',
      { admission: async () => ({ wired: false, effective: false, versionsMatch: false }) },
    ],
  ];
  for (const [code, over] of denies) {
    it(`读口拒绝 ${code} → {ok:false, code:${code}},不返回 pass`, async () => {
      const t = await rig({ over });
      expect(await t.m.mintGrant(candOf(canaryRec()))).toEqual({ ok: false, code });
    });
  }

  it('外部否决(B / U / 凭据)在 evaluate 之后现读 → stale:vetoed', async () => {
    const t = await rig({
      over: { externalVeto: async () => ({ vetoed: true, why: 'credential' }) },
    });
    expect(await t.m.mintGrant(candOf(canaryRec()))).toEqual({ ok: false, code: 'stale:vetoed' });
  });

  it('全绿 → {ok:true, pass}:pass 被 grant 域的 requireGrowth 接受恰一次;第二次 = already_used', async () => {
    const r0 = canaryRec();
    const t = await rig();
    const r = await t.m.mintGrant(candOf(r0));
    if (!r.ok) throw new Error('expected ok');
    const gop = { cap: 'grant', cand: candOf(r0) } as const;
    expect(() => requireGrowth(r.pass, t.w.round, gop)).not.toThrow();
    expect(() => requireGrowth(r.pass, t.w.round, gop)).toThrow(StaleGrowth);
  });

  it('pass 绑定 op 与候选:换候选 / 换 op 消费 → 抛 StaleGrowth(op_mismatch)', async () => {
    const r0 = canaryRec();
    const t = await rig();
    const r = await t.m.mintGrant(candOf(r0));
    if (!r.ok) throw new Error('expected ok');
    expect(() =>
      requireGrowth(r.pass, t.w.round, {
        cap: 'grant',
        cand: { id: 'ra_ffffffffffff', content_sha256: r0.content_sha256 },
      }),
    ).toThrow(StaleGrowth);
  });

  it('discard 使 pass 作废:之后同 pass 再 requireGrowth = already_used;discard 本身不抛', async () => {
    const r0 = canaryRec();
    const t = await rig();
    const r = await t.m.mintGrant(candOf(r0));
    if (!r.ok) throw new Error('expected ok');
    expect(() => r.discard()).not.toThrow();
    expect(() => r.discard()).not.toThrow();
    let reason: unknown;
    try {
      requireGrowth(r.pass, t.w.round, { cap: 'grant', cand: candOf(r0) });
    } catch (e) {
      reason = (e as StaleGrowth).reason;
    }
    expect(reason).toBe('already_used');
  });

  it('每次 mintGrant 现铸新 pass:两次铸造的 pass 不是同一对象,且各自独立一次性', async () => {
    const r0 = canaryRec();
    const t = await rig();
    const a = await t.m.mintGrant(candOf(r0));
    const b = await t.m.mintGrant(candOf(r0));
    if (!a.ok || !b.ok) throw new Error('expected ok');
    expect(a.pass).not.toBe(b.pass);
    a.discard();
    expect(() =>
      requireGrowth(b.pass, t.w.round, { cap: 'grant', cand: candOf(r0) }),
    ).not.toThrow();
  });
});
