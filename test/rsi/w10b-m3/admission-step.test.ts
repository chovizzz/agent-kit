/**
 * W0-53 第 4.2 条:`runAdmissionStep` 的固定顺序与 pass 的作废;`revokeAdmission` 只撤销。
 * 「`unchanged` 后作废」单独用不推进 `gen` 的假汇点测:真写适配器结束时总推进 `gen`,旧 pass 会因此失效,掩盖漏掉的 `discard`。
 */
import { describe, expect, it } from 'vitest';
import { runAdmissionStep } from '../../../src/rsi/canary/admission-step.js';
import {
  revokeAdmission,
  type AdmissionInputs,
  type AdmissionStep,
} from '../../../src/rsi/canary/admission-write.js';
import { collectAdmissionInputs } from '../../../src/rsi/canary/admission-inputs.js';
import { RsiLockError } from '../../../src/rsi/lock-error.js';
import {
  ADMISSION_GROWTH_STAGE,
  makeAdmissionPassMint,
} from '../../../src/rsi/personal/growth/admission-mint.js';
import { makeGrowthReaders } from '../../../src/rsi/personal/growth/readers.js';
import {
  checkGrowthVeto,
  requireGrowth,
  type GrowthPass,
} from '../../../src/rsi/personal/stage/growth.js';
import { openBoth } from '../stage/c1-fixture.js';
import {
  MULTI,
  caught,
  greenReads,
  greenSources,
  hookTxn,
  hooksLedger,
  makeRig,
  piAdmitted,
  piFailed,
  piProbing,
} from './fixture.js';

const OP = { cap: 'admission' } as const;
async function inputsOf(over: Parameters<typeof greenReads>[0] = {}): Promise<AdmissionInputs> {
  const r = await collectAdmissionInputs(greenReads(over));
  expect(r.kind === 'ok' ? 'ok' : r.code).toBe('ok');
  return (r as Extract<typeof r, { kind: 'ok' }>).inputs;
}

/** 真铸造口 + 不推进 `gen` 的假汇点;返回拒绝码与「之后再用同一 pass」的结果 */
async function withFakeSink(result: AdmissionStep | Error) {
  const w = await openBoth();
  const readers = makeGrowthReaders(greenSources());
  const mint = makeAdmissionPassMint({ round: w.round, readers, stage: ADMISSION_GROWTH_STAGE });
  let pass: GrowthPass | undefined;
  const trace: string[] = [];
  const inputs = await inputsOf();
  const run = runAdmissionStep<GrowthPass>({
    collect: async () => ({ kind: 'ok', inputs }),
    mint: async () => {
      const m = await mint();
      if (m.ok) pass = m.pass;
      return m;
    },
    step: async () => {
      trace.push('step');
      if (result instanceof Error) throw result;
      return result;
    },
    revoke: async () => {
      trace.push('revoke');
      // 走到撤销时手里的 pass 必须已经作废
      expect(() => requireGrowth(pass!, w.round, OP)).toThrow('already_used');
      return { kind: 'unchanged' };
    },
  });
  const out = await run.then(
    (d) => d.map((x) => x.code),
    (e: unknown) => e,
  );
  expect(w.round.gen(), '假汇点不推进 gen').toBe(0);
  const again = (): void => requireGrowth(pass!, w.round, OP);
  return { out, trace, again, pass: pass!, w, readers };
}

describe('runAdmissionStep:pass 的作废', () => {
  it('admission_unchanged_discards_pass:unchanged → 不报原因码、不撤销;同一 pass 再用被拒', async () => {
    const r = await withFakeSink({ kind: 'unchanged' });
    expect(r.out).toEqual([]);
    expect(r.trace).toEqual(['step']);
    expect(r.again).toThrow('already_used');
    expect(await caught(checkGrowthVeto(r.pass, r.w.round, OP, r.readers))).toMatchObject({
      reason: 'already_used',
    });
  });

  it('blocked 的三种结局与抛错都作废 pass;只有 growth_denied 才走撤销', async () => {
    const unreadable = await withFakeSink({ kind: 'blocked', why: 'admission_file_unreadable' });
    expect(unreadable.out).toEqual(['admission_file_unreadable']);
    expect(unreadable.trace).toEqual(['step']);
    expect(unreadable.again).toThrow('already_used');
    for (const why of ['growth_denied', 'growth_denied:recheck_unwired'] as const) {
      const r = await withFakeSink({ kind: 'blocked', why });
      expect(r.out).toEqual([why]);
      expect(r.trace).toEqual(['step', 'revoke']);
      expect(r.again).toThrow('already_used');
    }
    const lost = new RsiLockError('lock_lost');
    const t = await withFakeSink(lost);
    expect(t.out).toBe(lost);
    expect(t.trace).toEqual(['step']);
    expect(t.again).toThrow('already_used');
  });

  it('对照:written 不作废(由提交前复核消耗)', async () => {
    const r = await withFakeSink({ kind: 'written', changes: [] });
    expect(r.out).toEqual([]);
    expect(r.again).not.toThrow();
  });
});

describe('拒绝之后只撤销', () => {
  it('admission_paused_multi_marker_still_revoked:暂停时 admitted 出现多标记 → 仍撤销为 failed(multi_marker)', async () => {
    const r = await makeRig({
      entry: piAdmitted(),
      sources: { state: async () => ({ valid: true, paused: true, flags: false }) },
      reads: {
        paused: async () => true,
        ledger: async () => ({ kind: 'ok', lines: MULTI.lines }),
        stats: async () => MULTI.stats,
      },
    });
    expect((await r.run()).map((d) => d.code)).toEqual(['paused']);
    expect(r.trace).toEqual(['collect', 'mint', 'revoke']);
    expect(await r.entry()).toMatchObject({ state: 'failed', reason: 'multi_marker' });
    // 减影响写不置脏,也不让本轮未决
    expect(r.both.round.safetyDirty.isDirty()).toBe(false);
    expect(r.both.round.unsettled()).toEqual([]);
  });

  it('相位 1 / 能力缺失时 probing 里的多标记同样撤销', async () => {
    const r = await makeRig({
      entry: piProbing(),
      sources: { phase: 1 },
      reads: {
        phase: 1,
        ledger: async () => ({
          kind: 'ok',
          lines: [
            {
              ...MULTI.lines[0]!,
              arm: 'excluded',
              reason: 'admission_probe',
              candidate_id: null,
              p: 0,
              probe_generation: 1,
              probe_ticket: 1,
            } as never,
          ],
        }),
        stats: async () => MULTI.stats,
      },
    });
    expect((await r.run()).map((d) => d.code)).toEqual(['phase']);
    expect(await r.entry()).toMatchObject({ state: 'failed', reason: 'multi_marker' });
  });
});

describe('revokeAdmission:只产生 failed', () => {
  const cases: [string, Parameters<typeof makeRig>[0]][] = [
    ['没有条目(推进时会 arm)', {}],
    ['探针已凑齐(推进时会 admitted)', { entry: piProbing() }],
    ['失败且要求重开(推进时会重新 arm)', { entry: piFailed() }],
    ['准入后版本变了(推进时会重新 arm)', { entry: piAdmitted({ agent_version: '1.4.9' }) }],
  ];
  it.each(cases)('revoke_never_arms_or_admits:%s → unchanged,零写入', async (_n, o) => {
    const inputs: AdmissionInputs = { ...(await inputsOf()), rearm: ['pi'] };
    const r = await makeRig(o);
    const before = await r.text();
    const deps = {
      io: r.w.io,
      rsiDir: r.w.rsi,
      locks: { rsi: r.both.rsi, personal: r.both.personal },
    };
    expect(await revokeAdmission(deps, inputs)).toEqual({ kind: 'unchanged' });
    expect(await r.text()).toBe(before);
    // 对照:同样的事实走推进路径确实会写
    const green = await makeRig({
      ...o,
      reads: { hooksLedger: async () => hooksLedger(hookTxn(1)) },
    });
    expect(await green.run()).toEqual([]);
    expect(await green.text()).not.toBe(before);
  });

  it('两把锁先于任何读写断言;丢锁 → 上抛、零写入', async () => {
    const r = await makeRig({ entry: piAdmitted() });
    const before = await r.text();
    const inputs: AdmissionInputs = {
      ...(await inputsOf()),
      postAdmissionMultiMarker: { claude: false, pi: true },
    };
    const deps = {
      io: r.w.io,
      rsiDir: r.w.rsi,
      locks: { rsi: r.both.rsi, personal: r.both.personal },
    };
    r.both.rsi.held = false;
    expect(await caught(revokeAdmission(deps, inputs))).toBeInstanceOf(RsiLockError);
    expect(await r.text()).toBe(before);
    r.both.rsi.held = true;
    expect(await revokeAdmission(deps, inputs)).toMatchObject({
      kind: 'written',
      changes: [{ agent: 'pi', from: 'admitted', to: 'failed' }],
    });
    expect(await r.entry()).toMatchObject({ state: 'failed', reason: 'multi_marker' });
  });
});
