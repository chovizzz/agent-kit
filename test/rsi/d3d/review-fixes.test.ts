/**
 * D3d 验收评审(self-verify_r21-d3d-313396e)src 份的落实用例;期望值手写:
 *  - 高 1 `makeExcludeRescan`:只有完整扫描才 done 并记证据;
 *  - 高 2 `makeGrowthClaim` 个人失锁抛 `PersonalLockLost`;`s3Aftermath` 已知失锁零写调度;
 *  - 中 3 `storeReadableBarrier` / `makeAuditReadabilityProbe`:账与审计都读得出;
 *  - 中 4 `s3Aftermath` 的熔断与每轮预算、静音不可靠的记录。
 */
import { describe, expect, it, vi } from 'vitest';
import { RSI_AUDIT_FILE } from '../../../src/contracts/rsi-store.js';
import { makeExcludeRescan } from '../../../src/rsi/assemble-personal.js';
import {
  productionStoreBarrier,
  s3Aftermath,
  storeReadableBarrier,
} from '../../../src/rsi/assemble-growth.js';
import { RsiLockError } from '../../../src/rsi/lock-error.js';
import { D3D_GROWTH_STAGE, makeGrowthClaim } from '../../../src/rsi/personal/growth/claim.js';
import { PersonalLockLost } from '../../../src/rsi/personal/stage/errors.js';
import { StoreError } from '../../../src/rsi/store/errors.js';
import { makeAuditReadabilityProbe } from '../../../src/rsi/store/effects-ledger-reader.js';
import { openBoth, readers } from '../stage/c1-fixture.js';
import { makeWorld, seed, type FsKind } from '../store/store-fixture.js';

describe('makeExcludeRescan(G6 重扫证据)', () => {
  it('完整扫描 → done 且记证据一次', async () => {
    const recordDone = vi.fn();
    const r = makeExcludeRescan({ scan: async () => ({ scanComplete: true }), recordDone });
    expect(await r.rescan()).toEqual({ kind: 'done' });
    expect(recordDone).toHaveBeenCalledTimes(1);
  });

  it('未完整扫描(项目索引不可用)→ incomplete,不记证据', async () => {
    const recordDone = vi.fn();
    const r = makeExcludeRescan({ scan: async () => ({ scanComplete: false }), recordDone });
    expect(await r.rescan()).toEqual({ kind: 'incomplete', why: 'project_index_unavailable' });
    expect(recordDone).not.toHaveBeenCalled();
  });

  it('扫描抛错 → 原样抛出,不记证据', async () => {
    const recordDone = vi.fn();
    const r = makeExcludeRescan({
      scan: async () => {
        throw new Error('boom');
      },
      recordDone,
    });
    await expect(r.rescan()).rejects.toThrow('boom');
    expect(recordDone).not.toHaveBeenCalled();
  });

  it('scanComplete 不是严格 true(畸形返回)→ 不当作完整', async () => {
    const recordDone = vi.fn();
    const r = makeExcludeRescan({
      scan: async () => ({ scanComplete: 'yes' as unknown as boolean }),
      recordDone,
    });
    expect((await r.rescan()).kind).toBe('incomplete');
    expect(recordDone).not.toHaveBeenCalled();
  });
});

describe('makeGrowthClaim 个人失锁', () => {
  it('locks 读口抛 PersonalLockLost → claim 抛 PersonalLockLost(不是 {ok:false}),交回阶段运行器', async () => {
    const w = await openBoth();
    const claim = makeGrowthClaim({
      round: w.round,
      readers: readers({
        locks: async () => {
          throw new PersonalLockLost();
        },
      }),
      stage: D3D_GROWTH_STAGE,
    });
    await expect(claim.claim('candidate_create', null)).rejects.toBeInstanceOf(PersonalLockLost);
  });

  it('成对对照(同构世界、同一 claim 工厂,只改读口):放行 → ok;失个人锁 → 抛;别的读口拒绝(config 未开)→ 返回 {ok:false},不抛', async () => {
    const mk = async (over: Parameters<typeof readers>[0]) => {
      const w = await openBoth();
      return makeGrowthClaim({ round: w.round, readers: readers(over), stage: D3D_GROWTH_STAGE });
    };
    // 对照:全部放行
    const pass = await (await mk({})).claim('candidate_create', null);
    expect(pass.ok).toBe(true);
    // 实验:仅 locks 失个人锁
    await expect(
      (
        await mk({
          locks: async () => {
            throw new PersonalLockLost();
          },
        })
      ).claim('candidate_create', null),
    ).rejects.toBeInstanceOf(PersonalLockLost);
    // 普通拒绝不被误当失锁(失锁短路只对 lock_lost)
    const denied = await (
      await mk({
        config: async () => ({ trusted: true, autoEnabled: false, confirmed: true }),
      })
    ).claim('candidate_create', null);
    expect(denied.ok).toBe(false);
  });
});

const mkAfter = (
  over: {
    halted?: 'lock_lost' | null;
    breaker?: 'gate_internal' | null;
    transitions?: number;
    used?: number;
    mute?: string;
    land?: () => Promise<boolean>;
  } = {},
) => {
  const report = { denied: [] as { op: string; code: string }[], effectsFailed: [] as string[] };
  const calls: string[] = [];
  const deps = {
    out: {
      halted: over.halted ?? null,
      breaker: over.breaker ?? null,
      transitions: Array.from({ length: over.transitions ?? 0 }, () => ({})) as never,
    },
    report,
    budget: {
      used: () => over.used ?? 0,
      limit: () => 1,
      charge: () => {
        calls.push('charge');
      },
    },
    trip: async () => {
      calls.push('trip');
      return { mute: over.mute ?? 'muted' };
    },
    land:
      over.land ??
      (async () => {
        calls.push('land');
        return false;
      }),
  };
  return { deps, report, calls };
};

describe('s3Aftermath(S3 之后的写调度)', () => {
  it('已知失锁:前一候选已转移、有熔断码,也不调 trip / land(零写调度)', async () => {
    const t = mkAfter({ halted: 'lock_lost', breaker: 'gate_internal', transitions: 1 });
    await s3Aftermath(t.deps);
    expect(t.calls).toEqual([]);
    expect(t.report).toEqual({ denied: [], effectsFailed: [] });
  });

  it('对照:同输入但未失锁 → 先 charge 再 trip 再 land(失锁是唯一差异)', async () => {
    const t = mkAfter({ breaker: 'gate_internal', transitions: 1 });
    await s3Aftermath(t.deps);
    expect(t.calls).toEqual(['charge', 'trip', 'land']);
    expect(t.report.denied).toEqual([{ op: 'breaker', code: 'gate_internal' }]);
  });

  it('成对对照(同一熔断码、无转移,只改本轮已用预算):used=0 → charge + trip;used=1(S2 已用掉)→ 不 charge、不 trip,记 breaker_budget_spent', async () => {
    const fresh = mkAfter({ breaker: 'gate_internal', used: 0 });
    await s3Aftermath(fresh.deps);
    expect(fresh.calls).toEqual(['charge', 'trip']);
    expect(fresh.report.denied).toEqual([{ op: 'breaker', code: 'gate_internal' }]);
    expect(fresh.report.effectsFailed).toEqual([]);
    const spent = mkAfter({ breaker: 'gate_internal', used: 1 });
    await s3Aftermath(spent.deps);
    expect(spent.calls).toEqual([]);
    expect(spent.report.denied).toEqual([{ op: 'breaker', code: 'breaker_budget_spent' }]);
    expect(spent.report.effectsFailed).toEqual(['breaker_not_tripped:gate_internal:budget_spent']);
  });

  it('成对对照(同一熔断码,只改 trip 返回):muted → effectsFailed 空;unreliable(不抛)→ 记 breaker_mute_unreliable,不是只记 breaker 码', async () => {
    const ok = mkAfter({ breaker: 'gate_internal', mute: 'muted' });
    await s3Aftermath(ok.deps);
    expect(ok.report.effectsFailed).toEqual([]);
    const bad = mkAfter({ breaker: 'gate_internal', mute: 'unreliable' });
    await s3Aftermath(bad.deps);
    expect(bad.report.effectsFailed).toEqual(['breaker_mute_unreliable:gate_internal']);
    expect(bad.report.denied).toEqual(ok.report.denied);
  });

  it('无熔断码 → 不 charge 不 trip;无转移 → 不 land', async () => {
    const t = mkAfter();
    await s3Aftermath(t.deps);
    expect(t.calls).toEqual([]);
  });

  it('land 不完整 / 抛普通错 → 记 effectsFailed;抛失锁 → 上抛', async () => {
    const a = mkAfter({ transitions: 1, land: async () => true });
    await s3Aftermath(a.deps);
    expect(a.report.effectsFailed).toEqual(['terminal_effects_incomplete']);
    const b = mkAfter({
      transitions: 1,
      land: async () => {
        throw new Error('io');
      },
    });
    await s3Aftermath(b.deps);
    expect(b.report.effectsFailed).toEqual(['terminal_effects_threw']);
    const c = mkAfter({
      transitions: 1,
      land: async () => {
        throw new RsiLockError('lock_lost');
      },
    });
    await expect(s3Aftermath(c.deps)).rejects.toBeInstanceOf(RsiLockError);
  });
});

describe('storeReadableBarrier(G5 的 store 可读性)', () => {
  it('全部读得出 → ok;任一读抛错 → store_unreadable(账好、仅审计坏也是)', async () => {
    expect(await storeReadableBarrier([async () => 1, async () => 2])).toEqual({ ok: true });
    expect(
      await storeReadableBarrier([
        async () => 1,
        async () => {
          throw new StoreError('audit_bad_line', 'x');
        },
      ]),
    ).toEqual({ ok: false, code: 'store_unreadable' });
  });

  it('失锁类错误原样上抛(不是读失败)', async () => {
    await expect(
      storeReadableBarrier([
        async () => {
          throw new RsiLockError('lock_lost');
        },
      ]),
    ).rejects.toBeInstanceOf(RsiLockError);
  });
});

describe.each<FsKind>(['mem', 'real'])(
  'G5 barrier 的装配(真执行装配组合 productionStoreBarrier;%s)',
  (kind) => {
    // R7-4:不是「源码里出现了探针工厂名」,而是装配组合真的执行探针:账读保持合法不变,只改审计内容一个变量
    const run = (w: Awaited<ReturnType<typeof makeWorld>>) =>
      productionStoreBarrier({ fs: w.fs, clock: () => new Date(w.clock.iso) });

    it('审计缺失 / 空 → ok;审计坏行(账不变)→ store_unreadable;撤回坏内容后同世界再放行', async () => {
      const w = await makeWorld(kind);
      expect(await run(w), '对照:审计缺失').toEqual({ ok: true });
      await seed(w, RSI_AUDIT_FILE, 'not json\n');
      expect(await run(w), '审计坏行').toEqual({ ok: false, code: 'store_unreadable' });
      await seed(w, RSI_AUDIT_FILE, '');
      expect(await run(w), '撤回坏内容').toEqual({ ok: true });
    });
  },
);

describe.each<FsKind>(['mem', 'real'])('makeAuditReadabilityProbe(%s)', (kind) => {
  const probeOf = (w: Awaited<ReturnType<typeof makeWorld>>) =>
    makeAuditReadabilityProbe({ fs: w.fs });

  it('审计缺失 = 可读(0 行)', async () => {
    const w = await makeWorld(kind);
    expect(await probeOf(w).probe()).toBe(0);
  });

  it('坏行 → 抛 StoreError(不当空);对照:同世界撤回坏内容后可读', async () => {
    const w = await makeWorld(kind);
    await seed(w, RSI_AUDIT_FILE, 'not json\n');
    const e = await probeOf(w)
      .probe()
      .then(
        () => undefined,
        (x: unknown) => x,
      );
    expect(e).toBeInstanceOf(StoreError);
    expect((e as StoreError).code).toBe('audit_bad_line');
    await seed(w, RSI_AUDIT_FILE, '');
    expect(await probeOf(w).probe()).toBe(0);
  });
});
