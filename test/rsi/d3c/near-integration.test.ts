/**
 * D3c 集成:真 `RsiStore`(内存 `StoreFs`)+ 真 `legacyKeyedEffects` + 真 `makeNearFpSource` + 真能力判定 + 真 `recoverTerminalEffects`。
 * 能力的「冻结」靠测试缝(可变的 algo 对象,`NEAR_ALGO.frozen` 自 D3-nf(W0-50 占位)起为 true;未冻结分支只经本文件的显式 algo 缝演练)。
 * 覆盖:`algo_unfrozen_veto_revokes_but_defers_near_effects`(账零写)、`no_blacklist_item_before_near_capability`、
 * `freeze_after_draft_never_causes_key_conflict_or_silent_legacy_item`(冻结后同键落地带真 near_fp,不是 `[]`,不 key_conflict)、
 * `near_fp_unreadable_defers_not_empty`、`recoverTerminalEffects` 两遍(终态批次 / `rolling_back ∧ vetoed` 的 E1)在能力 ready 后重算再落、重复恢复幂等。
 */
import { describe, expect, it } from 'vitest';
import type { PersonalLifecycleRecord } from '../../../src/contracts/rsi-personal.js';
import { legacyKeyedEffects } from '../../../src/rsi/personal/effects-adapter.js';
import { newLayerRecorder } from '../../../src/rsi/personal/effects-layers.js';
import { recoverTerminalEffects } from '../../../src/rsi/personal/effects-recover.js';
import { parseHead } from '../../../src/rsi/personal/facts/facts-pure.js';
import type { FpKeyPort, NearAlgo } from '../../../src/rsi/personal/fp/fp-ports.js';
import { makeNearFpProducer, nearSketch } from '../../../src/rsi/personal/fp/near-algo.js';
import { makeNearFpCapabilitySource } from '../../../src/rsi/personal/fp/near-capability.js';
import { makeNearFpSource } from '../../../src/rsi/personal/fp/near-source.js';
import { TEST_KEY } from '../d1a/d1a-fixture.js';
import { makeWorld as makeFactsWorld } from '../d1a/facts-world.js';
import { entry, rec } from '../personal/transition-fixture.js';
import { MemStore } from '../personal/w3-fixture.js';
import { makeWorld as makeStoreWorld } from '../store/store-fixture.js';

const AT_TERMINAL = '2026-11-10T08:00:00.000Z';

async function setup() {
  const fw = makeFactsWorld();
  const relPath = fw.rec.target_paths[0] as string;
  const head = parseHead(fw.headText as string, relPath);
  if (head === null) throw new Error('夹具错误');
  const sha = head.sha256;
  const sw = await makeStoreWorld('mem');
  const store = new MemStore();
  const algo = { version: 'rsi-near-v1', frozen: false, threshold: 0.5 };
  const keyState = { mode: 'ok' as 'ok' | 'absent' };
  const fpKey: FpKeyPort = {
    read: async () =>
      keyState.mode === 'ok' ? { kind: 'ok', key: Uint8Array.from(TEST_KEY) } : { kind: 'absent' },
    ensure: async () => 'exists',
  };
  const producer = makeNearFpProducer(TEST_KEY);
  const near = makeNearFpSource({
    capability: makeNearFpCapabilitySource({ producer, fpKey, algo: algo as NearAlgo }),
    producer,
    headAtoms: { read: async () => fw.headText },
  });
  const recorder = newLayerRecorder();
  const effects = legacyKeyedEffects({ sink: sw.store.sink, store, recorder, near });
  const vetoedTerminal = (id: string): PersonalLifecycleRecord =>
    rec('rejected', {
      id,
      content_sha256: sha,
      terminal_reason: 'vetoed',
      transitions: [
        entry(1, 'proposed', '2026-10-01T00:00:00.000Z'),
        entry(2, 'rejected', AT_TERMINAL),
      ],
    });
  return {
    sw,
    store,
    algo,
    keyState,
    effects,
    recorder,
    sha,
    sketch: nearSketch(TEST_KEY, head.body),
    vetoedTerminal,
    ledger: () => sw.backend.readLedger(),
  };
}

describe('终态批次(terminal:)——能力未就绪延后,就绪后同键落地', () => {
  it('algo_unfrozen:revoke 之外的账效果整批延后,账零写入;recover 报 deferred;层记录不是待对账', async () => {
    const s = await setup();
    s.store.put(s.vetoedTerminal('ra_0123456789ab'));
    const r = await recoverTerminalEffects({ store: s.store, effects: s.effects });
    expect(r.deferred).toEqual(['ra_0123456789ab']);
    expect(r.applied).toEqual([]);
    expect(r.failed).toEqual([]);
    const led = await s.ledger();
    expect(led.gen).toBe(0);
    expect(led.blacklist).toEqual([]);
    expect(led.tombstones).toEqual([]);
    expect(led.applied).toEqual([]);
    expect(
      s.recorder.records.some((x) => x.cause === 'near_fp_deferred:capability_algo_unfrozen'),
    ).toBe(true);
  });

  it('freeze_after_draft:冻结(测试缝)后再恢复 → 同键落地,黑名单项带真 near_fp(非 [],= 手写草图),墓碑同批;再恢复一次 already,无 key_conflict', async () => {
    const s = await setup();
    s.store.put(s.vetoedTerminal('ra_0123456789ab'));
    await recoverTerminalEffects({ store: s.store, effects: s.effects });
    expect((await s.ledger()).blacklist).toEqual([]); // no_blacklist_item_before_near_capability

    s.algo.frozen = true;
    const r2 = await recoverTerminalEffects({ store: s.store, effects: s.effects });
    expect(r2.applied).toEqual(['ra_0123456789ab']);
    expect(r2.failed).toEqual([]);
    const led = await s.ledger();
    expect(led.blacklist).toHaveLength(1);
    expect(led.blacklist[0]?.near_fp).toEqual(s.sketch);
    expect(led.blacklist[0]?.near_fp.length).toBeGreaterThan(0);
    expect(led.tombstones.map((t) => t.id)).toEqual(['ra_0123456789ab']);

    const r3 = await recoverTerminalEffects({ store: s.store, effects: s.effects });
    expect(r3.failed).toEqual([]);
    expect(r3.already).toEqual(['ra_0123456789ab']);
    expect((await s.ledger()).blacklist).toHaveLength(1);
  });

  it('near_fp_unreadable_defers_not_empty:能力就绪但 fp.key 读不到 → 仍 deferred,账里没有任何 []-占位项', async () => {
    const s = await setup();
    s.algo.frozen = true;
    s.keyState.mode = 'absent';
    s.store.put(s.vetoedTerminal('ra_0123456789ab'));
    const r = await recoverTerminalEffects({ store: s.store, effects: s.effects });
    expect(r.deferred).toEqual(['ra_0123456789ab']);
    expect((await s.ledger()).blacklist).toEqual([]);
    expect(
      s.recorder.records.some((x) => x.cause === 'near_fp_deferred:capability_key_unavailable'),
    ).toBe(true);
    // key 恢复后落地
    s.keyState.mode = 'ok';
    const r2 = await recoverTerminalEffects({ store: s.store, effects: s.effects });
    expect(r2.applied).toEqual(['ra_0123456789ab']);
    expect((await s.ledger()).blacklist[0]?.near_fp).toEqual(s.sketch);
  });
});

describe('第二遍(E1):rolling_back ∧ vetoed 的候选', () => {
  const rolling = (s: Awaited<ReturnType<typeof setup>>): PersonalLifecycleRecord =>
    rec('rolling_back', {
      id: 'ra_ba9876543210',
      content_sha256: s.sha,
      rollback: { phase: 'rollback_requested', reason: 'vetoed', target_terminal: 'rolled_back' },
    });

  it('algo_unfrozen_veto_revokes_but_defers_near_effects:第二遍 deferred,账零写入;冻结后补落带 near_fp 的黑名单项', async () => {
    const s = await setup();
    s.store.put(rolling(s));
    const r = await recoverTerminalEffects({ store: s.store, effects: s.effects });
    expect(r.veto.deferred).toEqual(['ra_ba9876543210']);
    expect(r.veto.applied).toEqual([]);
    expect((await s.ledger()).blacklist).toEqual([]);

    s.algo.frozen = true;
    const r2 = await recoverTerminalEffects({ store: s.store, effects: s.effects });
    expect(r2.veto.applied).toEqual(['ra_ba9876543210']);
    expect(r2.failed).toEqual([]);
    const led = await s.ledger();
    expect(led.blacklist.map((b) => b.candidate_id)).toEqual(['ra_ba9876543210']);
    expect(led.blacklist[0]?.near_fp).toEqual(s.sketch);

    const r3 = await recoverTerminalEffects({ store: s.store, effects: s.effects });
    expect(r3.veto.already).toEqual(['ra_ba9876543210']);
  });
});
