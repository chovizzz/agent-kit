/**
 * W0-53 第 4.3 条的表,每行一条:`collectAdmissionInputs` 对每个输入的读失败 / 缺失的处理。读失败从不换成「看起来正常」的值。
 * 起点是全绿世界(3 张票各被一个静止会话取回),每条只破坏一项。
 */
import { describe, expect, it } from 'vitest';
import type { AdmissionReadPorts } from '../../../src/rsi/canary/admission-inputs.js';
import {
  collectAdmissionInputs,
  quietMinutesOf,
} from '../../../src/rsi/canary/admission-inputs.js';
import type { AdmissionInputs } from '../../../src/rsi/canary/admission-write.js';
import { RsiLockError } from '../../../src/rsi/lock-error.js';
import { PersonalLockLost } from '../../../src/rsi/personal/stage/errors.js';
import { PRODUCTION_SHAPES } from '../../../src/contracts/rsi-hooks.js';
import { T0, adm, admitted } from '../canary/w5-fixture.js';
import {
  MIN,
  MULTI,
  PI_VERSION,
  caught,
  cursorOf,
  greenReads,
  hookTxn,
  hooksLedger,
  live,
  makeRig,
  marker,
  piAdmitted,
  piFailed,
  piProbing,
  ref,
  stat,
} from './fixture.js';

const boom = async (): Promise<never> => {
  throw new Error('EACCES');
};
async function ok(over: Partial<AdmissionReadPorts> = {}): Promise<AdmissionInputs> {
  const r = await collectAdmissionInputs(greenReads(over));
  expect(r.kind === 'ok' ? 'ok' : r.code).toBe('ok');
  return (r as Extract<typeof r, { kind: 'ok' }>).inputs;
}
const code = async (over: Partial<AdmissionReadPorts>): Promise<string> => {
  const r = await collectAdmissionInputs(greenReads(over));
  return r.kind === 'ok' ? 'ok' : r.code;
};
const quiet = (i: AdmissionInputs, n: number): number | null | undefined =>
  i.markers(marker(n))[0]?.quiet_minutes;
const withEntry = (e: ReturnType<typeof piProbing>) => ({
  admission: async () => ({ kind: 'ok', value: adm(e, 'pi') }) as const,
});

describe('4.3 表:逐行', () => {
  it('对照:全绿', async () => {
    const i = await ok();
    expect(i).toMatchObject({ autoLoopEffective: true, phase: 2, autoPaused: false, rearm: [] });
    expect([1, 2, 3].map((n) => quiet(i, n))).toEqual([120, 120, 120]);
    expect(i.agents).toEqual({
      claude: {
        hookCanaryInstalled: false,
        shapeVersion: PRODUCTION_SHAPES.claude.shape_version,
        agentVersion: null,
        maxUsedGeneration: 0,
      },
      pi: {
        hookCanaryInstalled: true,
        shapeVersion: PRODUCTION_SHAPES.pi.shape_version,
        agentVersion: PI_VERSION,
        maxUsedGeneration: 0,
      },
    });
  });

  it('input_phase_and_loop:配置 / 确认读失败、未确认、未开启 → 不有效;这些情形与相位 1 都不取版本', async () => {
    const rows: Partial<AdmissionReadPorts>[] = [
      { auto: () => ({ status: 'invalid' }) },
      { auto: () => ({ status: 'absent' }) },
      {
        auto: () => {
          throw new Error('x');
        },
      },
      { confirmed: boom },
      { confirmed: async () => false },
      { confirmed: async () => 'yes' as never },
    ];
    for (const over of rows) {
      const active: boolean[] = [];
      const i = await ok({
        ...over,
        agentVersions: (a) => (active.push(a), { current: async () => null }),
      });
      expect(i.autoLoopEffective).toBe(false);
      expect(active).toEqual([false]);
    }
    // 相位 1:自动循环本身可以有效(V1a 起),但不取版本,也不 arm / 不 admitted
    for (const entry of [null, piProbing()]) {
      const active: boolean[] = [];
      const r = await makeRig({
        entry,
        reads: {
          phase: 1,
          agentVersions: (a) => (active.push(a), { current: async () => PI_VERSION }),
        },
      });
      const before = await r.text();
      expect(await r.run()).toEqual([]);
      expect(await r.text()).toBe(before);
      expect(active).toEqual([false]);
    }
  });

  it('input_paused_unreadable:读失败 / 非布尔 → 视为暂停', async () => {
    expect((await ok({ paused: boom })).autoPaused).toBe(true);
    expect((await ok({ paused: async () => undefined as never })).autoPaused).toBe(true);
    expect((await ok({ paused: async () => true })).autoPaused).toBe(true);
  });

  it('input_ledger_unreadable:不合规 / 抛错 → 不判定;文件不存在 = 空账', async () => {
    expect(await code({ ledger: async () => ({ kind: 'invalid' }) })).toBe(
      'admission_ledger_invalid',
    );
    expect(await code({ ledger: boom })).toBe('admission_ledger_invalid');
    expect((await ok({ ledger: async () => ({ kind: 'absent' }) })).ledger).toEqual([]);
  });

  it('input_stats_unreadable:会话计数库读失败 → 不判定', async () => {
    expect(await code({ stats: boom })).toBe('admission_stats_unreadable');
  });

  it('input_cursor_unreadable:游标不合规 / 抛错 → 不判定;不存在 → 静止时长 null', async () => {
    expect(await code({ cursor: async () => ({ kind: 'unreadable' }) })).toBe(
      'admission_cursor_invalid',
    );
    expect(await code({ cursor: boom })).toBe('admission_cursor_invalid');
    expect(quiet(await ok({ cursor: async () => ({ kind: 'absent' }) }), 1)).toBeNull();
  });

  it('input_quiet_unknown:会话枚举失败 / 不完整 / 文件不在 → null;别的会话不受影响', async () => {
    expect(quiet(await ok({ sessions: boom }), 1)).toBeNull();
    expect(quiet(await ok({ sessions: async () => null }), 1)).toBeNull();
    const i = await ok({ sessions: async () => new Map([[ref(2), live(2)]]) });
    expect([quiet(i, 1), quiet(i, 2)]).toEqual([null, 120]);
  });

  it('input_post_marker_unreadable:准入时间缺失 / 不可解析,或算的过程中抛错 → 不判定', async () => {
    const want = 'admission_post_marker_unreadable';
    expect(await code(withEntry(piAdmitted({ decided_at: null })))).toBe(want);
    expect(await code(withEntry(piAdmitted({ decided_at: 'not-a-time' })))).toBe(want);
    const lines = new Proxy([], {
      get: (t, k) => {
        if (k === Symbol.iterator) throw new Error('x');
        return Reflect.get(t, k) as unknown;
      },
    });
    expect(
      await code({ ...withEntry(piAdmitted()), ledger: async () => ({ kind: 'ok', lines }) }),
    ).toBe(want);
    const hit = await ok({
      ...withEntry(piAdmitted()),
      ledger: async () => ({ kind: 'ok', lines: MULTI.lines }),
      stats: async () => MULTI.stats,
    });
    expect(hit.postAdmissionMultiMarker).toEqual({ claude: false, pi: true });
  });

  it('input_max_used_generation_unreadable:读失败 → 只有该 agent 的事实缺失,不当作 0', async () => {
    const i = await ok({
      maxUsedGeneration: async (a) => (a === 'pi' ? boom() : 3),
    });
    expect(i.agents.pi).toBeUndefined();
    expect(i.agents.claude?.maxUsedGeneration).toBe(3);
    // 落到写者:没有事实就不 arm、不 admitted
    for (const entry of [null, piProbing()]) {
      const r = await makeRig({ entry, reads: { maxUsedGeneration: boom } });
      const before = await r.text();
      expect(await r.run()).toEqual([]);
      expect(await r.text()).toBe(before);
    }
  });

  it('input_version_unknown:版本取不到 / 抛错 → null,不 arm', async () => {
    for (const agentVersions of [
      () => ({ current: async () => null }),
      () => ({ current: boom }),
      () => {
        throw new Error('x');
      },
    ]) {
      expect((await ok({ agentVersions })).agents.pi?.agentVersion).toBeNull();
      const r = await makeRig({ reads: { agentVersions } });
      expect(await r.run()).toEqual([]);
      expect(await r.text()).toBeNull();
    }
  });

  it('input_hook_state_unreadable:安装状态读失败 / 非布尔 → 假且版本按 null;不 arm,证据凑齐也不 admitted', async () => {
    for (const canaryInstalled of [boom, async () => 'yes' as never]) {
      expect((await ok({ canaryInstalled })).agents.pi).toMatchObject({
        hookCanaryInstalled: false,
        agentVersion: null,
      });
      for (const entry of [null, piProbing()]) {
        const r = await makeRig({ entry, reads: { canaryInstalled } });
        const before = await r.text();
        expect(await r.run()).toEqual([]);
        expect(await r.text()).toBe(before);
      }
    }
  });

  it('准入文件不可读 → 交出「自动循环不有效」的输入(由写者自己报),其余输入照常', async () => {
    const i = await ok({ admission: async () => ({ kind: 'unreadable' }) });
    expect(i.autoLoopEffective).toBe(false);
    expect((await ok({ admission: boom })).autoLoopEffective).toBe(false);
  });

  it('input_lock_lost_rethrown:失锁在任何一项里都原样上抛,不当作读失败', async () => {
    const keys = [
      'confirmed',
      'paused',
      'admission',
      'ledger',
      'stats',
      'cursor',
      'sessions',
      'maxUsedGeneration',
      'canaryInstalled',
      'hooksLedger',
    ] as const;
    for (const make of [() => new RsiLockError('lock_lost'), () => new PersonalLockLost()]) {
      for (const k of keys) {
        const lost = make();
        const reads = greenReads({
          ...withEntry(piFailed()),
          [k]: async () => {
            throw lost;
          },
        });
        expect(await caught(collectAdmissionInputs(reads)), k).toBe(lost);
      }
    }
    // `RsiLockError` 的其它类别不是失锁
    expect(
      await code({
        stats: async () => {
          throw new RsiLockError('internal');
        },
      }),
    ).toBe('admission_stats_unreadable');
  });
});

describe('静止时长', () => {
  const now = T0;
  const one = (n: number, f = live(n)) => new Map([[ref(n), f]]);
  it('quiet_requires_unchanged_since_scan:逐项相等才取;size / mtime / ino 任一不等、非当前 epoch、非 ok、未来时间 → null', () => {
    const c = cursorOf([[1, live(1)]]);
    const q = (l = live(1), cur = c): number | null => quietMinutesOf(ref(1), cur, one(1, l), now);
    expect(q()).toBe(120);
    expect(q(live(1, { size: 1 }))).toBeNull();
    expect(q(live(1, { ino: 1 }))).toBeNull();
    // 扫描之后又写过:现场 mtime 变新。游标里的旧值仍是「两小时前」
    expect(q(live(1, { mtimeMs: now - 5 * MIN }))).toBeNull();
    expect(q(live(1), cursorOf([[1, live(1)]], { epoch: 3 }))).toBeNull();
    expect(q(live(1), cursorOf([[1, live(1)]], { status: 'pending' as never }))).toBeNull();
    const future = live(1, { mtimeMs: now + 1 });
    expect(q(future, cursorOf([[1, future]]))).toBeNull();
    const edge = live(1, { mtimeMs: now - 60 * MIN + 1 });
    expect(q(edge, cursorOf([[1, edge]]))).toBe(59);
    expect(quietMinutesOf(ref(2), c, one(1), now)).toBeNull();
    expect(quietMinutesOf(ref(1), null, one(1), now)).toBeNull();
    expect(quietMinutesOf(ref(1), c, null, now)).toBeNull();
  });

  it('session_written_after_scan_not_admitted:会话在上次扫描之后又被写过 → 不 admitted', async () => {
    const sessions = async () =>
      new Map([1, 2, 3].map((n) => [ref(n), n === 2 ? live(n, { mtimeMs: T0 - MIN }) : live(n)]));
    const r = await makeRig({ entry: piProbing(), reads: { sessions } });
    const before = await r.text();
    expect(await r.run()).toEqual([]);
    expect(await r.text()).toBe(before);
    // 大小变了、mtime 被改回去同样不算
    const s2 = async () =>
      new Map([1, 2, 3].map((n) => [ref(n), n === 2 ? live(n, { size: 9999 }) : live(n)]));
    const r2 = await makeRig({ entry: piProbing(), reads: { sessions: s2 } });
    await r2.run();
    expect(await r2.entry()).toMatchObject({ state: 'probing' });
  });

  it('没有会话取回过标记时不枚举会话根', async () => {
    const reads = greenReads({ stats: async () => [stat(1), stat(2, [])] });
    await collectAdmissionInputs(reads);
    expect(reads.calls).not.toContain('sessions');
  });
});

describe('claude 与 rearm', () => {
  it('claude_canary_shape_still_not_armed:claude 条目不存在时,安装判据恒假 → 不 arm(即使版本可知)', async () => {
    const r = await makeRig({
      reads: {
        agentVersions: () => ({ current: async () => '2.1.0' }),
        canaryInstalled: async () => false,
      },
    });
    expect(await r.run()).toEqual([]);
    expect(await r.text()).toBeNull();
  });

  it('failed 且账本里有决定之后的 canary 安装 → rearm → probing、generation + 1;暂停 / 相位不足时仍不重开', async () => {
    const reads = { hooksLedger: async () => hooksLedger(hookTxn(1)) };
    expect((await ok({ ...withEntry(piFailed()), ...reads })).rearm).toEqual(['pi']);
    const r = await makeRig({ entry: piFailed(), reads });
    expect(await r.run()).toEqual([]);
    expect(await r.entry()).toMatchObject({ state: 'probing', generation: 2, decided_at: null });

    for (const o of [
      { reads: { ...reads, paused: async () => true } },
      { reads, sources: { phase: 1 } },
      { reads: { ...reads, canaryInstalled: async () => false } },
    ]) {
      const d = await makeRig({ entry: piFailed(), ...o });
      const before = await d.text();
      await d.run();
      expect(await d.text()).toBe(before);
    }
  });

  it('rearm_ledger_unreadable:账本读失败 / 不合规(null)→ 不 rearm;只对 failed 条目读账本', async () => {
    for (const hooks of [boom, async () => null]) {
      const r = await makeRig({ entry: piFailed(), reads: { hooksLedger: hooks } });
      const before = await r.text();
      expect(await r.run()).toEqual([]);
      expect(await r.text()).toBe(before);
    }
    for (const e of [piProbing(), piAdmitted()]) {
      const reads = greenReads({
        ...withEntry(e),
        hooksLedger: async () => hooksLedger(hookTxn(1)),
      });
      await collectAdmissionInputs(reads);
      expect(reads.calls).not.toContain('hooksLedger');
    }
  });

  it('claude 的既有条目照样参与判定(撤销方向)', async () => {
    const i = await ok({
      admission: async () => ({ kind: 'ok', value: adm(admitted()) }),
    });
    expect(i.postAdmissionMultiMarker.claude).toBe(false);
  });
});
