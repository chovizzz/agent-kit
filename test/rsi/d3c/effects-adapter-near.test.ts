/**
 * D3c:`legacyKeyedEffects` 的 near 分层(W0-35第 1 条取代「`near_fp = []` 的硬写」)。假新端口记录收到的调用(同 `asm/b-effects-adapter.test.ts`)。
 * 覆盖:`legacy_adapter_default_near_source_defers_never_empty`、含黑名单的批次整批 deferred(同批墓碑 / 冷却随之延后)、非黑名单批次不受影响、near 失败不抛(丢锁除外)、
 * near 畸形返回 → deferred、层记录非「待对账」(命令退出码不升到 3)、审计键不问 near、`veto_without_candidate_refused`。
 */
import { describe, expect, it } from 'vitest';
import { RsiLockError } from '../../../src/rsi/lock-error.js';
import { legacyKeyedEffects } from '../../../src/rsi/personal/effects-adapter.js';
import {
  isAuditPending,
  isLedgerPending,
  newLayerRecorder,
} from '../../../src/rsi/personal/effects-layers.js';
import type { NearFpSource, NearVerdict } from '../../../src/rsi/personal/near-port.js';
import type { ApplyOnceResult } from '../../../src/rsi/store/ports.js';
import { ID, SHA, entry, rec } from '../personal/transition-fixture.js';
import { MemStore } from '../personal/w3-fixture.js';
import { poisonGetter, poisonProxy } from './near-fixture.js';

const BL = { type: 'blacklist_veto', id: ID, content_sha256: SHA } as const;
const TOMB = { type: 'write_tombstone', id: ID, terminal: 'rejected', reason: 'vetoed' } as const;
const COOL = {
  type: 'start_cooldown',
  cluster_id: 'cluster-1',
  kind: 'auto_rollback',
  days: 90,
} as const;
const NEAR = ['00000001', '00000002'] as const;

function setup(o: { record?: ReturnType<typeof rec> | null } = {}) {
  const store = new MemStore();
  if (o.record !== null) {
    store.put(
      o.record ??
        rec('rejected', {
          transitions: [
            entry(1, 'proposed', '2026-10-01T00:00:00Z'),
            entry(2, 'rejected', '2026-10-05T00:00:00Z'),
          ],
        }),
    );
  }
  const calls: { via: string; key: string; meta: unknown; effects: unknown }[] = [];
  const result: ApplyOnceResult = { ledger: 'committed', audit: 'not_applicable' };
  const sink = {
    applyOnce: async (key: string, effects: unknown, meta?: unknown) => {
      calls.push({ via: 'sink', key, meta, effects });
      return result;
    },
  };
  const userVeto = {
    veto: async (id: string, sha: string, meta: unknown) => {
      calls.push({ via: 'userVeto', key: `veto:${id}:${sha}`, meta, effects: null });
      return result;
    },
    lift: async () => 'absent' as const,
  };
  const recorder = newLayerRecorder();
  const nearCalls: string[] = [];
  const near = (v: NearVerdict | (() => Promise<NearVerdict>)): NearFpSource => ({
    forVeto: async (r) => {
      nearCalls.push(r.id);
      return typeof v === 'function' ? v() : v;
    },
  });
  return { store, calls, sink, userVeto, recorder, near, nearCalls };
}

const ready = (n: readonly string[] = NEAR): NearVerdict => ({ kind: 'ready', near: n });

describe('缺省 near 来源 = 一律 deferred,绝不回落 []', () => {
  it('legacy_adapter_default_near_source_defers_never_empty:缺省(不给 near)→ 含黑名单的 terminal: / veto: 批次 deferred,sink / userVeto 零调用', async () => {
    const f = setup();
    const a = legacyKeyedEffects({
      sink: f.sink,
      userVeto: f.userVeto,
      store: f.store,
      recorder: f.recorder,
    });
    expect(await a.applyOnce(`terminal:${ID}:${SHA}`, [BL, TOMB, COOL])).toBe('deferred');
    expect(await a.applyOnce(`veto:${ID}:${SHA}`, [BL])).toBe('deferred');
    expect(f.calls).toEqual([]);
    expect(f.recorder.records).toEqual([
      {
        kind: 'terminal',
        id: ID,
        ledger: 'not_applicable',
        audit: 'not_applicable',
        cause: 'near_fp_deferred:source_unwired',
      },
      {
        kind: 'veto',
        id: ID,
        ledger: 'not_applicable',
        audit: 'not_applicable',
        cause: 'near_fp_deferred:source_unwired',
      },
    ]);
  });

  it('deferred 的层记录不是「待对账」:命令层 applyLayers 不会把退出码升到 3(isLedgerPending / isAuditPending 均为 false)', async () => {
    const f = setup();
    const a = legacyKeyedEffects({ sink: f.sink, store: f.store, recorder: f.recorder });
    await a.applyOnce(`terminal:${ID}:${SHA}`, [BL]);
    const r = f.recorder.records[0];
    expect(r).toBeDefined();
    if (r === undefined) return;
    expect(isLedgerPending(r)).toBe(false);
    expect(isAuditPending(r)).toBe(false);
  });

  it('对照:给 ready 的来源后同一批次落地,meta.near_fp = 来源给的值(非 [] 占位),经 sink / userVeto 各一次', async () => {
    const f = setup();
    const a = legacyKeyedEffects({
      sink: f.sink,
      userVeto: f.userVeto,
      store: f.store,
      recorder: f.recorder,
      near: f.near(ready()),
    });
    expect(await a.applyOnce(`terminal:${ID}:${SHA}`, [BL, TOMB])).toBe('applied');
    expect(await a.applyOnce(`veto:${ID}:${SHA}`, [BL])).toBe('applied');
    expect(f.calls.map((c) => [c.via, (c.meta as { near_fp: string[] }).near_fp])).toEqual([
      ['sink', [...NEAR]],
      ['userVeto', [...NEAR]],
    ]);
    expect(f.nearCalls).toEqual([ID, ID]);
  });

  it('near 来源收到的是持锁读到的权威记录(不是调用方给的键拼出来的);每个黑名单批次问一次', async () => {
    const f = setup();
    let seen: unknown;
    const a = legacyKeyedEffects({
      sink: f.sink,
      store: f.store,
      recorder: f.recorder,
      near: {
        forVeto: async (r) => {
          seen = r;
          return ready();
        },
      },
    });
    await a.applyOnce(`terminal:${ID}:${SHA}`, [BL]);
    expect(seen).toMatchObject({ id: ID, content_sha256: SHA, fp_hmac: '0123456789abcdef' });
  });
});

describe('只有含 blacklist_veto 的批次才问 near', () => {
  it('只有墓碑 / 冷却的批次:缺省来源也不 deferred;meta.near_fp = [](与今天逐字节等价,不是黑名单项占位)', async () => {
    const f = setup();
    const a = legacyKeyedEffects({ sink: f.sink, store: f.store, recorder: f.recorder });
    expect(await a.applyOnce(`terminal:${ID}:${SHA}`, [TOMB, COOL])).toBe('applied');
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.meta).toEqual({
      event_at: '2026-10-05T00:00:00Z',
      fp_hmac: '0123456789abcdef',
      near_fp: [],
    });
  });

  it('只有墓碑 / 冷却的批次不调用 near 来源;审计键(audit:)既不读记录也不问 near', async () => {
    const f = setup({ record: null });
    const a = legacyKeyedEffects({
      sink: f.sink,
      store: f.store,
      recorder: f.recorder,
      near: f.near(ready()),
    });
    const f2 = setup();
    const b = legacyKeyedEffects({
      sink: f2.sink,
      store: f2.store,
      recorder: f2.recorder,
      near: f2.near(ready()),
    });
    await b.applyOnce(`terminal:${ID}:${SHA}`, [TOMB]);
    expect(f2.nearCalls).toEqual([]);
    const line = {
      at: '2026-10-05T00:00:00Z',
      kind: 'transition',
      id: ID,
      dim: 'lifecycle',
      from: 'a',
      to: 'b',
      reason: 'x',
    };
    await a.applyOnce(`audit:${ID}:k1`, [{ type: 'append_audit', line, idem_key: 'k1' } as never]);
    expect(f.nearCalls).toEqual([]);
    expect(f.calls[0]).toMatchObject({ via: 'sink', meta: undefined });
  });

  it('含黑名单的批次整批延后:同批的墓碑 / 冷却不单独落(sink 零调用)', async () => {
    const f = setup();
    const a = legacyKeyedEffects({
      sink: f.sink,
      store: f.store,
      recorder: f.recorder,
      near: f.near({ kind: 'deferred', why: 'capability_algo_unfrozen' }),
    });
    expect(await a.applyOnce(`terminal:${ID}:${SHA}`, [BL, TOMB, COOL])).toBe('deferred');
    expect(f.calls).toEqual([]);
    expect(f.recorder.records[0]?.cause).toBe('near_fp_deferred:capability_algo_unfrozen');
  });
});

describe('near 的错误面:除丢锁外一律 deferred(凭据写不被连带阻塞)', () => {
  it('near_throws_defers_not_rejects:来源抛普通错误 → deferred,不抛', async () => {
    const f = setup();
    const a = legacyKeyedEffects({
      sink: f.sink,
      store: f.store,
      recorder: f.recorder,
      near: {
        forVeto: async () => {
          throw new Error('boom');
        },
      },
    });
    expect(await a.applyOnce(`terminal:${ID}:${SHA}`, [BL])).toBe('deferred');
    expect(f.calls).toEqual([]);
    expect(f.recorder.records[0]?.cause).toBe('near_fp_deferred:source_threw');
  });

  it('丢锁原样抛:RsiLockError 与个人锁丢失(code = PERSONAL_LOCK_LOST)都不被吞成 deferred', async () => {
    for (const err of [
      new RsiLockError('lock_lost'),
      Object.assign(new Error('personal'), { code: 'PERSONAL_LOCK_LOST' }),
    ]) {
      const f = setup();
      const a = legacyKeyedEffects({
        sink: f.sink,
        store: f.store,
        recorder: f.recorder,
        near: {
          forVeto: async () => {
            throw err;
          },
        },
      });
      await expect(a.applyOnce(`terminal:${ID}:${SHA}`, [BL])).rejects.toBe(err);
      expect(f.calls).toEqual([]);
      expect(f.recorder.records).toEqual([]);
    }
  });

  it.each([
    ['ready 但 near 含非法字符', { kind: 'ready', near: ['ZZZZZZZZ'] }],
    [
      'ready 但超过 64 项',
      {
        kind: 'ready',
        near: Array.from({ length: 65 }, (_, i) => i.toString(16).padStart(8, '0')),
      },
    ],
    ['ready 但 near 不是数组', { kind: 'ready', near: 'x' }],
    ['ready 但缺 near', { kind: 'ready' }],
    ['未知 kind', { kind: 'maybe' }],
    ['deferred 但 why 不在白名单', { kind: 'deferred', why: 'whatever\n' }],
    ['null', null],
    ['undefined', undefined],
  ] as const)('来源返回畸形(%s)→ deferred(verdict_invalid),不写账', async (_n, v) => {
    const f = setup();
    const a = legacyKeyedEffects({
      sink: f.sink,
      store: f.store,
      recorder: f.recorder,
      near: { forVeto: async () => v as unknown as NearVerdict },
    });
    expect(await a.applyOnce(`terminal:${ID}:${SHA}`, [BL])).toBe('deferred');
    expect(f.calls).toEqual([]);
    expect(f.recorder.records[0]?.cause).toBe('near_fp_deferred:verdict_invalid');
  });

  it('来源每次现问:deferred 之后同一批次再来,来源变 ready 就落(不缓存 deferred)', async () => {
    const f = setup();
    let v: NearVerdict = { kind: 'deferred', why: 'capability_algo_unfrozen' };
    const a = legacyKeyedEffects({
      sink: f.sink,
      store: f.store,
      recorder: f.recorder,
      near: { forVeto: async () => v },
    });
    expect(await a.applyOnce(`terminal:${ID}:${SHA}`, [BL])).toBe('deferred');
    v = ready();
    expect(await a.applyOnce(`terminal:${ID}:${SHA}`, [BL])).toBe('applied');
    expect(f.calls).toHaveLength(1);
  });
});

describe('异常分类自身不抛(验收评审二轮中 1)', () => {
  it('near_poisoned_rejection_defers_zero_writes:forVeto 拒绝值带抛错的 code getter / 代理陷阱 → deferred(source_threw);账与 UserVetoPort 零调用;不抛', async () => {
    for (const poison of [poisonGetter, poisonProxy]) {
      for (const key of [`terminal:${ID}:${SHA}`, `veto:${ID}:${SHA}`]) {
        const f = setup();
        const a = legacyKeyedEffects({
          sink: f.sink,
          userVeto: f.userVeto,
          store: f.store,
          recorder: f.recorder,
          near: {
            forVeto: async () => {
              throw poison();
            },
          },
        });
        expect(await a.applyOnce(key, [BL])).toBe('deferred');
        expect(f.calls).toEqual([]);
        expect(f.recorder.records[0]?.cause).toBe('near_fp_deferred:source_threw');
      }
    }
  });
  it('real_lock_errors_rethrown:对照:拒绝值为真实锁错误(RsiLockError / code 对象)仍原对象上抛,账零调用', async () => {
    for (const err of [
      new RsiLockError('lock_lost'),
      Object.assign(new Error('personal'), { code: 'PERSONAL_LOCK_LOST' }),
    ]) {
      const f = setup();
      const a = legacyKeyedEffects({
        sink: f.sink,
        userVeto: f.userVeto,
        store: f.store,
        recorder: f.recorder,
        near: {
          forVeto: async () => {
            throw err;
          },
        },
      });
      await expect(a.applyOnce(`veto:${ID}:${SHA}`, [BL])).rejects.toBe(err);
      expect(f.calls).toEqual([]);
    }
  });
});

describe('veto_without_candidate_refused:没有权威记录 = 抛 effects_meta_missing,不问 near、零写入', () => {
  it.each([
    ['记录不存在', null, `veto:${ID}:${SHA}`],
    ['内容哈希对不上', undefined, `veto:${ID}:${'b'.repeat(64)}`],
  ] as const)('%s', async (_n, record, key) => {
    const f = setup({ record: record as null | undefined });
    const a = legacyKeyedEffects({
      sink: f.sink,
      userVeto: f.userVeto,
      store: f.store,
      recorder: f.recorder,
      near: f.near(ready()),
    });
    await expect(a.applyOnce(key, [BL])).rejects.toMatchObject({ code: 'effects_meta_missing' });
    expect(f.nearCalls).toEqual([]);
    expect(f.calls).toEqual([]);
    expect(f.recorder.records).toEqual([]);
  });
});

describe('来源返回对象的读取也在保护范围内', () => {
  it('属性访问器抛普通错误 → deferred(source_threw),不逃出;抛 RsiLockError → 原样上抛', async () => {
    const f = setup();
    const boom = {
      get kind(): never {
        throw new Error('getter boom');
      },
    };
    const a = legacyKeyedEffects({
      sink: f.sink,
      store: f.store,
      recorder: f.recorder,
      near: { forVeto: async () => boom as unknown as NearVerdict },
    });
    expect(await a.applyOnce(`terminal:${ID}:${SHA}`, [BL])).toBe('deferred');
    expect(f.recorder.records[0]?.cause).toBe('near_fp_deferred:source_threw');
    const lock = new RsiLockError('lock_lost');
    const b = legacyKeyedEffects({
      sink: f.sink,
      store: f.store,
      recorder: f.recorder,
      near: {
        forVeto: async () =>
          ({
            get kind(): never {
              throw lock;
            },
          }) as unknown as NearVerdict,
      },
    });
    await expect(b.applyOnce(`terminal:${ID}:${SHA}`, [BL])).rejects.toBe(lock);
  });
  it('near_read_once_delivered_is_validated:getter 交替返回(首次合法、二次 []);自定义迭代器;读元素抛错——交付给账端的恰是校验过的副本或 deferred', async () => {
    // 交替 getter:第 1 次读 near 给合法草图,之后给 []。适配器只读一次 → 落账的 near_fp 是合法草图,绝不是 []
    {
      const f = setup();
      let reads = 0;
      const verdict = {
        kind: 'ready',
        get near(): readonly string[] {
          reads++;
          return reads === 1 ? [...NEAR] : [];
        },
      };
      const a = legacyKeyedEffects({
        sink: f.sink,
        store: f.store,
        recorder: f.recorder,
        near: { forVeto: async () => verdict as unknown as NearVerdict },
      });
      expect(await a.applyOnce(`terminal:${ID}:${SHA}`, [BL])).toBe('applied');
      expect(reads).toBe(1);
      expect((f.calls[0]?.meta as { near_fp?: unknown }).near_fp).toEqual([...NEAR]);
    }
    // why 同理:交替 getter 的 why 只读一次
    {
      const f = setup();
      let reads = 0;
      const verdict = {
        kind: 'deferred',
        get why(): string {
          reads++;
          return reads === 1 ? 'head_absent' : 'not_a_why';
        },
      };
      const a = legacyKeyedEffects({
        sink: f.sink,
        store: f.store,
        recorder: f.recorder,
        near: { forVeto: async () => verdict as unknown as NearVerdict },
      });
      expect(await a.applyOnce(`terminal:${ID}:${SHA}`, [BL])).toBe('deferred');
      expect(reads).toBe(1);
      expect(f.recorder.records[0]?.cause).toBe('near_fp_deferred:head_absent');
    }
    // 自定义迭代器(展开会给 [])无效:交付的是按索引读到的内容
    {
      const f = setup();
      const near = [...NEAR];
      Object.defineProperty(near, Symbol.iterator, { value: () => [][Symbol.iterator]() });
      const a = legacyKeyedEffects({
        sink: f.sink,
        store: f.store,
        recorder: f.recorder,
        near: f.near({ kind: 'ready', near }),
      });
      expect(await a.applyOnce(`terminal:${ID}:${SHA}`, [BL])).toBe('applied');
      expect((f.calls[0]?.meta as { near_fp?: unknown }).near_fp).toEqual([...NEAR]);
    }
    // 读元素抛普通错误 → deferred(source_threw),凭据写不被连带;抛丢锁 → 原样上抛
    {
      const f = setup();
      const bad = new Proxy([...NEAR], {
        get(t, k, r) {
          if (k === '1') throw new Error('elem boom');
          return Reflect.get(t, k, r) as unknown;
        },
      });
      const a = legacyKeyedEffects({
        sink: f.sink,
        store: f.store,
        recorder: f.recorder,
        near: f.near({ kind: 'ready', near: bad }),
      });
      expect(await a.applyOnce(`terminal:${ID}:${SHA}`, [BL])).toBe('deferred');
      expect(f.recorder.records[0]?.cause).toBe('near_fp_deferred:source_threw');
      expect(f.calls).toEqual([]);
      const lock = new RsiLockError('lock_lost');
      const lockArr = new Proxy([...NEAR], {
        get(t, k, r) {
          if (k === '0') throw lock;
          return Reflect.get(t, k, r) as unknown;
        },
      });
      const b = legacyKeyedEffects({
        sink: f.sink,
        store: f.store,
        recorder: f.recorder,
        near: f.near({ kind: 'ready', near: lockArr }),
      });
      await expect(b.applyOnce(`terminal:${ID}:${SHA}`, [BL])).rejects.toBe(lock);
    }
  });
});
