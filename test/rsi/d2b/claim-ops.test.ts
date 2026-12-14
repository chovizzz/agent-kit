/**
 * D2 S1-b R2(W0-43 第 5 条及其登记的补充):`makeGrowthClaim` 扩到 `shadow_to_canary` / `deploy_inject`;`D2B_GROWTH_STAGE` 逐项装配;
 * 候选类读口(`candidateExtra`、`candidateTaint`)。真回合(`openBoth`)+ 真 `evaluateGrowth` / `checkGrowthVeto` / `requireGrowth`;只有读端口与记录读口是假件
 * (遵守同一契约:读失败 = 抛错或拒绝,绝不返回放行默认值)。期望值手写。
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { RSI_ASSEMBLY_CAPS } from '../../../src/contracts/rsi-phase-caps.js';
import type { PersonalLifecycleRecord } from '../../../src/contracts/rsi-personal.js';
import { BeforeRefUpdateDenied } from '../../../src/rsi/personal/commit.js';
import {
  D2B_GROWTH_OPS,
  D2B_GROWTH_STAGE,
  D3D_GROWTH_STAGE,
  makeGrowthClaim,
} from '../../../src/rsi/personal/growth/claim.js';
import { makeCandidateExtra } from '../../../src/rsi/personal/growth/candidate-extra.js';
import { makeCandidateTaint } from '../../../src/rsi/personal/growth/candidate-taint.js';
import { makeGrowthReaders } from '../../../src/rsi/personal/growth/readers.js';
import type { GrowthReaderSources } from '../../../src/rsi/personal/growth/readers.js';
import { newRoundFacts } from '../../../src/rsi/personal/growth/round-facts.js';
import { PersonalLockLost } from '../../../src/rsi/personal/stage/errors.js';
import {
  evaluateGrowth,
  isGrowthPass,
  type CandidateOpName,
  type GrowthOpName,
  type GrowthReaders,
  type GrowthStage,
} from '../../../src/rsi/personal/stage/growth.js';
import type { TaintScanResult } from '../../../src/rsi/personal/stage/taint-types.js';
import { makeWorld } from '../d1a/facts-world.js';
import { rec } from '../personal/transition-fixture.js';
import { openBoth, readers, STAGE_ALL } from '../stage/c1-fixture.js';

const SHA = 'a'.repeat(64);
const SRC = { run_id: 'run-20261105T000000Z-abc', proposal_id: '2026-11-05-001' } as const;
const CAND_OPS: readonly ('shadow_to_canary' | 'deploy_inject')[] = [
  'shadow_to_canary',
  'deploy_inject',
];
const LIFECYCLE_OF = { shadow_to_canary: 'shadow', deploy_inject: 'canary' } as const;

/** 与 op 相配的权威记录(`rec` 夹具:id `ra_0123456789ab`、sha 全 a) */
const recFor = (op: CandidateOpName, o: Partial<PersonalLifecycleRecord> = {}) =>
  rec(op === 'shadow_to_canary' ? 'shadow' : 'canary', { source_proposal: { ...SRC }, ...o });
const candOf = (r: PersonalLifecycleRecord) => ({ id: r.id, content_sha256: r.content_sha256 });

interface Rig {
  claim: ReturnType<typeof makeGrowthClaim>;
  rd: ReturnType<typeof readers>;
  reads: string[];
  w: Awaited<ReturnType<typeof openBoth>>;
}
async function rig(
  o: {
    stage?: GrowthStage;
    over?: Partial<GrowthReaders>;
    record?: () => Promise<PersonalLifecycleRecord | null>;
    noReadRecord?: true;
  } = {},
): Promise<Rig> {
  const w = await openBoth();
  const rd = readers(o.over ?? {});
  const reads: string[] = [];
  const record = o.record ?? (async () => recFor('shadow_to_canary'));
  const claim = makeGrowthClaim({
    round: w.round,
    readers: rd,
    stage: o.stage ?? D2B_GROWTH_STAGE,
    ...(o.noReadRecord === true
      ? {}
      : {
          readRecord: async (id: string) => {
            reads.push(id);
            return record();
          },
        }),
  });
  return { claim, rd, reads, w };
}

describe('D2B_GROWTH_STAGE(逐项装配)', () => {
  it('ops 恰为 {bootstrap, candidate_create, shadow_to_canary, deploy_inject, grant};不含 admission;D3d 的两个常量原样不动', () => {
    expect([...D2B_GROWTH_OPS].sort()).toEqual([
      'bootstrap',
      'candidate_create',
      'deploy_inject',
      'grant',
      'shadow_to_canary',
    ]);
    expect([...D2B_GROWTH_STAGE.ops].sort()).toEqual([...D2B_GROWTH_OPS].sort());
    expect(D2B_GROWTH_STAGE.ops.has('admission')).toBe(false);
    expect([...D3D_GROWTH_STAGE.ops].sort()).toEqual(['bootstrap', 'candidate_create']);
  });

  it('为什么 admission 不装配:冻结的 OP_CHECK_PROFILE.admission 的 G11 / extra 皆 off,生产读口全绿时 evaluateGrowth 会铸 pass(读口的 wired:false 读不到)', async () => {
    const w = await openBoth();
    const rds = makeGrowthReaders(srcOf());
    const v = await evaluateGrowth(w.round, { op: 'admission' }, rds, STAGE_ALL);
    expect(isGrowthPass(v)).toBe(true);
  });

  for (const op of [
    'bootstrap',
    'candidate_create',
    'shadow_to_canary',
    'deploy_inject',
    'grant',
  ]) {
    it(`growth_unwired_for_unlisted_op:去掉 ${op} → evaluateGrowth 返回 growth_unwired,零读口调用`, async () => {
      const w = await openBoth();
      const rd = readers();
      const ops = new Set<GrowthOpName>(D2B_GROWTH_OPS);
      ops.delete(op as GrowthOpName);
      const req =
        op === 'shadow_to_canary' || op === 'deploy_inject' || op === 'grant'
          ? { op, cand: { id: 'x', content_sha256: SHA, lifecycle: 'shadow', source: SRC } }
          : { op };
      const v = await evaluateGrowth(w.round, req as never, rd, { ops });
      expect(v).toEqual({ ok: false, code: 'growth_unwired' });
      expect(rd.calls).toEqual([]);
    });
  }
});

describe('claim:候选类 op', () => {
  for (const op of CAND_OPS) {
    it(`${op}:放行 → 钩子;钩子调用成功一次,再调 = BeforeRefUpdateDenied(pass_consumed_once_second_use_refused)`, async () => {
      const r0 = recFor(op);
      const t = await rig({ record: async () => r0 });
      const c = await t.claim.claim(op, candOf(r0));
      expect(c.ok).toBe(true);
      if (!c.ok) throw new Error('unreachable');
      await c.hook();
      await expect(c.hook()).rejects.toBeInstanceOf(BeforeRefUpdateDenied);
      expect(t.reads).toEqual([r0.id]);
    });

    it(`${op}:未装配(注入的 stage 不含它)→ growth_unwired,先于 cand 校验与记录读,零读口调用(即使 cand 畸形)`, async () => {
      const ops = new Set<GrowthOpName>(D2B_GROWTH_OPS);
      ops.delete(op);
      const t = await rig({ stage: { ops } });
      expect(await t.claim.claim(op, null)).toEqual({ ok: false, code: 'growth_unwired' });
      expect(await t.claim.claim(op, candOf(recFor(op)))).toEqual({
        ok: false,
        code: 'growth_unwired',
      });
      expect(t.rd.calls).toEqual([]);
      expect(t.reads).toEqual([]);
    });

    it(`${op}:旧 D3d stage 下仍 growth_unwired(同一份 claim 实现,只换注入的 stage)`, async () => {
      const t = await rig({ stage: D3D_GROWTH_STAGE });
      expect(await t.claim.claim(op, candOf(recFor(op)))).toEqual({
        ok: false,
        code: 'growth_unwired',
      });
      expect(t.rd.calls).toEqual([]);
    });

    it(`${op}:cand 缺 / 畸形 → claim_bad_request,零读口、零记录读`, async () => {
      const t = await rig();
      for (const bad of [
        null,
        {},
        { id: '', content_sha256: SHA },
        { id: 'x', content_sha256: '' },
        { id: 1, content_sha256: SHA },
        'x',
      ]) {
        expect(await t.claim.claim(op, bad as never)).toEqual({
          ok: false,
          code: 'claim_bad_request',
        });
      }
      expect(t.rd.calls).toEqual([]);
      expect(t.reads).toEqual([]);
    });

    it(`${op}:记录不存在 / sha 不符 / id 不符 / 读抛错 → 拒绝码(candidate_absent / candidate_changed / record_unreadable),零读口`, async () => {
      const r0 = recFor(op);
      const a = await rig({ record: async () => null });
      expect(await a.claim.claim(op, candOf(r0))).toEqual({ ok: false, code: 'candidate_absent' });
      const b = await rig({ record: async () => ({ ...r0, content_sha256: 'b'.repeat(64) }) });
      expect(await b.claim.claim(op, candOf(r0))).toEqual({ ok: false, code: 'candidate_changed' });
      const c = await rig({
        record: async () => {
          throw new Error('eio');
        },
      });
      expect(await c.claim.claim(op, candOf(r0))).toEqual({ ok: false, code: 'record_unreadable' });
      // 同 sha、不同 id 的记录(读口违约 / 串位)也必须拒绝,不能为另一个候选返回钩子
      const e = await rig({ record: async () => ({ ...r0, id: 'ra_ffffffffffff' }) });
      expect(await e.claim.claim(op, candOf(r0))).toEqual({ ok: false, code: 'candidate_changed' });
      for (const t of [a, b, c, e]) expect(t.rd.calls).toEqual([]);
    });

    it(`${op}:记录读口返回非法值(undefined / 非对象)或字段 getter 抛错 → record_unreadable(不抛、零读口);getter 抛个人失锁 → 原样抛出`, async () => {
      const r0 = recFor(op);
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
        {
          ...r0,
          get source_proposal(): never {
            throw new Error('eio');
          },
        },
      ];
      for (const b of bad) {
        const t = await rig({ record: async () => b as PersonalLifecycleRecord });
        expect(await t.claim.claim(op, candOf(r0))).toEqual({
          ok: false,
          code: 'record_unreadable',
        });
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
      await expect(lost.claim.claim(op, candOf(r0))).rejects.toBeInstanceOf(PersonalLockLost);
    });

    it(`${op}:记录读口抛个人失锁 → 原样抛出(不转成拒绝)`, async () => {
      const r0 = recFor(op);
      const t = await rig({
        record: async () => {
          throw new PersonalLockLost();
        },
      });
      await expect(t.claim.claim(op, candOf(r0))).rejects.toBeInstanceOf(PersonalLockLost);
    });

    it(`${op}:缺记录读口(装配漏接)→ growth_unwired(fail-closed,零读口调用)`, async () => {
      const t = await rig({ noReadRecord: true });
      expect(await t.claim.claim(op, candOf(recFor(op)))).toEqual({
        ok: false,
        code: 'growth_unwired',
      });
      expect(t.rd.calls).toEqual([]);
    });

    it(`${op}:请求里的 lifecycle / source 取自**现读**的权威记录(不取调用方);旧版记录无来源 → source_unknown`, async () => {
      const seen: unknown[] = [];
      const r0 = recFor(op);
      const a = await rig({
        record: async () => r0,
        over: {
          taint: async (round, req) => {
            seen.push(req);
            return {
              capabilityReady: true,
              scan: 'ok',
              rescanRequired: false,
              rescanned: true,
              rescanRoundId: round.id,
              candidate: 'clean',
            };
          },
        },
      });
      expect((await a.claim.claim(op, candOf(r0))).ok).toBe(true);
      expect(seen[0]).toMatchObject({
        op,
        cand: {
          id: r0.id,
          content_sha256: r0.content_sha256,
          lifecycle: r0.lifecycle,
          source: SRC,
        },
      });
      const b = await rig({ record: async () => recFor(op, { source_proposal: null }) });
      expect(await b.claim.claim(op, candOf(r0))).toEqual({ ok: false, code: 'source_unknown' });
    });

    it(`${op}:记录字段各只读一次(claim_record_fields_read_once):getter 每读一次换一个值,请求里的 id / sha / lifecycle / source 是校验时那一份,每个字段恰读一次`, async () => {
      const r0 = recFor(op);
      const reads = { id: 0, content_sha256: 0, lifecycle: 0, source_proposal: 0 };
      const flipped: Record<keyof typeof reads, unknown> = {
        id: 'ra_ffffffffffff',
        content_sha256: 'f'.repeat(64),
        lifecycle: 'blocked',
        source_proposal: { run_id: 'run-20990101T000000Z-zzz', proposal_id: 'p' },
      };
      const sneaky = { ...r0 };
      for (const k of Object.keys(reads) as (keyof typeof reads)[]) {
        const first = r0[k];
        Object.defineProperty(sneaky, k, {
          enumerable: true,
          get: () => (++reads[k] === 1 ? first : flipped[k]),
        });
      }
      const seen: unknown[] = [];
      const t = await rig({
        record: async () => sneaky as PersonalLifecycleRecord,
        over: {
          taint: async (round, req) => {
            seen.push(req);
            return {
              capabilityReady: true,
              scan: 'ok',
              rescanRequired: false,
              rescanned: true,
              rescanRoundId: round.id,
              candidate: 'clean',
            };
          },
        },
      });
      expect((await t.claim.claim(op, candOf(r0))).ok).toBe(true);
      expect(seen[0]).toMatchObject({
        op,
        cand: {
          id: r0.id,
          content_sha256: r0.content_sha256,
          lifecycle: r0.lifecycle,
          source: SRC,
        },
      });
      expect(reads).toEqual({ id: 1, content_sha256: 1, lifecycle: 1, source_proposal: 1 });
    });

    it(`${op}_pause_between_guard_and_write:claim 之后、钩子之前出现外部否决(B / U / 暂停 / 凭据)→ 钩子 BeforeRefUpdateDenied(stale:vetoed),pass 已消耗`, async () => {
      const r0 = recFor(op);
      const t = await rig({ record: async () => r0 });
      const c = await t.claim.claim(op, candOf(r0));
      if (!c.ok) throw new Error('expected ok');
      Object.assign(t.rd, {
        externalVeto: async () => ({ vetoed: true as const, why: 'marker' as const }),
      });
      await expect(c.hook()).rejects.toMatchObject({
        name: 'BeforeRefUpdateDenied',
        code: 'stale:vetoed',
      });
      // 已作废:撤掉否决后再调也不放行
      Object.assign(t.rd, { externalVeto: async () => ({ vetoed: false as const }) });
      await expect(c.hook()).rejects.toBeInstanceOf(BeforeRefUpdateDenied);
    });

    it(`${op}:外部否决 → stale:vetoed;claim 与钩子之间有被包装的写 → 钩子 BeforeRefUpdateDenied(stale:gen_changed)`, async () => {
      const r0 = recFor(op);
      const v = await rig({
        record: async () => r0,
        over: { externalVeto: async () => ({ vetoed: true, why: 'credential' }) },
      });
      expect(await v.claim.claim(op, candOf(r0))).toEqual({ ok: false, code: 'stale:vetoed' });
      const t = await rig({ record: async () => r0 });
      const c = await t.claim.claim(op, candOf(r0));
      if (!c.ok) throw new Error('expected ok');
      await t.w.round.writeAdapter('candidate_record', async () => undefined)();
      await expect(c.hook()).rejects.toMatchObject({
        name: 'BeforeRefUpdateDenied',
        code: 'stale:gen_changed',
      });
    });
  }

  it('属性:任一读口拒绝 → claim 恒 {ok:false}、不返回钩子;读口全绿 → 钩子至多成功一次(幂等性:第 2..n 次恒拒)', async () => {
    const denies: [string, Partial<GrowthReaders>][] = [
      [
        'paused',
        { state: async () => ({ valid: true, paused: true, flags: false, safetyFault: false }) },
      ],
      [
        'flags',
        { state: async () => ({ valid: true, paused: false, flags: true, safetyFault: false }) },
      ],
      ['repo', { repo: async () => ({ ok: false as const, code: 'repo' as const }) }],
      [
        'recovery_incomplete',
        { barrier: async () => ({ ok: false as const, code: 'recovery_incomplete' as const }) },
      ],
      ['purge', { purge: async () => ({ capabilityReady: true, journalPresent: true }) }],
      [
        'judge_unavailable',
        { judge: async () => ({ ok: false as const, code: 'judge_unavailable' as const }) },
      ],
      ['throttled', { throttle: async () => ({ due: false }) }],
      [
        'admission',
        { admission: async () => ({ wired: false, effective: false, versionsMatch: false }) },
      ],
      [
        'near_fp_unavailable',
        { extra: async () => ({ ok: false as const, code: 'near_fp_unavailable' as const }) },
      ],
    ];
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...CAND_OPS),
        fc.integer({ min: -1, max: denies.length - 1 }),
        fc.integer({ min: 2, max: 5 }),
        async (op, i, n) => {
          const r0 = recFor(op);
          const pick = i < 0 ? undefined : denies[i];
          const t = await rig({ record: async () => r0, over: pick?.[1] ?? {} });
          const c = await t.claim.claim(op, candOf(r0));
          if (pick !== undefined) {
            expect(c).toEqual({ ok: false, code: pick[0] });
            return;
          }
          if (!c.ok) throw new Error('expected ok');
          await c.hook();
          for (let k = 1; k < n; k++) {
            await expect(c.hook()).rejects.toBeInstanceOf(BeforeRefUpdateDenied);
          }
        },
      ),
      { numRuns: 60 },
    );
  });

  it('candidate_create 的钩子保持 D3d 行为(只消费、不重读否决):claim 之后的否决不在本钩子拦截(已接受残余:消费侧 hint 现读)', async () => {
    const t = await rig();
    const c = await t.claim.claim('candidate_create', null);
    if (!c.ok) throw new Error('expected ok');
    Object.assign(t.rd, {
      externalVeto: async () => ({ vetoed: true as const, why: 'marker' as const }),
    });
    await expect(c.hook()).resolves.toBeUndefined();
  });

  it('candidate_create 行为不变:cand 必须 null;op 之外的字符串 = growth_unwired(跨信任边界)', async () => {
    const t = await rig();
    expect(await t.claim.claim('candidate_create', null)).toMatchObject({ ok: true });
    expect(await t.claim.claim('candidate_create', candOf(recFor('shadow_to_canary')))).toEqual({
      ok: false,
      code: 'claim_bad_request',
    });
    expect(await t.claim.claim('nope' as never, null)).toEqual({
      ok: false,
      code: 'growth_unwired',
    });
  });
});

function srcOf(over: Partial<GrowthReaderSources> = {}): GrowthReaderSources {
  return {
    phase: 2,
    wired: new Set<string>(RSI_ASSEMBLY_CAPS),
    roundFacts: newRoundFacts(),
    l0Due: true,
    s0Clean: true,
    config: async () => ({ trusted: true, autoEnabled: true, confirmed: true }),
    state: async () => ({ valid: true, paused: false, flags: false }),
    repo: async () => ({ ok: true }),
    barrier: async () => ({ ok: true }),
    purgeJournalPresent: async () => false,
    judge: { slot: null, readRecord: async () => null },
    extra: { check: async () => ({ ok: true }) },
    externalVeto: async () => ({ vetoed: false }),
    locks: async () => undefined,
    ...over,
  };
}

describe('生产读口(makeGrowthReaders)对候选类 op', () => {
  it('grant_denied_admission_until_w10b:读口 admission 恒 wired:false → shadow_to_canary / grant / deploy_inject 在 G11 恒拒 admission(其余读口全绿)', async () => {
    const w = await openBoth();
    const rf = newRoundFacts();
    rf.recordRescanDone(w.round.id);
    rf.recordScan(w.round.id, 'ok');
    // 只把判官读口换成放行(其余全部是生产映射):G8 过了才轮到 G11
    const rds: GrowthReaders = {
      ...makeGrowthReaders(
        srcOf({
          roundFacts: rf,
          candidateTaint: async () => 'clean',
          candidateExtra: { check: async () => ({ ok: true }) },
        }),
      ),
      judge: async () => ({ ok: true }),
    };
    for (const op of ['shadow_to_canary', 'grant', 'deploy_inject'] as const) {
      const cand = { id: 'x', content_sha256: SHA, lifecycle: 'canary' as const, source: SRC };
      const v = await evaluateGrowth(w.round, { op, cand }, rds, D2B_GROWTH_STAGE);
      expect(v).toEqual({ ok: false, code: 'admission' });
    }
  });

  it('缺 candidateExtra(装配未接)→ extra 位 creation_unready;candidate_create 仍走 CreationExtra,不受影响', async () => {
    const w = await openBoth();
    const rds = makeGrowthReaders(srcOf());
    const cand = { id: 'x', content_sha256: SHA, lifecycle: 'shadow' as const, source: SRC };
    expect(await rds.extra(w.round, { op: 'shadow_to_canary', cand })).toEqual({
      ok: false,
      code: 'creation_unready',
    });
    expect(await rds.extra(w.round, { op: 'candidate_create' })).toEqual({ ok: true });
  });

  it('candidateExtra 抛错 → 读口不吞(由 evaluateGrowth 收敛成 creation_unready);返回 ok:true 才放行', async () => {
    const w = await openBoth();
    const cand = { id: 'x', content_sha256: SHA, lifecycle: 'shadow' as const, source: SRC };
    const rds = makeGrowthReaders(
      srcOf({
        candidateExtra: {
          check: async () => {
            throw new Error('eio');
          },
        },
      }),
    );
    await expect(rds.extra(w.round, { op: 'shadow_to_canary', cand })).rejects.toThrow('eio');
  });

  it('candidateExtra 抛错 → 经 evaluateGrowth 收敛成 creation_unready(其余检查全绿含 G11);同请求 check 返回 ok:true 的对照 → 放行', async () => {
    const cand = { id: 'x', content_sha256: SHA, lifecycle: 'shadow' as const, source: SRC };
    const run = async (check: () => Promise<{ ok: true }>) => {
      const w = await openBoth();
      const rf = newRoundFacts();
      rf.recordRescanDone(w.round.id);
      rf.recordScan(w.round.id, 'ok');
      const rds: GrowthReaders = {
        ...makeGrowthReaders(
          srcOf({ roundFacts: rf, candidateTaint: async () => 'clean', candidateExtra: { check } }),
        ),
        judge: async () => ({ ok: true }),
        admission: async () => ({ wired: true, effective: true, versionsMatch: true }),
      };
      return evaluateGrowth(w.round, { op: 'shadow_to_canary', cand }, rds, D2B_GROWTH_STAGE);
    };
    expect(isGrowthPass(await run(async () => ({ ok: true })))).toBe(true);
    expect(
      await run(async () => {
        throw new Error('eio');
      }),
    ).toEqual({ ok: false, code: 'creation_unready' });
  });
});

describe('candidateExtra(near 能力 / purge / lifecycle / canary 对应)', () => {
  const okDeps = {
    nearFpReady: async () => true,
    purgeJournal: async () => 'absent' as const,
    canaryMatches: async () => true,
  };
  const cand = (op: CandidateOpName, over: object = {}) => ({
    op,
    cand: {
      id: 'x',
      content_sha256: SHA,
      lifecycle: LIFECYCLE_OF[op as 'shadow_to_canary' | 'deploy_inject'] ?? 'canary',
      source: SRC,
      ...over,
    },
  });
  const run = async (d: Parameters<typeof makeCandidateExtra>[0], r: ReturnType<typeof cand>) => {
    const w = await openBoth();
    return makeCandidateExtra(d).check(w.round, r as never);
  };

  it('全绿 → ok', async () => {
    for (const op of ['shadow_to_canary', 'deploy_inject', 'grant'] as const) {
      expect(await run(okDeps, cand(op))).toEqual({ ok: true });
    }
  });

  it('shadow_to_canary_denied_near_fp_not_ready:near 能力非 ready → near_fp_unavailable', async () => {
    expect(
      await run({ ...okDeps, nearFpReady: async () => false }, cand('shadow_to_canary')),
    ).toEqual({ ok: false, code: 'near_fp_unavailable' });
  });

  it('purge journal 在场 → purge;invalid / unreadable / 抛错 → creation_unready', async () => {
    const r = cand('shadow_to_canary');
    expect(await run({ ...okDeps, purgeJournal: async () => 'present' }, r)).toEqual({
      ok: false,
      code: 'purge',
    });
    for (const j of ['invalid', 'unreadable'] as const) {
      expect(await run({ ...okDeps, purgeJournal: async () => j }, r)).toEqual({
        ok: false,
        code: 'creation_unready',
      });
    }
    expect(
      await run(
        {
          ...okDeps,
          purgeJournal: async () => {
            throw new Error('eio');
          },
        },
        r,
      ),
    ).toEqual({ ok: false, code: 'creation_unready' });
  });

  it('lifecycle 与 op 不符 → creation_unready(shadow_to_canary 要 shadow;deploy_inject / grant 要 canary)', async () => {
    expect(await run(okDeps, cand('shadow_to_canary', { lifecycle: 'canary' }))).toEqual({
      ok: false,
      code: 'creation_unready',
    });
    for (const op of ['deploy_inject', 'grant'] as const) {
      for (const lc of ['shadow', 'rolling_back', 'rolled_back', 'proposed']) {
        expect(await run(okDeps, cand(op, { lifecycle: lc }))).toEqual({
          ok: false,
          code: 'creation_unready',
        });
      }
    }
  });

  it('deploy_inject:canary.json 与候选不对应 → creation_unready;shadow_to_canary 不读 canary.json', async () => {
    let asked = 0;
    const d = {
      ...okDeps,
      canaryMatches: async () => {
        asked++;
        return false;
      },
    };
    expect(await run(d, cand('deploy_inject'))).toEqual({ ok: false, code: 'creation_unready' });
    expect(asked).toBe(1);
    expect(await run(d, cand('shadow_to_canary'))).toEqual({ ok: true });
    expect(asked).toBe(1);
  });

  it('来源缺失 → source_unknown(先于其它读)', async () => {
    expect(await run(okDeps, cand('shadow_to_canary', { source: null }))).toEqual({
      ok: false,
      code: 'source_unknown',
    });
  });

  it('非候选类请求(畸形跨界)→ creation_unready', async () => {
    const w = await openBoth();
    const r = await makeCandidateExtra(okDeps).check(w.round, { op: 'admission' } as never);
    expect(r).toEqual({ ok: false, code: 'creation_unready' });
  });
});

describe('candidateTaint(证据摘要 + 污染扫描)', () => {
  const world = makeWorld();
  const base = {
    readRecord: async () => world.rec,
    readStaged: async () => world.sp,
    scan: async (): Promise<TaintScanResult> => ({ kind: 'ok', tainted: [], unknown: [] }),
  };
  const req = (r = world.rec) =>
    ({
      op: 'shadow_to_canary',
      cand: {
        id: r.id,
        content_sha256: r.content_sha256,
        lifecycle: 'shadow',
        source: r.source_proposal,
      },
    }) as never;

  it('摘要相等 ∧ 扫描 ok 且不含该候选 → clean', async () => {
    expect(await makeCandidateTaint(base)(req())).toBe('clean');
  });

  it('扫描判污染 → tainted;扫描判 unknown / unavailable → unknown', async () => {
    const mk = (s: TaintScanResult) => makeCandidateTaint({ ...base, scan: async () => s })(req());
    const c = { id: world.rec.id } as never;
    expect(await mk({ kind: 'ok', tainted: [c], unknown: [] })).toBe('tainted');
    expect(
      await mk({
        kind: 'ok',
        tainted: [],
        unknown: [{ id: world.rec.id, why: 'run_dir_missing' }],
      }),
    ).toBe('unknown');
    expect(await mk({ kind: 'unavailable', why: 'journal_invalid' })).toBe('unknown');
  });

  it('scan_result_malformed_is_unknown:扫描结果元素畸形(非对象 / 无字符串 id)→ unknown(不当作 clean);tainted 与 unknown 两个列表都校验', async () => {
    const mk = (s: unknown) =>
      makeCandidateTaint({ ...base, scan: async () => s as TaintScanResult })(req());
    for (const bad of [['x'], [{}], [{ id: 5 }], [null], 'x', 7]) {
      expect(await mk({ kind: 'ok', tainted: bad, unknown: [] })).toBe('unknown');
      expect(await mk({ kind: 'ok', tainted: [], unknown: bad })).toBe('unknown');
    }
    expect(await mk({ kind: 'ok', tainted: [], unknown: [] })).toBe('clean');
  });

  it('scan_entry_contract_enforced:单候选扫描的条目必须是本候选且形状完整——unknown 缺 / 非法 why、条目 id 不是本候选(unknown / tainted 两个列表)→ unknown,不当作 clean', async () => {
    const mk = (s: unknown) =>
      makeCandidateTaint({ ...base, scan: async () => s as TaintScanResult })(req());
    const id = world.rec.id;
    const other = 'ra_ffffffffffff';
    expect(await mk({ kind: 'ok', tainted: [], unknown: [{ id: '' }] })).toBe('unknown');
    expect(await mk({ kind: 'ok', tainted: [], unknown: [{ id }] })).toBe('unknown');
    expect(await mk({ kind: 'ok', tainted: [], unknown: [{ id, why: 'nope' }] })).toBe('unknown');
    expect(
      await mk({ kind: 'ok', tainted: [], unknown: [{ id: other, why: 'run_dir_missing' }] }),
    ).toBe('unknown');
    expect(await mk({ kind: 'ok', tainted: [{ id: other }], unknown: [] })).toBe('unknown');
    // 对照:合法条目仍按原义
    expect(await mk({ kind: 'ok', tainted: [{ id }], unknown: [] })).toBe('tainted');
    expect(await mk({ kind: 'ok', tainted: [], unknown: [] })).toBe('clean');
  });

  it('record_without_digest_denies_candidate_growth_ops:旧版记录(无摘要)→ unknown;证据被换 → unknown;扫描器不被调用', async () => {
    let scans = 0;
    const scan = async (): Promise<TaintScanResult> => {
      scans++;
      return { kind: 'ok', tainted: [], unknown: [] };
    };
    const legacy = { ...world.rec };
    delete (legacy as { evidence_sha256?: string }).evidence_sha256;
    expect(await makeCandidateTaint({ ...base, readRecord: async () => legacy, scan })(req())).toBe(
      'unknown',
    );
    const other = {
      ...world.sp,
      proposal: {
        ...world.sp.proposal,
        evidence: world.sp.proposal.evidence.map((e) => ({ ...e, excerpt: `${e.excerpt}!` })),
      },
    };
    expect(await makeCandidateTaint({ ...base, readStaged: async () => other, scan })(req())).toBe(
      'unknown',
    );
    expect(scans).toBe(0);
  });

  it('扫描输入取自现读的权威记录:请求里的 source 是干净 run、权威记录的 source 是被污染的 run → 判 tainted(证据核验与扫描同一来源)', async () => {
    const authoritative = world.rec.source_proposal;
    expect(authoritative).toBeTruthy();
    const seenSources: unknown[] = [];
    const scan = async (c: {
      id: string;
      source?: { run_id: string } | null;
    }): Promise<TaintScanResult> => {
      seenSources.push(c.source);
      const bad = c.source?.run_id === authoritative?.run_id;
      return { kind: 'ok', tainted: bad ? [{ id: c.id } as never] : [], unknown: [] };
    };
    const forged = {
      op: 'shadow_to_canary',
      cand: {
        id: world.rec.id,
        content_sha256: world.rec.content_sha256,
        lifecycle: 'shadow',
        source: { run_id: 'run-20990101T000000Z-zzz', proposal_id: 'p' },
      },
    } as never;
    expect(await makeCandidateTaint({ ...base, scan })(forged)).toBe('tainted');
    expect(seenSources).toEqual([authoritative]);
  });

  it('记录缺 / sha 不符 / 暂存提案缺 / 任一读抛错 → unknown;个人失锁原样抛', async () => {
    const r = req();
    expect(await makeCandidateTaint({ ...base, readRecord: async () => null })(r)).toBe('unknown');
    expect(
      await makeCandidateTaint({
        ...base,
        readRecord: async () => ({ ...world.rec, content_sha256: 'c'.repeat(64) }),
      })(r),
    ).toBe('unknown');
    expect(await makeCandidateTaint({ ...base, readStaged: async () => null })(r)).toBe('unknown');
    const boom = async (): Promise<never> => {
      throw new Error('eio');
    };
    expect(await makeCandidateTaint({ ...base, readStaged: boom })(r)).toBe('unknown');
    expect(await makeCandidateTaint({ ...base, scan: boom })(r)).toBe('unknown');
    await expect(
      makeCandidateTaint({
        ...base,
        scan: async () => {
          throw new PersonalLockLost();
        },
      })(r),
    ).rejects.toBeInstanceOf(PersonalLockLost);
  });
});
