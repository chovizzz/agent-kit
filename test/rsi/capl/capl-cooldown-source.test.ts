/**
 * CAP-LC(契约 W0-49 占位):digest 冷却读口 `makeLedgerCooldownSource` 与过滤器合成的不变量(fast-check)。
 *  I1 窗口内恒拒、窗口外放行:适配器集合成员 ⇔ 契约谓词 `utcDay(at) + days > today`;边界 `at + days == today` 放行;
 *     单调性:账固定、today 递增时 active 集合只收缩(`active(t2) ⊆ active(t1)`),每个簇至多一次 true → false,绝不 false → true。
 *  I2 读不到 = 全拒:账损坏 / 不安全 / 读抛错 / today 非法 → `unavailable` → 过滤器对**任意**簇恒 true;账缺失 / 目录缺失 = 合法空集(对照:放行)。
 * 读口只经 `StoreFs.read`(内存假件,与真实现同一契约:ok / missing / unsafe / 抛错)。
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  RSI_COOLDOWN_KINDS,
  RSI_EFFECTS_FILE,
  addUtcDays,
  cooldownActive,
  utcDay,
  type RsiEffectsLedger,
} from '../../../src/contracts/rsi-store.js';
import { makeCooldownFilter, readCooldown } from '../../../src/rsi/digest-cooldown.js';
import type { StoreFileRead, StoreFs } from '../../../src/rsi/store/fs-port.js';
import { makeLedgerCooldownSource } from '../../../src/rsi/store/cooldown-source.js';

const fsOf = (read: () => StoreFileRead | Promise<StoreFileRead>): StoreFs => ({
  read: async (name) => {
    if (name !== RSI_EFFECTS_FILE) return { kind: 'missing' };
    return read();
  },
  writeTmp: async () => {
    throw new Error('read-only');
  },
  commitTmp: async () => {
    throw new Error('read-only');
  },
  removeTmp: async () => {
    throw new Error('read-only');
  },
  appendSynced: async () => {
    throw new Error('read-only');
  },
});

type Cd = RsiEffectsLedger['cooldowns'][number];
const ledgerOf = (cooldowns: Cd[]): RsiEffectsLedger => ({
  schema_version: 1,
  gen: 1,
  blacklist: [],
  tombstones: [],
  cooldowns,
  applied: [],
});
const okFs = (cooldowns: Cd[]): StoreFs =>
  fsOf(() => ({ kind: 'ok', bytes: Buffer.from(JSON.stringify(ledgerOf(cooldowns))) }));
const sourceOf = (fs: StoreFs | null) => makeLedgerCooldownSource({ fs: async () => fs });

// 2020-01-01 起 ±约 10 年的 UTC 时刻(整毫秒);today 取 `YYYY-MM-DD`
const T0 = Date.parse('2020-01-01T00:00:00.000Z');
const ms = fc.integer({ min: 0, max: 3650 * 86_400_000 }).map((n) => T0 + n);
const iso = ms.map((n) => new Date(n).toISOString());
const dayOf = ms.map((n) => new Date(n).toISOString().slice(0, 10));
const idArb = fc.stringMatching(/^c_[0-9a-f]{8}$/);
/** 同一账里 (cluster_id, kind) 唯一:id 取自去重集合,kind 固定一种 */
const cdsArb = fc.uniqueArray(idArb, { minLength: 0, maxLength: 12 }).chain((ids) =>
  fc.tuple(
    ...ids.map((id) =>
      fc.record({
        cluster_id: fc.constant(id),
        kind: fc.constantFrom(...RSI_COOLDOWN_KINDS),
        days: fc.integer({ min: 1, max: 400 }),
        at: iso,
      }),
    ),
  ),
) as fc.Arbitrary<Cd[]>;

describe('I1 窗口内恒拒、窗口外放行(适配器 × 过滤器)', () => {
  it('property:适配器集合成员 ⇔ cooldownActive;过滤器丢弃 ⇔ 成员(窗口内恒拒、窗口外放行)', async () => {
    await fc.assert(
      fc.asyncProperty(cdsArb, dayOf, async (cds, today) => {
        const r = await sourceOf(okFs(cds)).activeClusterIds(today);
        expect(r.kind).toBe('ok');
        if (r.kind !== 'ok') return;
        for (const c of cds) {
          expect(r.active.has(c.cluster_id), `${c.cluster_id} at=${c.at} days=${c.days}`).toBe(
            cooldownActive(c, today),
          );
        }
        // 过滤器侧:成员簇 → true(不提);非成员 → false(放行)
        const port = {
          source: sourceOf(okFs(cds)),
          clusterId: (s: readonly { id: string }[]) => s[0]?.id ?? null,
        };
        const read = await readCooldown(port as never, new Date(`${today}T12:00:00.000Z`));
        const filter = makeCooldownFilter(port as never, read);
        for (const c of cds) {
          expect(filter([{ id: c.cluster_id }] as never, [] as never)).toBe(
            cooldownActive(c, today),
          );
        }
        expect(filter([{ id: 'c_ffffffff' }] as never, [] as never)).toBe(false);
      }),
      { numRuns: 100 },
    );
  });

  it('边界(逐点):at+days == today → 放行;前一天 → 拒;后一天 → 放行', async () => {
    const at = '2026-11-01T23:59:59.999Z';
    const c: Cd = { cluster_id: 'c_00000001', kind: 'expired', days: 30, at };
    const end = addUtcDays(utcDay(at), 30); // 2026-12-01:到期当天已放行
    const act = async (d: string) => {
      const r = await sourceOf(okFs([c])).activeClusterIds(d);
      return r.kind === 'ok' && r.active.has('c_00000001');
    };
    expect(end).toBe('2026-12-01');
    expect(await act('2026-11-30')).toBe(true);
    expect(await act(end)).toBe(false);
    expect(await act('2026-12-02')).toBe(false);
  });

  it('property 单调性:today 递增 → active 只收缩;每个簇至多一次 true → false,绝不 false → true', async () => {
    await fc.assert(
      fc.asyncProperty(
        cdsArb,
        fc.array(dayOf, { minLength: 2, maxLength: 8 }),
        async (cds, days) => {
          const sorted = [...new Set(days)].sort();
          const src = sourceOf(okFs(cds));
          let prev: ReadonlySet<string> | null = null;
          for (const d of sorted) {
            const r = await src.activeClusterIds(d);
            if (r.kind !== 'ok') throw new Error('unexpected unavailable');
            if (prev !== null)
              for (const id of r.active) expect(prev.has(id), `${id}@${d}`).toBe(true);
            prev = r.active;
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe('I2 读不到 = 全拒(fail-closed);缺失 = 合法空集(对照)', () => {
  const failures: [string, StoreFs | 'dir_throws'][] = [
    ['账损坏(非 JSON)', fsOf(() => ({ kind: 'ok', bytes: Buffer.from('{not json') }))],
    ['账 schema 不合规', fsOf(() => ({ kind: 'ok', bytes: Buffer.from('{"schema_version":2}') }))],
    ['账不安全(链接 / 属主)', fsOf(() => ({ kind: 'unsafe', why: 'symlink' }))],
    [
      '读抛错(带路径的异常文本)',
      fsOf(() => {
        throw new Error('EACCES /very/secret/path');
      }),
    ],
    ['状态目录不安全(fs 工厂抛错)', 'dir_throws'],
  ];

  it.each(failures)(
    '%s → unavailable(固定短码,不泄漏文本);过滤器对任意簇恒 true',
    async (_n, f) => {
      const src = makeLedgerCooldownSource({
        fs: async () => {
          if (f === 'dir_throws') throw new Error('state_dir_unsafe /very/secret/path');
          return f;
        },
      });
      const r = await src.activeClusterIds('2026-11-10');
      expect(r).toEqual({ kind: 'unavailable', why: 'ledger_unreadable' });
      const port = { source: src, clusterId: (s: readonly { id: string }[]) => s[0]?.id ?? null };
      const read = await readCooldown(port as never, new Date('2026-11-10T00:00:00Z'));
      const filter = makeCooldownFilter(port as never, read);
      await fc.assert(
        fc.property(idArb, (id) => filter([{ id }] as never, [] as never) === true),
        { numRuns: 50 },
      );
    },
  );

  it.each(['2026-99-99', '2026-02-30', '2026-13-01'])(
    'today 形状对但不是真实日历日(%s)→ unavailable invalid_date',
    async (bad) => {
      expect(await sourceOf(okFs([])).activeClusterIds(bad)).toEqual({
        kind: 'unavailable',
        why: 'invalid_date',
      });
    },
  );

  it('today 格式非法 → unavailable invalid_date(契约谓词不校验格式,这里先挡)', async () => {
    for (const bad of ['', '2026-1-1', '2026-11-10T00:00:00Z', 'x']) {
      expect(await sourceOf(okFs([])).activeClusterIds(bad)).toEqual({
        kind: 'unavailable',
        why: 'invalid_date',
      });
    }
  });

  it('对照:账文件缺失 / 状态目录缺失(null)= 合法空集,过滤器放行(「一律拒」不是 fail-closed)', async () => {
    for (const f of [fsOf(() => ({ kind: 'missing' })), null]) {
      const r = await sourceOf(f).activeClusterIds('2026-11-10');
      expect(r).toEqual({ kind: 'ok', active: new Set() });
    }
  });
});
