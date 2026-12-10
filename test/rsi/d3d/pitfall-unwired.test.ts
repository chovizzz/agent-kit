/**
 * D3d W0-40 第 14 条:踩坑候选的确定性拒绝码 `pitfall_unwired`(主代理 2026-12-07 裁定第 4 条)。
 * 钉住:读口未接通 → 事实层 `'unwired'`(仅该错误类;其它读错误仍 null → internal)→ G3 红 → `rejected`,
 * **不置 breaker**,同轮规则类候选照常。
 */
import { describe, expect, it } from 'vitest';
import { RSI_GATE_REASONS } from '../../../src/contracts/rsi.js';
import { makeFactsProvider } from '../../../src/rsi/personal/facts/facts-provider.js';
import { makeGateContextReader } from '../../../src/rsi/personal/facts/gate-context-reader.js';
import { PitfallUnwiredError } from '../../../src/rsi/personal/gate-types.js';
import { g3, runGates } from '../../../src/rsi/personal/gates.js';
import { recoverTerminalEffects } from '../../../src/rsi/personal/effects-recover.js';
import { terminalEffectsOf } from '../../../src/rsi/personal/terminal-effects.js';
import { runPersonalStep } from '../../../src/rsi/personal/candidate-step.js';
import { fingerprintOf, makeWorld, readersOf } from '../d1a/facts-world.js';
import {
  DEFAULT_SIGNALS,
  NOW,
  draftOf,
  gateFactsNoBusy,
  goodFacts,
  staged,
  toolSignal,
  world3,
} from '../personal/w3-fixture.js';

const PIT = { kind: 'fact', volatility: 'volatile', trigger: 'pnpm test' } as const;
const pitDraft = () => draftOf(PIT);

describe('G3:failureTriggerHits = unwired', () => {
  it('pitfall_unwired 是登记在册的闸原因码', () => {
    expect(RSI_GATE_REASONS).toContain('pitfall_unwired');
  });
  it('踩坑候选 + unwired → 红 pitfall_unwired;runGates 为 red(不是 internal)', () => {
    const f = { ...goodFacts(pitDraft()), failureTriggerHits: 'unwired' as const };
    expect(g3(f)).toEqual({ red: 'pitfall_unwired' });
    expect(runGates(f)).toEqual({ kind: 'red', gate: 'g3', reason: 'pitfall_unwired' });
  });
  it('更早的闸红先到(g3_sessions 先于 pitfall_unwired)', () => {
    const f0 = goodFacts(pitDraft());
    const ev = (f0.evidence ?? []).slice(0, 1);
    expect(g3({ ...f0, evidence: ev, failureTriggerHits: 'unwired' })).toEqual({
      red: 'g3_sessions',
    });
  });
  it('负向对照:null 仍抛(读失败),数字命中 ≥ 2 仍绿', () => {
    expect(() => g3({ ...goodFacts(pitDraft()), failureTriggerHits: null })).toThrow();
    expect(g3({ ...goodFacts(pitDraft()), failureTriggerHits: 3 })).toBeNull();
  });
  it('规则类候选不受影响(failureTriggerHits 传 0 且不被读)', () => {
    expect(g3(goodFacts())).toBeNull();
  });
});

describe('读口与事实层', () => {
  it('生产 GateContextReader.failureTriggerHits 抛 PitfallUnwiredError(不是 GateUnavailableError)', async () => {
    const reader = makeGateContextReader({
      existing: async () => {
        throw new Error('unused');
      },
      budget: async () => {
        throw new Error('unused');
      },
      observer: { observe: async () => ({ sessions: [], signals: [] }) },
      pass2: async () => ({ clean: true }),
      now: () => NOW,
    });
    await expect(reader.failureTriggerHits('x')).rejects.toBeInstanceOf(PitfallUnwiredError);
  });
  it('facts-provider:读口抛 PitfallUnwiredError → failureTriggerHits = unwired(非 null)', async () => {
    const w = makeWorld(PIT);
    const base = readersOf(w);
    const f = makeFactsProvider({
      readers: {
        ...base,
        context: {
          ...base.context,
          failureTriggerHits: async () => {
            throw new PitfallUnwiredError();
          },
        },
      },
      fingerprint: fingerprintOf,
      now: () => NOW,
    });
    const gf = await f.gateFacts(w.rec, w.wc);
    expect(gf).not.toBeNull();
    expect(gf?.failureTriggerHits).toBe('unwired');
  });
  it('facts-provider:读口抛别的错误 → 整体 null(仍走 internal,不被当作 unwired)', async () => {
    const w = makeWorld(PIT);
    const base = readersOf(w);
    const f = makeFactsProvider({
      readers: {
        ...base,
        context: {
          ...base.context,
          failureTriggerHits: async () => {
            throw new Error('signal store down');
          },
        },
      },
      fingerprint: fingerprintOf,
      now: () => NOW,
    });
    expect(await f.gateFacts(w.rec, w.wc)).toBeNull();
  });
  it('facts-provider:规则类候选不调用 failureTriggerHits', async () => {
    const w = makeWorld();
    const base = readersOf(w);
    let called = 0;
    const f = makeFactsProvider({
      readers: {
        ...base,
        context: {
          ...base.context,
          failureTriggerHits: async () => {
            called += 1;
            throw new PitfallUnwiredError();
          },
        },
      },
      fingerprint: fingerprintOf,
      now: () => NOW,
    });
    const gf = await f.gateFacts(w.rec, w.wc);
    expect(gf?.failureTriggerHits).toBe(0);
    expect(called).toBe(0);
  });
});

describe('个人步:pitfall 被拒,不熔断,同轮 rule 候选照常', () => {
  it('pitfall_unwired_rejected_no_breaker_rule_candidate_proceeds', async () => {
    const w = world3();
    // 踩坑提案用另一个聚类(Git),避免与规则候选同聚类触发 G7 排队而与本测试无关
    const pitSignals = [
      toolSignal(11, '2026-11-01', 11, { tool_name: 'Git' }),
      toolSignal(12, '2026-11-02', 12, { tool_name: 'Git' }),
    ];
    const pitOpts = {
      ...PIT,
      atomId: 'pnpm-test-pitfall',
      proposalId: '2026-11-05-002',
      signals: pitSignals,
    };
    w.signals = [...DEFAULT_SIGNALS, ...pitSignals];
    w.stagedList = [staged(pitOpts), staged()];
    const pitId = draftOf(pitOpts).id;
    const ruleId = draftOf().id;
    expect(pitId).not.toBe(ruleId);
    w.gateFacts.fn = async (rec) => {
      if (rec.id === pitId) {
        return gateFactsNoBusy(draftOf(pitOpts), { failureTriggerHits: 'unwired' });
      }
      return gateFactsNoBusy();
    };
    const r = await runPersonalStep(w.d);
    expect(r.breaker).toBeNull();
    expect(r.halted).toBeNull();
    expect(r.gated.find((g) => g.id === pitId)?.outcome).toBe('red:pitfall_unwired');
    expect(r.gated.find((g) => g.id === ruleId)?.outcome).toBe('green');
    const pr = w.store.records.get(pitId);
    expect(pr?.lifecycle).toBe('rejected');
    expect(pr?.transitions.at(-1)?.reason).toBe('pitfall_unwired');
    expect(w.store.records.get(ruleId)?.lifecycle).toBe('shadow');
  });
  it('对照:读失败(null)仍是 gate_internal 熔断', async () => {
    const w = world3();
    w.stagedList = [staged()];
    w.gateFacts.fn = async () => null;
    expect((await runPersonalStep(w.d)).breaker).toBe('gate_internal');
  });
});

describe('pitfall_unwired:无墓碑、无冷却(主代理 2026-12-07 第二轮裁定第 1 条;W0-40 第 14 条)', () => {
  const pitSignals = [
    toolSignal(11, '2026-11-01', 11, { tool_name: 'Git' }),
    toolSignal(12, '2026-11-02', 12, { tool_name: 'Git' }),
  ];
  const pitOpts = {
    ...PIT,
    atomId: 'pnpm-test-pitfall',
    proposalId: '2026-11-05-002',
    signals: pitSignals,
  };
  const setup = () => {
    const w = world3();
    w.signals = [...DEFAULT_SIGNALS, ...pitSignals];
    w.stagedList = [staged(pitOpts)];
    const pitId = draftOf(pitOpts).id;
    w.gateFacts.fn = async () =>
      gateFactsNoBusy(draftOf(pitOpts), { failureTriggerHits: 'unwired' });
    return { w, pitId };
  };
  it('pitfall_unwired_rejection_writes_no_tombstone_no_cooldown', async () => {
    const { w, pitId } = setup();
    const r = await runPersonalStep(w.d);
    expect(r.breaker).toBeNull();
    expect(w.store.records.get(pitId)?.lifecycle).toBe('rejected');
    expect(w.effects.filter((e) => e.type === 'write_tombstone')).toEqual([]);
    expect(w.effects.filter((e) => e.type === 'start_cooldown')).toEqual([]);
  });
  it('terminalEffectsOf(恢复路径同源):该终态记录不含 write_tombstone / start_cooldown', async () => {
    const { w, pitId } = setup();
    await runPersonalStep(w.d);
    const rec = w.store.records.get(pitId);
    expect(rec).toBeDefined();
    expect(terminalEffectsOf(rec as NonNullable<typeof rec>)).toEqual([]);
  });
  it('生产落地路径(recoverTerminalEffects,assemble-growth 与 S1 同调):pitfall_unwired 终态 → 报告全空、不调落地端口、重跑幂等;对照:别的闸红终态仍落一批墓碑', async () => {
    const { w, pitId } = setup();
    await runPersonalStep(w.d);
    const calls: string[] = [];
    const sink = {
      applyOnce: async (key: string, effects: readonly { type: string }[]) => {
        calls.push(`${key}:${effects.map((e) => e.type).join('+')}`);
        return 'applied' as const;
      },
    };
    const store = { readAll: async () => w.store.readAll() };
    for (let i = 0; i < 2; i++) {
      const r = await recoverTerminalEffects({ store, effects: sink });
      expect(r.applied, `run ${i}`).toEqual([]);
      expect(r.already).toEqual([]);
      expect(r.deferred).toEqual([]);
      expect(r.failed).toEqual([]);
      expect(r.skipped).toBeNull();
    }
    expect(calls).toEqual([]);
    // 对照:同一条记录若是别的闸红终态,批次含 write_tombstone(检查有效)
    const rec = w.store.records.get(pitId);
    expect(rec).toBeDefined();
    const other = {
      ...(rec as NonNullable<typeof rec>),
      transitions: (rec as NonNullable<typeof rec>).transitions.map((t) =>
        t.dim === 'lifecycle' && t.to === 'rejected' ? { ...t, reason: 'g3_sessions' } : t,
      ),
    };
    await recoverTerminalEffects({
      store: { readAll: async () => ({ kind: 'ok', value: [other] }) as never },
      effects: sink,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('write_tombstone');
  });
  it('负向对照:别的闸红(g3_sessions)仍写墓碑(只豁免能力未接通)', async () => {
    const { w, pitId } = setup();
    const f0 = gateFactsNoBusy(draftOf(pitOpts));
    w.gateFacts.fn = async () => ({
      ...f0,
      evidence: (f0.evidence ?? []).slice(0, 1),
      failureTriggerHits: 'unwired' as const,
    });
    await runPersonalStep(w.d);
    const rec = w.store.records.get(pitId);
    expect(rec?.lifecycle).toBe('rejected');
    expect(rec?.transitions.at(-1)?.reason).toBe('g3_sessions');
    expect(w.effects.filter((e) => e.type === 'write_tombstone')).toHaveLength(1);
  });
});
