/**
 * CAP-GS(0→1 前置 P3;契约 W0-48 占位号):`growth_storage_guard` / `seal_stamp_all_producers` 两键翻真的验收。
 *
 * 能力表是手写布尔,「翻真」的证据不是表,而是真装配上的调用计数与行为:
 *  A 表与契约集合一致且两键为真,相位提升缺口里不再含它们;
 *  B worker 路(真 `assembleWorkerStage`,ED1 世界,仅 phase / wired 两个测试缝 + 真存储核 + 真 git):
 *    账超过软线 → 守卫读口真被调、返回恰为 `store_full`、候选不创建;把账降到软线下 → 同世界再跑一轮,守卫放行、恰创建一个候选(证明上一轮的拒绝来自余量);
 *    创建条目的时间经 `stampFirst` 链(`unsealedEntryTime` 调用数 = 0);
 *  C 命令路(真 `assembleWriteAdapters` + 真私有仓库 + 真存储核):账同样超过软线时,保护写(终态墓碑)照常落账,守卫读口调用数 = 0(只挡增影响);
 *    `rollbackDeps` 带真 `seal`(`stampFirst` 真取时),`clearDeps` 不带 `seal` / `growth`;`unsealedEntryTime` 调用数 = 0;
 *  D 缩减入口 `rsi auto clear`:白名单例外真被走到(`unsealedEntryTime` 调用 ≥ 1),且 clear 的 deps 里没有增影响端口。
 * 用 `vi.mock` 只包计数 / 记录(委托真实现),不替换行为。这里没有为生产加任何测试缝。
 */
import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import {
  RSI_ASSEMBLY_CAPS,
  RSI_PRODUCTION_WIRED_CAPS,
  RSI_V1A_CAPS,
  missingPhaseCaps,
} from '../../../src/contracts/rsi-phase-caps.js';
import type { PersonalLifecycleRecord } from '../../../src/contracts/rsi-personal.js';
import type { RsiEffectsLedger } from '../../../src/contracts/rsi-store.js';
import { canonicalJson } from '../../../src/io/canonical-json.js';
import { readText, realpath } from '../../../src/io/read-fs.js';
import { createExclusive, mkdirp, writeFile } from '../../../src/io/safe-fs.js';
import { PRODUCTION_CAPABILITY_TABLE, wiredFromTable } from '../../../src/rsi/assemble-worker.js';
import { assembleWriteAdapters } from '../../../src/rsi/assemble-write.js';
import { commitPersonal, openPersonalRepo } from '../../../src/rsi/personal/commit.js';
import { rsiAutoClear, type ClearDeps } from '../../../src/rsi/personal/clear.js';
import {
  terminalEffectKey,
  terminalEffectsOf,
} from '../../../src/rsi/personal/terminal-effects.js';
import { encodeLedger } from '../../../src/rsi/store/backend.js';
import { T1, T2, makeEd1World, runRound, lifecycleFiles, recordOf } from '../d3d/ed1-fixture.js';
import { ID, entry, rec } from '../personal/transition-fixture.js';
import {
  BOOT_OPTS,
  makeWorld,
  repoDeps,
  slowTests,
  withLock,
  type World,
} from '../personal/repo-helpers.js';
import { V1B, recordOf as recordOf7, world7, type World7 } from '../rollback/w7-fixture.js';

// ---------------------------------------------------------------------------
// 调用探针(委托真实现)
// ---------------------------------------------------------------------------
const probe = vi.hoisted(() => ({
  /** 余量读口 `read()` 的真读次数 */
  reads: 0,
  /** 每次 `storageGuardVerdict` 的返回值 */
  verdicts: [] as unknown[],
  /** `unsealedEntryTime` 的调用次数 */
  unsealed: 0,
  reset(): void {
    this.reads = 0;
    this.verdicts.length = 0;
    this.unsealed = 0;
  },
}));

vi.mock('../../../src/rsi/store/headroom.js', async (orig) => {
  const m = await orig<typeof import('../../../src/rsi/store/headroom.js')>();
  return {
    ...m,
    makeStorageHeadroomReader: (...a: Parameters<typeof m.makeStorageHeadroomReader>) => {
      const r = m.makeStorageHeadroomReader(...a);
      return {
        read: async () => {
          probe.reads += 1;
          return r.read();
        },
      };
    },
    storageGuardVerdict: (u: unknown) => {
      const v = m.storageGuardVerdict(u);
      probe.verdicts.push(v);
      return v;
    },
  };
});

vi.mock('../../../src/rsi/personal/entry-stamp.js', async (orig) => {
  const m = await orig<typeof import('../../../src/rsi/personal/entry-stamp.js')>();
  return {
    ...m,
    unsealedEntryTime: (...a: Parameters<typeof m.unsealedEntryTime>) => {
      probe.unsealed += 1;
      return m.unsealedEntryTime(...a);
    },
  };
});

vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS, hookTimeout: SLOW_TEST_TIMEOUT_MS });
slowTests();
beforeEach(() => probe.reset());

const TWO = ['growth_storage_guard', 'seal_stamp_all_producers'] as const;
const AT = '2026-11-01T00:00:00.000Z';
const hex12 = (n: number): string => n.toString(16).padStart(12, '0');
const ledgerWith = (tombstones: number): string => {
  const l: RsiEffectsLedger = {
    schema_version: 1,
    gen: 1,
    blacklist: [],
    tombstones: Array.from({ length: tombstones }, (_, i) => ({
      id: `ra_${hex12(i)}`,
      terminal: 'rejected' as const,
      reason: 'vetoed' as const,
      at: AT,
    })),
    cooldowns: [],
    applied: [],
  };
  return encodeLedger(l);
};

// ---------------------------------------------------------------------------
// A 表与契约集合
// ---------------------------------------------------------------------------
describe('CAP-GS A:两键在表与契约集合里为真,缺口里不再含它们', () => {
  it('capgs_two_caps_true_in_table_and_contract_set:表、契约生产集合、wiredFromTable 三者逐项一致且含两键', () => {
    for (const k of TWO) {
      expect(RSI_ASSEMBLY_CAPS, k).toContain(k);
      expect(PRODUCTION_CAPABILITY_TABLE[k], k).toBe(true);
      expect(RSI_PRODUCTION_WIRED_CAPS.has(k), k).toBe(true);
      expect(wiredFromTable().has(k), k).toBe(true);
    }
    expect([...wiredFromTable()].sort()).toEqual([...RSI_PRODUCTION_WIRED_CAPS].sort());
  });

  it('capgs_phase_gap_excludes_two:相位提升缺口不含两键;缺口 = 未接线键的全集(D3-nf、W0-50 占位后为空)', () => {
    const missing = missingPhaseCaps(1);
    for (const k of TWO) expect(missing, k).not.toContain(k);
    expect(missing).toEqual([]);
    // W10b M0(W0-53 占位):全集多了九项 V1b 能力,相位 1 的要求是 RSI_V1A_CAPS;「缺口 = 全集里未接线的键」改在相位 2 上核对,且恰为尚未置真的键(W10b M3 起 `admission_wired` 为真、M4 起再加三项;M4 另补登三键,余五项)
    expect(missing).toEqual(RSI_V1A_CAPS.filter((c) => !RSI_PRODUCTION_WIRED_CAPS.has(c)));
    expect(missingPhaseCaps(2)).toEqual(
      RSI_ASSEMBLY_CAPS.filter((c) => !RSI_PRODUCTION_WIRED_CAPS.has(c)),
    );
    expect(missingPhaseCaps(2)).toEqual([
      'agent_version_source',
      'pi_canary_variant',
      'canary_grant_durable',
      'shadow_counts_source',
      'deployed_residents',
    ]);
  });
});

// ---------------------------------------------------------------------------
// B worker 路
// ---------------------------------------------------------------------------
describe('CAP-GS B:worker 路(真 assembleWorkerStage + 真存储核 + 真 git)', () => {
  it('capgs_worker_creation_blocked_over_soft_line_and_released_after:账超软线 → 守卫真被调、返回 store_full、不创建;降到软线下 → 同世界再跑一轮恰创建一个,条目时间经 stampFirst 链', async () => {
    const e = await makeEd1World('capgs-w-');
    const ledgerFile = path.join(e.w.s.rsi, 'effects.json');
    const T3 = T2 + 7 * 60 * 60 * 1000;
    expect((await runRound(e, T1)).outcome).toBe('ok');
    expect(lifecycleFiles(e) ?? [], '前置:第 1 轮只建仓,没有候选').toEqual([]);
    // 墓碑 4500 = 软线(5000 × 0.9)
    await writeFile(e.w.s.f.fx, ledgerFile, ledgerWith(4500), { mode: 0o600 });
    probe.reset();
    expect((await runRound(e, T2)).outcome).toBe('ok');
    expect(probe.reads, '守卫读口真被调').toBeGreaterThanOrEqual(1);
    expect(probe.verdicts.at(-1)).toEqual({ ok: false, code: 'store_full', dims: ['tombstones'] });
    expect(lifecycleFiles(e) ?? [], '超软线下创建被拒').toEqual([]);
    // 同世界只改一个变量:账降到软线下一格
    await writeFile(e.w.s.f.fx, ledgerFile, ledgerWith(4499), { mode: 0o600 });
    probe.reset();
    expect((await runRound(e, T3)).outcome).toBe('ok');
    expect(probe.verdicts.at(-1)).toEqual({ ok: true });
    const files = lifecycleFiles(e) ?? [];
    expect(files, '软线下应创建恰一个候选(证明上一轮拒绝来自余量)').toHaveLength(1);
    const first = files[0] as string;
    const transitions = recordOf(e, first).transitions as { at: string }[];
    expect(transitions[0]?.at.slice(0, 10)).toBe(new Date(T3).toISOString().slice(0, 10));
    expect(probe.unsealed, 'worker 路创建不走无封存取时').toBe(0);
  });
});

// ---------------------------------------------------------------------------
// C 命令路
// ---------------------------------------------------------------------------
const CLOCK = new Date('2026-11-10T12:00:00.000Z');

async function seedRecord(w: World, r: PersonalLifecycleRecord): Promise<void> {
  await withLock(w, async (locks) => {
    const open = await openPersonalRepo(repoDeps(w), locks, BOOT_OPTS);
    if (open.kind !== 'ready') throw new Error(`bootstrap:${JSON.stringify(open)}`);
    const res = await commitPersonal(repoDeps(w), locks, {
      kind: 'transition',
      txnId: '1'.padEnd(16, '0'),
      candidateIds: [r.id],
      upserts: [{ path: `lifecycle/${r.id}.json`, content: canonicalJson(r) }],
    });
    if (res.status !== 'committed') throw new Error(`seed:${JSON.stringify(res)}`);
  });
}

const rsiDirOf = async (w: World): Promise<string> => {
  try {
    return path.join(await realpath(w.io.stateDir), 'rsi');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return path.join(w.io.stateDir, 'rsi');
    throw e;
  }
};

async function adaptersOf(w: World) {
  return assembleWriteAdapters({
    io: w.io,
    home: w.home,
    repoPath: w.rsiRepo,
    env: { KIT_TMP: w.dir },
    now: () => CLOCK,
    phase: 2,
  });
}

describe('CAP-GS C:命令路(真装配 + 真私有仓库 + 真存储核)', () => {
  it('capgs_cmd_protective_write_lands_over_soft_line_without_guard:账超软线时终态墓碑照常落账,守卫读口调用数 = 0;rollbackDeps 带真 seal(stampFirst 真取时),clearDeps 不带 seal / growth', async () => {
    const w = await makeWorld('capgs-cmd-');
    const r = rec('rejected', {
      transitions: [entry(1), { ...entry(2, 'rejected', '2026-11-10T08:00:00Z'), from: 'shadow' }],
    });
    await seedRecord(w, r);
    const dir = await rsiDirOf(w);
    await mkdirp(w.io, w.io.stateDir, 0o700);
    await mkdirp(w.io, dir, 0o700);
    await createExclusive(w.io, path.join(dir, 'effects.json'), ledgerWith(4600), 0o600);
    const a = await adaptersOf(w);
    const effects = terminalEffectsOf(r);
    expect(effects.some((e) => e.type === 'write_tombstone')).toBe(true);
    let stamped = '';
    await a.locks.withLocks('rsi_personal_sync', async (held) => {
      const d = a.ports.rollbackDeps?.(held);
      expect(d, 'rollbackDeps 已装配').toBeDefined();
      expect(await d?.keyedEffects.applyOnce(terminalEffectKey(r), effects)).toBe('applied');
      // 真 seal:区域真开、真取时(水位线缺失 = 不封存),取到的就是注入时钟
      expect(d?.seal, 'rollbackDeps 带 seal').toBeDefined();
      const region = await d?.seal?.open();
      stamped = region?.stampFirst(() => CLOCK) ?? '';
      region?.close();
      // 缩减入口的 deps:没有 seal,没有增影响端口
      const c = a.ports.clearDeps?.(held);
      expect(c, 'clearDeps 已装配').toBeDefined();
      expect(c !== undefined && 'seal' in c).toBe(false);
      expect(c !== undefined && 'growth' in c).toBe(false);
      expect(d !== undefined && 'seal' in d).toBe(true);
    });
    expect(stamped).toBe(CLOCK.toISOString());
    const ledger = JSON.parse(await readText(path.join(dir, 'effects.json'))) as {
      tombstones: { id: string }[];
    };
    expect(ledger.tombstones).toHaveLength(4601);
    expect(ledger.tombstones.map((t) => t.id)).toContain(ID);
    expect(probe.reads, '保护写路径不读余量').toBe(0);
    expect(probe.verdicts, '保护写路径不求余量判定').toEqual([]);
    expect(probe.unsealed, '命令路装配带 seal,不走无封存取时').toBe(0);
  });
});

// ---------------------------------------------------------------------------
// D 缩减入口(Q-b 白名单例外真被走到)
// ---------------------------------------------------------------------------
const clearDepsOf = (w: World7): ClearDeps => ({
  store: w.d.store,
  revocations: w.d.revocations,
  locks: w.d.locks,
  txns: w.d.txns,
  revoker: w.d.revoker,
  repo: w.d.repo,
  payload: w.d.payload,
  now: w.d.now,
  phase: V1B,
  syncLock: { withLock: (fn) => fn() },
  recordedSha: async () => 'a'.repeat(64),
});

describe('CAP-GS D:rsi auto clear 的无封存取时(唯一白名单例外)', () => {
  it('capgs_clear_unsealed_exception_is_exercised:缩减入口真走 unsealedEntryTime(≥ 1),完成清除;它的 deps 里没有 seal / growth(静态闸另钉)', async () => {
    const w = world7();
    const d = clearDepsOf(w);
    expect('seal' in d).toBe(false);
    expect('growth' in d).toBe(false);
    probe.reset();
    const report = await rsiAutoClear(d, { write: true });
    expect(report.outcomes.map((o) => o.status)).toEqual(['complete']);
    expect(probe.unsealed, '例外被真走到').toBeGreaterThanOrEqual(1);
    expect(probe.reads, '缩减入口不读余量').toBe(0);
    expect(recordOf7(w).lifecycle, '清除后不再停在 canary').not.toBe('canary');
  });
});
