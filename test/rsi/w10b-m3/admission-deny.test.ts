/**
 * W0-53 第 4.1 条的表,每行一条:真回合、真读口(`makeGrowthReaders`)、真铸造口、真写者与复核;假件只有事实源。
 * 每一行都在两个起点上跑:没有准入文件(放行时会新建 probing)、探针已凑齐(放行时会 admitted)。两处都要求准入文件逐字节不变。
 */
import { describe, expect, it } from 'vitest';
import { RSI_ASSEMBLY_CAPS, RSI_V1B_CAPS } from '../../../src/contracts/rsi-phase-caps.js';
import { RsiLockError } from '../../../src/rsi/lock-error.js';
import { makeGrowthReaders } from '../../../src/rsi/personal/growth/readers.js';
import {
  ADMISSION_GROWTH_STAGE,
  makeAdmissionPassMint,
} from '../../../src/rsi/personal/growth/admission-mint.js';
import { PersonalLockLost } from '../../../src/rsi/personal/stage/errors.js';
import {
  evaluateGrowth,
  isGrowthPass,
  requireGrowth,
} from '../../../src/rsi/personal/stage/growth.js';
import { STAGE_ALL, cand, openBoth, readers } from '../stage/c1-fixture.js';
import { caught, greenSources, makeRig, piProbing, type Rig, type RigOpts } from './fixture.js';

const STARTS = [
  ['没有准入文件', null],
  ['探针已凑齐', piProbing()],
] as const;

/** 两个起点各跑一次,要求拒绝码精确相等、准入文件逐字节不变、没有残留 tmp */
async function denies(o: RigOpts, codes: string[], check?: (r: Rig) => void): Promise<void> {
  for (const [name, entry] of STARTS) {
    const r = await makeRig({ entry, ...o });
    const before = await r.text();
    expect(
      (await r.run()).map((d) => d.code),
      name,
    ).toEqual(codes);
    expect(await r.text(), name).toBe(before);
    expect(
      (await r.names()).filter((n) => n.endsWith('.tmp')),
      name,
    ).toEqual([]);
    check?.(r);
  }
}

describe('对照:全绿时两个起点都会写', () => {
  it('没有准入文件 → probing 第 1 代;探针已凑齐 → admitted', async () => {
    const a = await makeRig();
    expect(await a.run()).toEqual([]);
    expect(await a.entry()).toMatchObject({ state: 'probing', generation: 1 });
    expect(await a.entry('claude')).toBeUndefined();
    const b = await makeRig({ entry: piProbing() });
    expect(await b.run()).toEqual([]);
    expect(await b.entry()).toMatchObject({ state: 'admitted', generation: 1, reason: null });
  });
});

describe('4.1 表:缺什么就拒', () => {
  it('admission_stage_missing:stage 未给 / 不含 admission → growth_unwired,铸造口零读', async () => {
    await denies({ stage: null }, ['growth_unwired']);
    await denies({ stage: { ops: new Set(['bootstrap']) } }, ['growth_unwired']);
    const w = await openBoth();
    for (const stage of [undefined, { ops: new Set(['grant'] as const) }, { ops: null }]) {
      const rd = readers();
      const mint = makeAdmissionPassMint({ round: w.round, readers: rd, stage: stage as never });
      expect(await mint()).toEqual({ ok: false, code: 'growth_unwired' });
      expect(rd.calls).toEqual([]);
    }
  });

  it('admission_phase_or_cap_missing:相位 1 且全能力 → phase;V1b 六项各缺一项 → phase;都零写入', async () => {
    await denies({ sources: { phase: 1 } }, ['phase']);
    expect(RSI_V1B_CAPS).toHaveLength(6);
    for (const k of RSI_V1B_CAPS) {
      const wired = new Set<string>(RSI_ASSEMBLY_CAPS);
      wired.delete(k);
      await denies({ sources: { wired } }, ['phase']);
    }
  });

  it('admission_loop_off:自动循环未开启 / 未确认 → config;状态文件不合规 → state_invalid', async () => {
    const config = (over: object) => ({
      config: async () => ({ trusted: true, autoEnabled: true, confirmed: true, ...over }),
    });
    await denies({ sources: config({ autoEnabled: false }) }, ['config']);
    await denies({ sources: config({ confirmed: false }) }, ['config']);
    await denies(
      { sources: { state: async () => ({ valid: false, paused: false, flags: false }) } },
      ['state_invalid'],
    );
  });

  it('admission_paused_or_recovering:暂停 / 熔断、所有者变更、S0 故障、恢复未完成、外部否决 → 各自的拒绝码', async () => {
    await denies(
      { sources: { state: async () => ({ valid: true, paused: true, flags: false }) } },
      ['paused'],
    );
    await denies(
      { sources: { state: async () => ({ valid: true, paused: false, flags: true }) } },
      ['flags'],
    );
    await denies({ sources: { s0Clean: false } }, ['safety_fault']);
    await denies(
      { sources: { barrier: async () => ({ ok: false, code: 'recovery_incomplete' }) } },
      ['recovery_incomplete'],
    );
    await denies({ sources: { externalVeto: async () => ({ vetoed: true, why: 'marker' }) } }, [
      'stale:vetoed',
    ]);
    await denies(
      {
        sources: {
          externalVeto: async () => {
            throw new Error('unreadable');
          },
        },
      },
      ['stale:veto_unreadable'],
    );
  });

  it('admission_recheck_unwired:复核端口未给 → growth_denied:recheck_unwired,pass 已作废', async () => {
    await denies({ recheck: null }, ['growth_denied:recheck_unwired'], (r) => {
      expect(r.trace).toEqual(['collect', 'mint', 'step', 'revoke']);
      expect(() => requireGrowth(r.passes[0]!, r.both.round, { cap: 'admission' })).toThrow(
        'already_used',
      );
    });
  });

  it('admission_pause_between_mint_and_rename:tmp 写完之后出现暂停 → 不 rename、pass 作废;purge journal 出现同样不落盘', async () => {
    let paused = false;
    await denies(
      {
        sources: { externalVeto: async () => ({ vetoed: paused, why: 'marker' }) as never },
        beforeRename: async (r) => {
          // 此刻 tmp 已写好:不落盘靠复核,不靠「还没写」
          expect((await r.names()).some((n) => n.endsWith('.tmp'))).toBe(true);
          paused = true;
        },
      },
      ['growth_denied:stale:vetoed'],
      (r) => {
        paused = false;
        expect(() => requireGrowth(r.passes[0]!, r.both.round, { cap: 'admission' })).toThrow(
          'already_used',
        );
      },
    );
    let journal = false;
    await denies(
      {
        sources: { purgeJournalPresent: async () => journal },
        beforeRename: () => void (journal = true),
      },
      ['growth_denied:purge'],
      () => void (journal = false),
    );
  });

  it('admission_input_unreadable:收集器报「不判定」→ 不铸 pass、不推进也不撤销,只记原因码', async () => {
    await denies(
      { reads: { ledger: async () => ({ kind: 'invalid' }) } },
      ['admission_ledger_invalid'],
      (r) => expect(r.trace).toEqual(['collect']),
    );
  });

  it('admission_file_invalid:准入文件不合规 → admission_file_unreadable,不覆盖;铸造被拒时同样不覆盖', async () => {
    const raw = '{"schema_version":1,"agents":{"pi":{"state":"admitted"}}}';
    const r = await makeRig({ raw });
    expect(await r.run()).toEqual([{ op: 'admission', code: 'admission_file_unreadable' }]);
    expect(await r.text()).toBe(raw);
    expect(() => requireGrowth(r.passes[0]!, r.both.round, { cap: 'admission' })).toThrow();
    const d = await makeRig({ raw, sources: { phase: 1 } });
    expect((await d.run()).map((x) => x.code)).toEqual(['phase', 'admission_file_unreadable']);
    expect(await d.text()).toBe(raw);
  });

  it('admission_lock_lost:任一把锁丢失 → 原样上抛,准入文件不变', async () => {
    for (const [name, entry] of STARTS) {
      const a = await makeRig({ entry });
      const before = await a.text();
      a.both.rsi.held = false;
      expect(await caught(a.run()), name).toBeInstanceOf(RsiLockError);
      expect(await a.text()).toBe(before);
      const b = await makeRig({ entry });
      b.both.personalRaw.held = false;
      expect(await caught(b.run()), name).toBeInstanceOf(PersonalLockLost);
      expect(await b.text()).toBe(before);
      // 铸出 pass 之后才丢:由写者的断言上抛
      const c = await makeRig({ entry, beforeRename: (r) => void (r.both.rsi.held = false) });
      expect(await caught(c.run()), name).toBeInstanceOf(RsiLockError);
      expect(await c.text()).toBe(before);
    }
  });

  it('admission_mint_personal_lock_lost:铸造口自己就上抛个人锁丢失,不折成普通拒绝码', async () => {
    const w = await openBoth();
    const mint = makeAdmissionPassMint({
      round: w.round,
      readers: makeGrowthReaders(greenSources({ locks: () => w.personal.assertHeld() })),
      stage: ADMISSION_GROWTH_STAGE,
    });
    expect(await caught(mint())).toBeNull();
    w.personalRaw.held = false;
    expect(await caught(mint())).toBeInstanceOf(PersonalLockLost);
  });
});

describe('候选类 op 不因准入接线而放行', () => {
  it('shadow_to_canary_still_denied_by_g11:相位 2、全能力、其余检查全绿 → 仍拒 admission;admission 读口恒未接线', async () => {
    const w = await openBoth();
    const real = makeGrowthReaders(greenSources());
    const req = { op: 'shadow_to_canary', cand: cand() } as const;
    expect(await real.admission(w.round, req)).toEqual({
      wired: false,
      effective: false,
      versionsMatch: false,
    });
    const rd = readers({ admission: (round, q) => real.admission(round, q) });
    expect(await evaluateGrowth(w.round, req, rd, STAGE_ALL)).toEqual({
      ok: false,
      code: 'admission',
    });
    // 对照:G11 之外确实全绿
    expect(isGrowthPass(await evaluateGrowth(w.round, req, readers(), STAGE_ALL))).toBe(true);
  });
});
