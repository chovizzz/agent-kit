/**
 * D3d Seg B:`makeGrowthClaim` / `makeBootstrapAuth` / `makeCreationExtra` / `newRoundFacts` / `makeGrowthReaders`。
 * 真回合(`openBoth`)+ 真 `evaluateGrowth` / `checkGrowthVeto` / `requireGrowth`;只有读端口是假件(遵守同一契约:读失败 = 抛错或拒绝,不返回放行默认值)。期望值手写。
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { BootstrapDenied } from '../../../src/rsi/personal/commit-journal.js';
import { BeforeRefUpdateDenied } from '../../../src/rsi/personal/commit.js';
import { RsiLockError } from '../../../src/rsi/lock-error.js';
import { makeBootstrapAuth } from '../../../src/rsi/personal/growth/bootstrap-auth.js';
import {
  D3D_GROWTH_OPS,
  D3D_GROWTH_STAGE,
  makeGrowthClaim,
} from '../../../src/rsi/personal/growth/claim.js';
import { makeCreationExtra } from '../../../src/rsi/personal/growth/creation-extra-real.js';
import {
  makeGrowthReaders,
  type GrowthReaderSources,
} from '../../../src/rsi/personal/growth/readers.js';
import { newRoundFacts } from '../../../src/rsi/personal/growth/round-facts.js';
import { PersonalLockLost } from '../../../src/rsi/personal/stage/errors.js';
import {
  evaluateGrowth,
  isGrowthPass,
  opOfReq,
  requireGrowth,
  type GrowthReaders,
} from '../../../src/rsi/personal/stage/growth.js';
import { RSI_ASSEMBLY_CAPS } from '../../../src/contracts/rsi-phase-caps.js';
import { cand, openBoth, readers } from '../stage/c1-fixture.js';

const DONE = async (): Promise<void> => undefined;

describe('makeGrowthClaim', () => {
  it('stage.ops 恰为 {bootstrap, candidate_create}', () => {
    expect([...D3D_GROWTH_OPS].sort()).toEqual(['bootstrap', 'candidate_create']);
    expect([...D3D_GROWTH_STAGE.ops].sort()).toEqual(['bootstrap', 'candidate_create']);
  });

  it('candidate_create 放行:返回钩子,钩子调用成功(requireGrowth 消费);钩子再调 = BeforeRefUpdateDenied(pass 已用)', async () => {
    const w = await openBoth();
    const claim = makeGrowthClaim({ round: w.round, readers: readers(), stage: D3D_GROWTH_STAGE });
    const r = await claim.claim('candidate_create', null);
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error('unreachable');
    await r.hook();
    await expect(r.hook()).rejects.toBeInstanceOf(BeforeRefUpdateDenied);
  });

  it('claim 与钩子之间有被包装的写 → 钩子 StaleGrowth 转成 BeforeRefUpdateDenied(gen_changed),引用不动', async () => {
    const w = await openBoth();
    const claim = makeGrowthClaim({ round: w.round, readers: readers(), stage: D3D_GROWTH_STAGE });
    const r = await claim.claim('candidate_create', null);
    if (!r.ok) throw new Error('expected ok');
    await w.round.writeAdapter('candidate_record', DONE)();
    await expect(r.hook()).rejects.toMatchObject({
      name: 'BeforeRefUpdateDenied',
      code: 'stale:gen_changed',
    });
  });

  it('外部否决 → claim 拒绝 stale:vetoed(零钩子);否决读抛错 → stale:veto_unreadable', async () => {
    const w = await openBoth();
    const a = makeGrowthClaim({
      round: w.round,
      readers: readers({ externalVeto: async () => ({ vetoed: true, why: 'marker' }) }),
      stage: D3D_GROWTH_STAGE,
    });
    expect(await a.claim('candidate_create', null)).toEqual({ ok: false, code: 'stale:vetoed' });
    const w2 = await openBoth();
    const b = makeGrowthClaim({
      round: w2.round,
      readers: readers({
        externalVeto: async () => {
          throw new Error('eio');
        },
      }),
      stage: D3D_GROWTH_STAGE,
    });
    expect(await b.claim('candidate_create', null)).toEqual({
      ok: false,
      code: 'stale:veto_unreadable',
    });
  });

  it('shadow_to_canary / deploy_inject → growth_unwired 且零读口调用;cand 非 null → claim_bad_request', async () => {
    const w = await openBoth();
    const rd = readers();
    const claim = makeGrowthClaim({ round: w.round, readers: rd, stage: D3D_GROWTH_STAGE });
    expect(
      await claim.claim('shadow_to_canary', { id: 'c', content_sha256: 'a'.repeat(64) }),
    ).toEqual({
      ok: false,
      code: 'growth_unwired',
    });
    expect(await claim.claim('deploy_inject', null)).toEqual({ ok: false, code: 'growth_unwired' });
    expect(await claim.claim('candidate_create', { id: 'c', content_sha256: 'a' })).toEqual({
      ok: false,
      code: 'claim_bad_request',
    });
    expect(rd.calls).toEqual([]);
  });

  it('读口拒绝(暂停)→ claim 返回对应拒绝码,不抛', async () => {
    const w = await openBoth();
    const claim = makeGrowthClaim({
      round: w.round,
      readers: readers({
        state: async () => ({ valid: true, paused: true, flags: false, safetyFault: false }),
      }),
      stage: D3D_GROWTH_STAGE,
    });
    expect(await claim.claim('candidate_create', null)).toEqual({ ok: false, code: 'paused' });
  });

  it('rsi 失锁(locks 读口抛 lock_lost)原样传播,不被吞成拒绝', async () => {
    const w = await openBoth();
    const claim = makeGrowthClaim({
      round: w.round,
      readers: readers({
        locks: async () => {
          throw new RsiLockError('lock_lost');
        },
      }),
      stage: D3D_GROWTH_STAGE,
    });
    await expect(claim.claim('candidate_create', null)).rejects.toBeInstanceOf(RsiLockError);
  });
});

describe('makeBootstrapAuth', () => {
  it('每个边界新 pass:init 与 cas 各自完整评估(capability 读口被调两次),pass 当场消费', async () => {
    const w = await openBoth();
    const rd = readers();
    const auth = makeBootstrapAuth({ round: w.round, readers: rd, stage: D3D_GROWTH_STAGE });
    await auth.authorize('init');
    await auth.authorize('cas');
    expect(rd.calls.filter((c) => c === 'capability')).toHaveLength(2);
    expect(rd.calls.filter((c) => c === 'externalVeto')).toHaveLength(2);
  });

  it('bootstrap_pass_not_accepted_as_create:bootstrap 铸造的 pass 不能当 candidate_create 消费', async () => {
    const w = await openBoth();
    const v = await evaluateGrowth(w.round, { op: 'bootstrap' }, readers(), D3D_GROWTH_STAGE);
    if (!isGrowthPass(v)) throw new Error('expected pass');
    expect(() => requireGrowth(v, w.round, opOfReq({ op: 'candidate_create' }))).toThrowError(
      /stale_growth/,
    );
  });

  it('拒绝 → BootstrapDenied(step);未铸造的写入为零(gen 不动)', async () => {
    const w = await openBoth();
    const g0 = w.round.gen();
    const auth = makeBootstrapAuth({
      round: w.round,
      readers: readers({
        config: async () => ({ trusted: true, autoEnabled: false, confirmed: true }),
      }),
      stage: D3D_GROWTH_STAGE,
    });
    await expect(auth.authorize('init')).rejects.toMatchObject({ step: 'init' });
    await expect(auth.authorize('cas')).rejects.toBeInstanceOf(BootstrapDenied);
    expect(w.round.gen()).toBe(g0);
  });

  it('个人锁丢失(lock_lost 拒绝码)→ PersonalLockLost,不是 BootstrapDenied', async () => {
    const w = await openBoth();
    w.personalRaw.held = false;
    const auth = makeBootstrapAuth({
      round: w.round,
      readers: readers({
        locks: async () => {
          await w.personalRaw.assertHeld().catch(() => {
            throw new PersonalLockLost();
          });
        },
      }),
      stage: D3D_GROWTH_STAGE,
    });
    await expect(auth.authorize('init')).rejects.toBeInstanceOf(PersonalLockLost);
  });

  it('否决 → BootstrapDenied;读器 rsi 失锁原样上抛', async () => {
    const w = await openBoth();
    const a = makeBootstrapAuth({
      round: w.round,
      readers: readers({ externalVeto: async () => ({ vetoed: true, why: 'flags' }) }),
      stage: D3D_GROWTH_STAGE,
    });
    await expect(a.authorize('cas')).rejects.toBeInstanceOf(BootstrapDenied);
    const w2 = await openBoth();
    const b = makeBootstrapAuth({
      round: w2.round,
      readers: readers({
        externalVeto: async () => {
          throw new RsiLockError('lock_lost');
        },
      }),
      stage: D3D_GROWTH_STAGE,
    });
    await expect(b.authorize('cas')).rejects.toBeInstanceOf(RsiLockError);
  });
});

describe('makeCreationExtra', () => {
  let round: Awaited<ReturnType<typeof openBoth>>['round'];
  beforeAll(async () => {
    round = (await openBoth()).round;
  });
  const rnd = (): typeof round => round;
  const key = { read: async () => ({ kind: 'ok' as const }) } as never;
  const mk = (
    j: () => Promise<'absent' | 'present' | 'invalid' | 'unreadable'>,
    fpKey: unknown = key,
  ) => makeCreationExtra({ purgeJournal: j, fpKey: fpKey as never });
  it('journal 缺 + key ok → ok', async () => {
    expect(await mk(async () => 'absent').check(rnd())).toEqual({ ok: true });
  });
  it('journal 在场 → purge;invalid / unreadable / 抛错 → creation_unready', async () => {
    expect(await mk(async () => 'present').check(rnd())).toEqual({ ok: false, code: 'purge' });
    for (const v of ['invalid', 'unreadable'] as const)
      expect(await mk(async () => v).check(rnd())).toEqual({ ok: false, code: 'creation_unready' });
    expect(
      await mk(async () => {
        throw new Error('x');
      }).check(rnd()),
    ).toEqual({ ok: false, code: 'creation_unready' });
  });
  it('fp.key 非 ok → fp_key_unavailable;读抛错 → creation_unready;purge 先于 key', async () => {
    const bad = { read: async () => ({ kind: 'invalid' }) };
    expect(await mk(async () => 'absent', bad).check(rnd())).toEqual({
      ok: false,
      code: 'fp_key_unavailable',
    });
    const boom = {
      read: async () => {
        throw new Error('eio');
      },
    };
    expect(await mk(async () => 'absent', boom).check(rnd())).toEqual({
      ok: false,
      code: 'creation_unready',
    });
    expect(await mk(async () => 'present', bad).check(rnd())).toEqual({ ok: false, code: 'purge' });
  });
  it('失锁类错误原样上抛(两路读)', async () => {
    await expect(
      mk(async () => {
        throw new RsiLockError('lock_lost');
      }).check(rnd()),
    ).rejects.toBeInstanceOf(RsiLockError);
    const lost = {
      read: async () => {
        throw new PersonalLockLost();
      },
    };
    await expect(mk(async () => 'absent', lost).check(rnd())).rejects.toBeInstanceOf(
      PersonalLockLost,
    );
  });
});

describe('newRoundFacts', () => {
  it('初始 = 未做;recordRescanDone 记 roundId', () => {
    const f = newRoundFacts();
    expect(f.rescan()).toEqual({ roundId: null });
    expect(f.scan()).toEqual({ roundId: null, verdict: null });
    f.recordRescanDone('r1');
    expect(f.rescan()).toEqual({ roundId: 'r1' });
  });
  it('scan 只加严:unavailable > pending > ok,后来的 ok 不冲淡', () => {
    const f = newRoundFacts();
    f.recordScan('r1', 'ok');
    f.recordScan('r1', 'pending');
    f.recordScan('r1', 'ok');
    expect(f.scan().verdict).toBe('pending');
    f.recordScan('r1', 'unavailable');
    f.recordScan('r1', 'pending');
    expect(f.scan().verdict).toBe('unavailable');
  });
  it('畸形 roundId / 判定 → 抛', () => {
    const f = newRoundFacts();
    expect(() => f.recordRescanDone('')).toThrow('round_facts_bad_round');
    expect(() => f.recordScan(undefined as never, 'ok')).toThrow('round_facts_bad_round');
    expect(() => f.recordScan('r', 'toString' as never)).toThrow('round_facts_bad_verdict');
  });
});

function srcOf(over: Partial<GrowthReaderSources> = {}): GrowthReaderSources {
  return {
    phase: 1,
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

describe('makeGrowthReaders', () => {
  it('G1:phase 不够 / wired 缺一 → ready=false;齐 → true(同一份 phase / wired)', async () => {
    const w = await openBoth();
    const req = { op: 'candidate_create' } as const;
    expect((await makeGrowthReaders(srcOf()).capability(w.round, req)).ready).toBe(true);
    expect((await makeGrowthReaders(srcOf({ phase: 0 })).capability(w.round, req)).ready).toBe(
      false,
    );
    const less = new Set<string>(RSI_ASSEMBLY_CAPS);
    less.delete('facts_provider_complete');
    expect((await makeGrowthReaders(srcOf({ wired: less })).capability(w.round, req)).ready).toBe(
      false,
    );
  });
  it('taint:未记录重扫 → rescanned=false;记录别的回合 id → 视为未做;scan 缺 → unavailable', async () => {
    const w = await openBoth();
    const rf = newRoundFacts();
    const r = makeGrowthReaders(srcOf({ roundFacts: rf }));
    let t = await r.taint(w.round, { op: 'candidate_create' });
    expect(t).toMatchObject({ rescanned: false, scan: 'unavailable', rescanRequired: true });
    rf.recordRescanDone('other-round');
    rf.recordScan('other-round', 'ok');
    t = await r.taint(w.round, { op: 'candidate_create' });
    expect(t).toMatchObject({ rescanned: false, scan: 'unavailable' });
    rf.recordRescanDone(w.round.id);
    rf.recordScan(w.round.id, 'ok');
    t = await r.taint(w.round, { op: 'candidate_create' });
    expect(t).toMatchObject({ rescanned: true, rescanRoundId: w.round.id, scan: 'ok' });
  });
  it('taint:候选类 op 缺 candidateTaint → unknown(fail-closed)', async () => {
    const w = await openBoth();
    const t = await makeGrowthReaders(srcOf()).taint(w.round, { op: 'grant', cand: cand() });
    expect(t.candidate).toBe('unknown');
  });
  it('admission 恒 wired:false;extra 非 create op → creation_unready;judge 记录缺 → judge_indeterminate', async () => {
    const w = await openBoth();
    const r: GrowthReaders = makeGrowthReaders(srcOf());
    expect(await r.admission(w.round, { op: 'admission' })).toEqual({
      wired: false,
      effective: false,
      versionsMatch: false,
    });
    expect(await r.extra(w.round, { op: 'grant', cand: cand() })).toEqual({
      ok: false,
      code: 'creation_unready',
    });
    expect(await r.judge(w.round, { op: 'grant', cand: cand() })).toEqual({
      ok: false,
      code: 'judge_indeterminate',
    });
  });
  it('state.safetyFault 取自 s0Clean;purge 能力取自 wired', async () => {
    const w = await openBoth();
    const r = makeGrowthReaders(srcOf({ s0Clean: false, wired: new Set<string>() }));
    expect((await r.state(w.round)).safetyFault).toBe(true);
    expect((await r.purge(w.round)).capabilityReady).toBe(false);
  });
});
