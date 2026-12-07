/**
 * D3d 验收评审(self-verify_r21-d3d-313396e)src 份的落实用例;期望值手写:
 *  - 高 1 `makeExcludeRescan`:只有完整扫描才 done 并记证据;
 *  - 高 2 `makeGrowthClaim` 个人失锁抛 `PersonalLockLost`;`s3Aftermath` 已知失锁零写调度;
 *  - 中 3 `storeReadableBarrier` / `makeAuditReadabilityProbe`:账与审计都读得出;
 *  - 中 4 `s3Aftermath` 的熔断与每轮预算、静音不可靠的记录。
 */
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { readTextSync } from '../../../src/io/read-fs.js';
import { ROOT } from '../closure-util.js';
import { RSI_AUDIT_FILE } from '../../../src/contracts/rsi-store.js';
import { makeExcludeRescan } from '../../../src/rsi/assemble-personal.js';
import { s3Aftermath, storeReadableBarrier } from '../../../src/rsi/assemble-growth.js';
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

  it('S2 已用掉每轮 tripAndMute 预算 → 不再调 trip、不 charge,记 breaker_budget_spent', async () => {
    const t = mkAfter({ breaker: 'gate_internal', used: 1 });
    await s3Aftermath(t.deps);
    expect(t.calls).toEqual([]);
    expect(t.report.denied).toEqual([{ op: 'breaker', code: 'breaker_budget_spent' }]);
    expect(t.report.effectsFailed).toEqual(['breaker_not_tripped:gate_internal:budget_spent']);
  });

  it('trip 返回静音不可靠(不抛)→ 记 effectsFailed,不是只记 breaker 码', async () => {
    const t = mkAfter({ breaker: 'gate_internal', mute: 'unreliable' });
    await s3Aftermath(t.deps);
    expect(t.report.effectsFailed).toEqual(['breaker_mute_unreliable:gate_internal']);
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

describe('G5 barrier 的装配(源码形状)', () => {
  it('assemble-growth 的 barrier 读口列表同时含账读与审计探针(缺一即红)', () => {
    const text = readTextSync(path.join(ROOT, 'src/rsi/assemble-growth.ts'));
    const m = /storeReadableBarrier\(\[([\s\S]*?)\]\)/.exec(text);
    expect(m, 'barrier 调用').not.toBeNull();
    const body = m?.[1] ?? '';
    expect(body).toContain('makeEffectsLedgerReader');
    expect(body).toContain('makeAuditReadabilityProbe');
    expect(body.match(/=>/g)?.length, '恰两个读口').toBe(2);
  });
});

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
