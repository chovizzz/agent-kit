/**
 * CAP-AS(0→1 前置 P2;契约 W0-47 占位号):`audit_sweep` / `recovery_scan` 两键翻真的验收。
 *
 * 能力表是手写布尔,所以「翻真」的证据不是表,而是:
 *  A 表与契约集合一致且两键为真,相位提升缺口里不再含它们(D3-nf 起缺口为空);
 *  B 装配形状(静态,带负例):worker 的 `auditSweep` 适配器 = `audit_append` 写适配器 + 纯读读口 `k.pure.readAll()` 一次 + `sweepDerivedAudits`;`BothPorts` 注入它;
 *  C worker 路(真 `assembleWorkerStage`(ED1 世界,仅 phase / wired 两个测试缝)+ 真存储核 + 真私有仓库,调用计数用 `vi.mock` 包住 `sweepDerivedAudits` / `appender`,委托真实现):
 *    每轮恰调扫描 1 次;种「提交后审计没落」的权威记录(含回滚补做同键行、创建待办、保护标记记录)→ 每个转移键恰一行且内容 = 权威派生行;
 *    与回滚补做 / 创建待办结算去重(同轮 `present` 计到已落的行);第二轮零新增;
 *    读口是纯读(调用日志里扫描前紧邻的是 `pure` 读,扫描期间没有 `auth` 读);
 *    近似指纹未冻结的生产形态(含黑名单的终态批 `deferred`):账不动、保护标记行不出现、转移条目行照补、S1 报 incomplete(→ G5 屏障);
 *    扫描某组失败(注入)→ S1 报 incomplete、其余组照补;
 *    压缩前的扫描(W0-47 与 CAP-B 的 derived_missing 见证配套):无注入时旧行被补后再压缩,`deleted` 含它、`derived_missing = 0`;
 *  D 命令路:不暴露扫描端口;命令路先落的行,与同一存储核的扫描同键空间(扫描不重复追加)。
 * `recovery_scan`(Q-a)= S1 终态效果恢复(`recoverTerminalEffects`)+ 审计派生扫描,两者在真 worker 轮里都被真调用(C 的调用计数与账 / 审计落盘证明)。
 * 这里没有为生产加任何测试缝。
 */
import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import {
  RSI_ASSEMBLY_CAPS,
  RSI_PRODUCTION_WIRED_CAPS,
  missingPhaseCaps,
} from '../../../src/contracts/rsi-phase-caps.js';
import type { PersonalLifecycleRecord, RsiAuditLine } from '../../../src/contracts/rsi-personal.js';
import { RSI_AUDIT_COMPACTION_FILE, RSI_AUDIT_FILE } from '../../../src/contracts/rsi-store.js';
import { canonicalJson, canonicalJsonLine } from '../../../src/io/canonical-json.js';
import { exists, readText, readTextSync } from '../../../src/io/read-fs.js';
import { writeFile } from '../../../src/io/safe-fs.js';
import { PRODUCTION_CAPABILITY_TABLE, wiredFromTable } from '../../../src/rsi/assemble-worker.js';
import { assembleWriteAdapters } from '../../../src/rsi/assemble-write.js';
import { commitPersonal, openPersonalRepo } from '../../../src/rsi/personal/commit.js';
import { ownerRepoFingerprints, personalHome } from '../../../src/rsi/personal/home-state.js';
import { acquirePersonalLock } from '../../../src/rsi/personal/personal-lock.js';
import { sweepDerivedAudits } from '../../../src/rsi/store/audit-sweep.js';
import { createReconcileSource } from '../../../src/rsi/store/reconcile-source.js';
import { StoreError } from '../../../src/rsi/store/errors.js';
import { ROOT } from '../closure-util.js';
import {
  T1,
  T2,
  lifecycleFiles,
  makeEd1World,
  runRound,
  withRealHome,
  type Ed1World,
} from '../d3d/ed1-fixture.js';
import { rec } from '../personal/transition-fixture.js';
import {
  BOOT_OPTS,
  makeWorld,
  repoDeps,
  slowTests,
  withLock,
  type World,
} from '../personal/repo-helpers.js';

const probe = vi.hoisted(() => ({
  sweepCalls: 0,
  reports: [] as { landed: number; present: number; failed: { id: string; code: string }[] }[],
  /** 读口 / 扫描的时间线:`pure` / `auth` = 权威记录读口的真读;`sweep:start` / `sweep:end` = 扫描区间 */
  log: [] as string[],
  /** 注入:这些 idem_key 的追加抛 store_io(模拟某组追加失败) */
  failKeys: new Set<string>(),
  reset(): void {
    this.sweepCalls = 0;
    this.reports.length = 0;
    this.log.length = 0;
    this.failKeys.clear();
  },
}));

vi.mock('../../../src/rsi/store/audit-sweep.js', async (orig) => {
  const m = await orig<typeof import('../../../src/rsi/store/audit-sweep.js')>();
  return {
    ...m,
    sweepDerivedAudits: async (...a: Parameters<typeof m.sweepDerivedAudits>) => {
      probe.sweepCalls += 1;
      probe.log.push('sweep:start');
      try {
        const r = await m.sweepDerivedAudits(...a);
        probe.reports.push({ landed: r.landed, present: r.present, failed: [...r.failed] });
        return r;
      } finally {
        probe.log.push('sweep:end');
      }
    },
  };
});

vi.mock('../../../src/rsi/store/store.js', async (orig) => {
  const m = await orig<typeof import('../../../src/rsi/store/store.js')>();
  return {
    ...m,
    assembleRsiStore: (deps: Parameters<typeof m.assembleRsiStore>[0]) => {
      const s = m.assembleRsiStore(deps);
      const real = s.appender;
      // held / registry / recovery 保持同一对象(压缩装配校验要求三件套取自同一次装配);只包 appender 的 `appendKeyed`
      return {
        ...s,
        appender: {
          ...real,
          appendKeyed: async (items: readonly RsiAuditLine[], origin: never) => {
            if (items.some((i) => probe.failKeys.has(i.idem_key as string))) {
              throw new StoreError('store_io', 'injected');
            }
            return real.appendKeyed(items, origin);
          },
        },
      };
    },
  };
});

vi.mock('../../../src/rsi/personal/candidate-repo.js', async (orig) => {
  const m = await orig<typeof import('../../../src/rsi/personal/candidate-repo.js')>();
  return {
    ...m,
    personalRepoStore: (...a: Parameters<typeof m.personalRepoStore>) => {
      const r = m.personalRepoStore(...a);
      return {
        ...r,
        readAll: async () => {
          probe.log.push('auth');
          return r.readAll();
        },
      };
    },
    personalRepoPureReader: (...a: Parameters<typeof m.personalRepoPureReader>) => {
      const r = m.personalRepoPureReader(...a);
      return {
        ...r,
        readAll: async () => {
          probe.log.push('pure');
          return r.readAll();
        },
      };
    },
  };
});

vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS, hookTimeout: SLOW_TEST_TIMEOUT_MS });
slowTests();
beforeEach(() => probe.reset());

const TWO = ['audit_sweep', 'recovery_scan'] as const;

// ---------------------------------------------------------------------------
// A 表与契约集合
// ---------------------------------------------------------------------------
describe('CAP-AS A:两键在表与契约集合里为真,缺口里不再含它们', () => {
  it('capas_two_caps_true_in_table_and_contract_set:表、契约生产集合、wiredFromTable 三者逐项一致且含两键', () => {
    for (const k of TWO) {
      expect(RSI_ASSEMBLY_CAPS, k).toContain(k);
      expect(PRODUCTION_CAPABILITY_TABLE[k], k).toBe(true);
      expect(RSI_PRODUCTION_WIRED_CAPS.has(k), k).toBe(true);
      expect(wiredFromTable().has(k), k).toBe(true);
    }
    expect([...wiredFromTable()].sort()).toEqual([...RSI_PRODUCTION_WIRED_CAPS].sort());
  });

  it('capas_phase_gap_excludes_two_and_is_empty_after_nf:相位提升缺口不含两键;D3-nf(W0-50 占位)后缺口为空,剥离任一未接线例子键后缺口恰为它', () => {
    const missing = missingPhaseCaps(1);
    for (const k of TWO) expect(missing, k).not.toContain(k);
    // D3-nf(W0-50 占位):`near_fp_producer` 是最后一个未接线键,翻真后缺口为空(不改成空循环:精确相等 + 剥离后的正向对照)
    expect(missing).toEqual([]);
    expect(PRODUCTION_CAPABILITY_TABLE.near_fp_producer).toBe(true);
    const stripped = new Set<string>(RSI_PRODUCTION_WIRED_CAPS);
    stripped.delete('near_fp_producer');
    expect(missingPhaseCaps(1, stripped)).toEqual(['near_fp_producer']);
  });
});

// ---------------------------------------------------------------------------
// B 装配形状(静态;带负例)
// ---------------------------------------------------------------------------
/** 取 worker 装配里 `auditSweep` 适配器的源码块(到下一个注释块为止) */
function sweepBlock(src: string): string | null {
  const i = src.indexOf("const auditSweep = round.writeAdapter('audit_append'");
  if (i < 0) return null;
  const j = src.indexOf('/** canary 级凭据对账', i);
  return j < 0 ? null : src.slice(i, j);
}
/** 形状判据:纯读读口 + 一次读 + 经 `sweepDerivedAudits`;不得出现非纯读读口 / 区域登记 / 提交 */
function sweepShapeOk(src: string): boolean {
  const b = sweepBlock(src);
  if (b === null) return false;
  return (
    b.includes('k.pure.readAll()') &&
    b.includes('sweepDerivedAudits(') &&
    !/k\.auth|personalRepoStore|seal\.open|\.commit\(/.test(b) &&
    (b.match(/readAll\(\)/g) ?? []).length === 1
  );
}

describe('CAP-AS B:worker 装配形状(静态;语义证据在 C / D 运行时用例)', () => {
  const SRC = readTextSync(path.join(ROOT, 'src/rsi/assemble-personal.ts'));

  it('capas_sweep_shape_checker_negative:非纯读 / 缺扫描 / 区域登记 / 缺适配器的块被判红(检查器本身不是恒真)', () => {
    const good = SRC;
    expect(sweepShapeOk(good)).toBe(true);
    expect(sweepShapeOk(good.replace('k.pure.readAll()', 'k.auth.readAll()'))).toBe(false);
    expect(sweepShapeOk(good.replace('sweepDerivedAudits({', 'noop({'))).toBe(false);
    expect(
      sweepShapeOk(
        good.replace(
          "const auditSweep = round.writeAdapter('audit_append'",
          "const auditSweep = (('audit_append'",
        ),
      ),
    ).toBe(false);
    expect(
      sweepShapeOk(
        good.replace(
          'const read = await k.pure.readAll();',
          'const read = await k.pure.readAll(); await k.store.seal.open(k.personalCap);',
        ),
      ),
    ).toBe(false);
  });

  it('capas_worker_sweep_adapter_shape_and_ports_injection:auditSweep 适配器形状成立,且作为 `ports.auditSweep` 注入 S1(缺 = 红)', () => {
    expect(sweepShapeOk(SRC)).toBe(true);
    expect(SRC).toMatch(/ports: \{\s*recovery,\s*auditSweep: \{ sweepAudits: noted\(/);
  });
});

// ---------------------------------------------------------------------------
// C worker 路(ED1 世界)
// ---------------------------------------------------------------------------
const day = (d: number): string => `2026-10-${String(d).padStart(2, '0')}T08:00:00.000Z`;
type Entry = PersonalLifecycleRecord['transitions'][number];
const E = (i: number, from: string, to: string, at: string, reason = 'gates_passed'): Entry => ({
  dim: 'lifecycle',
  from,
  to,
  at,
  reason,
  idem_key: i.toString(16).padStart(16, '0'),
});
const CREATE = (i: number, at: string): Entry => E(i, 'none', 'proposed', at, 'ingested');
const ID_R1 = 'ra_a00000000001';
const ID_R2 = 'ra_a00000000002';
const ID_R3 = 'ra_a00000000003';
const ID_V = 'ra_a00000000004';

/** R1:门拒绝的终态(非回滚路径:其前期转移行没有别的补做来源)。 */
const recR1 = (): PersonalLifecycleRecord =>
  rec('rejected', {
    id: ID_R1,
    terminal_reason: 'rejected_gate',
    transitions: [
      CREATE(11, day(1)),
      E(12, 'proposed', 'shadow', day(2)),
      E(13, 'shadow', 'rejected', day(3), 'g1_phrase'),
    ],
  });
/** R2:到期终态(回滚补做 `auditItemsOf` 只覆盖终态那一条,更早两条只有扫描能补) */
const recR2 = (): PersonalLifecycleRecord =>
  rec('expired', {
    id: ID_R2,
    terminal_reason: 'auto_expired',
    transitions: [
      CREATE(21, day(1)),
      E(22, 'proposed', 'shadow', day(2)),
      E(23, 'shadow', 'expired', day(3), 'limit_reached'),
    ],
  });
/** R3:创建条目已被窗口挤出,只剩 `creation_audit_pending`(创建行的唯一来源) */
const recR3 = (): PersonalLifecycleRecord =>
  rec('rejected', {
    id: ID_R3,
    terminal_reason: 'rejected_gate',
    transitions_dropped: 1,
    transitions: [E(31, 'shadow', 'rejected', day(3), 'g1_phrase')],
    creation_audit_pending: { at: day(1), idem_key: (30).toString(16).padStart(16, '0') },
  });
/** V:被否决、起因条目因截断丢失(`unknown_rollback_origin`)→ 终态批含黑名单(生产里近似指纹未冻结 → 整批 deferred)+ 保护标记行 */
const recV = (): PersonalLifecycleRecord =>
  rec('rolled_back', {
    id: ID_V,
    terminal_reason: 'vetoed',
    rollback: { phase: 'rollback_requested', reason: 'vetoed', target_terminal: 'rolled_back' },
    transitions_dropped: 3,
    transitions: [E(41, 'rolling_back', 'rolled_back', day(3), 'vetoed')],
  });

/** 一次提交种入多条权威记录(同一 txn;持私有锁) */
async function seedWorkerRecords(e: Ed1World, rs: PersonalLifecycleRecord[]): Promise<void> {
  await withRealHome(e.home, async () => {
    const h = personalHome(e.w.s.io, e.home);
    const fps = await ownerRepoFingerprints(e.w.s.f.repo);
    const deps = {
      h,
      ownerRepoFp: fps.current,
      ownerRepoFpLegacy: fps.legacy,
      now: () => new Date(T1),
    };
    const lock = await acquirePersonalLock(h);
    try {
      const locks = { personal: lock };
      const open = await openPersonalRepo(deps, locks, { mode: 'read' });
      if (open.kind !== 'ready') throw new Error(`open:${JSON.stringify(open)}`);
      const res = await commitPersonal(deps, locks, {
        kind: 'transition',
        txnId: '3'.padEnd(16, '0'),
        candidateIds: rs.map((r) => r.id),
        upserts: rs.map((r) => ({ path: `lifecycle/${r.id}.json`, content: canonicalJson(r) })),
      });
      if (res.status !== 'committed') throw new Error(`seed:${JSON.stringify(res)}`);
    } finally {
      await lock.release();
    }
  });
}

/** 权威源对这些记录派生的转移条目行(扫描的期望;保护标记行另列) */
async function derivedOf(rs: PersonalLifecycleRecord[]): Promise<{
  entries: RsiAuditLine[];
  marks: RsiAuditLine[];
}> {
  const all = await createReconcileSource({
    records: { readAll: async () => ({ kind: 'ok' as const, value: rs }) },
  }).derivedThrough('9999-12-31');
  return {
    entries: all.filter((d) => d.locator.kind === 'entry').map((d) => d.row),
    marks: all.filter((d) => d.locator.kind === 'protection').map((d) => d.row),
  };
}

async function auditRows(e: Ed1World): Promise<RsiAuditLine[]> {
  const p = path.join(e.w.s.rsi, RSI_AUDIT_FILE);
  if (!(await exists(p))) return [];
  return (await readText(p))
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as RsiAuditLine);
}
const ledgerOf = async (e: Ed1World) => {
  const p = path.join(e.w.s.rsi, 'effects.json');
  if (!(await exists(p))) return { tombstones: [], blacklist: [] };
  return JSON.parse(await readText(p)) as {
    tombstones: { id: string }[];
    blacklist: { candidate_id: string }[];
  };
};

describe('CAP-AS C:worker 路(真 assembleWorkerStage + 真存储核 + 真私有仓库)', () => {
  it('capas_worker_sweep_lands_each_transition_row_exactly_once_dedup_with_recovery:每轮恰调扫描 1 次;缺行补齐(内容 = 权威派生行)、与回滚补做 / 创建待办结算同键去重;第二轮零新增', async () => {
    const e = await makeEd1World('capas-w-');
    expect((await runRound(e, T1)).outcome).toBe('ok');
    const rs = [recR1(), recR2(), recR3()];
    await seedWorkerRecords(e, rs);
    const want = (await derivedOf(rs)).entries;
    expect(want.length, '前置:三条记录各派生转移条目行(R3 的创建行来自待办)').toBe(3 + 3 + 2);
    probe.reset();
    expect((await runRound(e, T2)).outcome).toBe('ok');
    expect(probe.sweepCalls, '一轮恰调扫描 1 次').toBe(1);
    const rep = probe.reports[0];
    expect(rep?.failed).toEqual([]);
    // 回滚补做先落 R2 的终态条目行(23),扫描见它已在 = present(与回滚补做同键去重)
    expect(rep?.present).toBeGreaterThanOrEqual(1);
    expect(rep?.landed).toBeGreaterThanOrEqual(1);
    const rows = await auditRows(e);
    for (const w of want) {
      const hits = rows.filter((r) => r.idem_key === w.idem_key);
      expect(hits, `键 ${String(w.idem_key)} 恰一行`).toHaveLength(1);
      expect(hits[0]).toEqual(w);
    }
    // 全文件无重复键
    const keys = rows.map((r) => r.idem_key).filter((k) => k !== undefined);
    expect(new Set(keys).size).toBe(keys.length);
    // 对照(扫描完整 → 不挡增影响):第 2 个 L0 到期轮照常创建候选(3 条种入记录 + 1 条新建)
    expect(lifecycleFiles(e)).toHaveLength(4);
    // 恢复扫描的另一半:终态效果真落账(两个终态记录的墓碑)
    expect((await ledgerOf(e)).tombstones.map((t) => t.id)).toEqual(
      expect.arrayContaining([ID_R1, ID_R2, ID_R3]),
    );
    // 第二轮:我们的键不新增、不变
    const before = JSON.stringify(rows.filter((r) => want.some((w) => w.idem_key === r.idem_key)));
    probe.reset();
    expect((await runRound(e, T2 + 7 * 60 * 60 * 1000)).outcome).toBe('ok');
    expect(probe.sweepCalls).toBe(1);
    const after = (await auditRows(e)).filter((r) => want.some((w) => w.idem_key === r.idem_key));
    expect(JSON.stringify(after)).toBe(before);
  });

  it('capas_worker_sweep_reads_authoritative_records_with_pure_reader:扫描前紧邻的读是纯读读口,扫描区间内没有非纯读读口的读(权威写读口不被借用)', async () => {
    const e = await makeEd1World('capas-w-pure-');
    expect((await runRound(e, T1)).outcome).toBe('ok');
    await seedWorkerRecords(e, [recR1()]);
    probe.reset();
    expect((await runRound(e, T2)).outcome).toBe('ok');
    const i = probe.log.indexOf('sweep:start');
    const j = probe.log.indexOf('sweep:end');
    expect(i, '扫描区间存在').toBeGreaterThan(0);
    expect(probe.log[i - 1], '扫描前最后一次权威记录读 = 纯读').toBe('pure');
    expect(probe.log.slice(i, j + 1), '扫描区间内没有 auth 读').not.toContain('auth');
  });

  it('capas_worker_near_deferred_production_shape:近似指纹未冻结 → 含黑名单的终态批整批 deferred(账不动)、保护标记行不出现(账先审计后)、转移条目行照补;S1 报 incomplete(经 G5 屏障)', async () => {
    const e = await makeEd1World('capas-w-near-');
    expect((await runRound(e, T1)).outcome).toBe('ok');
    const rs = [recV()];
    await seedWorkerRecords(e, rs);
    const d = await derivedOf(rs);
    expect(d.marks.length, '前置:该记录派生出保护标记行(负例有意义)').toBe(1);
    probe.reset();
    const res = await runRound(e, T2);
    expect(res.outcome).toBe('ok');
    const ledger = await ledgerOf(e);
    expect(ledger.tombstones.map((t) => t.id)).not.toContain(ID_V);
    expect(ledger.blacklist.map((b) => b.candidate_id)).not.toContain(ID_V);
    const rows = await auditRows(e);
    expect(
      rows.some((r) => r.idem_key === d.marks[0]?.idem_key),
      '保护标记行不由扫描补',
    ).toBe(false);
    for (const w of d.entries) {
      expect(rows.filter((r) => r.idem_key === w.idem_key)).toEqual([w]);
    }
    const faults = res.rounds.flatMap((r) => r.faults.map((f) => f.detail ?? ''));
    expect(faults.some((x) => x.startsWith('terminal_effects_incomplete:effects_deferred'))).toBe(
      true,
    );
  });

  it('capas_worker_sweep_group_failure_is_incomplete_and_isolated:某候选的追加失败(注入)→ S1 报 audit_sweep incomplete、其余候选照补;故障消失后下一轮补齐', async () => {
    const e = await makeEd1World('capas-w-fail-');
    expect((await runRound(e, T1)).outcome).toBe('ok');
    const rs = [recR1(), recR3()];
    await seedWorkerRecords(e, rs);
    const want = (await derivedOf(rs)).entries;
    const r3Keys = want.filter((w) => w.id === ID_R3).map((w) => w.idem_key as string);
    for (const k of r3Keys) probe.failKeys.add(k);
    const res = await runRound(e, T2);
    expect(res.outcome).toBe('ok');
    expect(probe.reports[0]?.failed.map((f) => f.id)).toEqual([ID_R3]);
    const faults = res.rounds.flatMap((r) => r.faults.map((f) => f.detail ?? ''));
    expect(faults.some((x) => x.startsWith('audit_sweep_incomplete'))).toBe(true);
    // 扫描未完成 → `noted` 记「恢复未完成」→ G5 屏障挡增影响:本轮不创建候选(只有两条种入记录;对照见上一条用例的 4)
    expect(lifecycleFiles(e)).toHaveLength(2);
    const rows = await auditRows(e);
    for (const w of want.filter((x) => x.id === ID_R1)) {
      expect(rows.filter((r) => r.idem_key === w.idem_key)).toEqual([w]);
    }
    // R3 的两行:扫描没补上(创建行此后可能由待办结算补;这里只断言「没有重复」)
    for (const k of r3Keys)
      expect(rows.filter((r) => r.idem_key === k).length).toBeLessThanOrEqual(1);
    probe.reset();
    expect((await runRound(e, T2 + 7 * 60 * 60 * 1000)).outcome).toBe('ok');
    const rows2 = await auditRows(e);
    for (const w of want) expect(rows2.filter((r) => r.idem_key === w.idem_key)).toEqual([w]);
    expect(probe.reports[0]?.failed).toEqual([]);
  });

  it('capas_worker_sweep_runs_before_compaction_so_old_missing_row_is_deleted_not_derived_missing:无注入时旧行被扫描补上、随后压缩 `deleted` 含它、`derived_missing = 0`(CAP-B 的 derived_missing 见证由注入失败那条用例保持)', async () => {
    const e = await makeEd1World('capas-w-compact-');
    expect((await runRound(e, T1)).outcome).toBe('ok');
    const MID = '0000000000000003';
    const r = rec('expired', {
      terminal_reason: 'auto_expired',
      transitions: [
        E(1, 'proposed', 'proposed', '2025-06-01T00:00:00Z', 'ingested'),
        { ...E(3, 'proposed', 'shadow', '2025-06-03T00:00:00Z'), idem_key: MID },
        {
          ...E(2, 'shadow', 'expired', '2025-06-05T00:00:00Z', 'limit_reached'),
          idem_key: '0000000000000002',
        },
      ],
    });
    await seedWorkerRecords(e, [r]);
    const want = (await derivedOf([r])).entries;
    expect(want).toHaveLength(3);
    probe.reset();
    expect((await runRound(e, T2)).outcome).toBe('ok');
    expect(probe.reports[0]?.failed).toEqual([]);
    const cmp = JSON.parse(await readText(path.join(e.w.s.rsi, RSI_AUDIT_COMPACTION_FILE))) as {
      through: string;
      months: Record<string, { lines: number; deleted: number; derived_missing: number }>;
    };
    expect(cmp.through).toBe('2025-11-10');
    expect(cmp.months['2025-06']).toMatchObject({ deleted: 3, derived_missing: 0, lines: 3 });
  });

  it('capas_worker_sweep_failure_keeps_derived_missing_witness:扫描对该键的追加失败(注入)→ 压缩时该行仍缺,汇总 derived_missing = 1(真源 vs 空源见证;S1 报 incomplete 不挡压缩)', async () => {
    const e = await makeEd1World('capas-w-dmiss-');
    expect((await runRound(e, T1)).outcome).toBe('ok');
    const MID = '0000000000000003';
    const r = rec('expired', {
      terminal_reason: 'auto_expired',
      transitions: [
        E(1, 'proposed', 'proposed', '2025-06-01T00:00:00Z', 'ingested'),
        { ...E(3, 'proposed', 'shadow', '2025-06-03T00:00:00Z'), idem_key: MID },
        {
          ...E(2, 'shadow', 'expired', '2025-06-05T00:00:00Z', 'limit_reached'),
          idem_key: '0000000000000002',
        },
      ],
    });
    await seedWorkerRecords(e, [r]);
    const want = (await derivedOf([r])).entries;
    // 把 MID 之外的行预先放进审计文件(同键同内容),只留 MID 缺
    const auditPath = path.join(e.w.s.rsi, RSI_AUDIT_FILE);
    const existing = (await exists(auditPath)) ? await readText(auditPath) : '';
    await writeFile(
      e.w.s.f.fx,
      auditPath,
      `${want
        .filter((w) => w.idem_key !== MID)
        .map((w) => canonicalJsonLine(w))
        .join('')}${existing}`,
      { mode: 0o600 },
    );
    probe.failKeys.add(MID);
    const res = await runRound(e, T2);
    expect(res.outcome).toBe('ok');
    expect(probe.reports[0]?.failed.map((f) => f.id)).toEqual([r.id]);
    const cmp = JSON.parse(await readText(path.join(e.w.s.rsi, RSI_AUDIT_COMPACTION_FILE))) as {
      months: Record<string, { lines: number; deleted: number; derived_missing: number }>;
    };
    expect(cmp.months['2025-06']).toMatchObject({ derived_missing: 1, deleted: 2, lines: 3 });
    expect((await auditRows(e)).some((x) => x.idem_key === MID)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// D 命令路
// ---------------------------------------------------------------------------
async function seedCmd(w: World, r: PersonalLifecycleRecord): Promise<void> {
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

describe('CAP-AS D:命令路', () => {
  it('capas_cmd_route_has_no_sweep_port_and_shares_key_space_with_sweep:命令装配不暴露扫描端口;命令路先落的一行,同一存储核上的扫描不重复追加(同键空间)', async () => {
    const w = await makeWorld('capas-cmd-');
    const r = recR1();
    await seedCmd(w, r);
    const a = await assembleWriteAdapters({
      io: w.io,
      home: w.home,
      repoPath: w.rsiRepo,
      env: { KIT_TMP: w.dir },
      now: () => new Date('2026-11-10T12:00:00.000Z'),
      phase: 2,
    });
    expect(Object.keys(a.ports)).not.toContain('auditSweep');
    const want = (await derivedOf([r])).entries;
    expect(want).toHaveLength(3);
    await a.locks.withLocks('rsi_personal_sync', async (held) => {
      const s = a.storeOf(held);
      if (s === undefined) throw new Error('存储核未装配');
      const first = want[0] as RsiAuditLine;
      expect(
        await s.appender.appendKeyed([first], {
          kind: 'replay',
          source: { kind: 'entry', ref: `${r.id}:${String(first.idem_key)}` },
        }),
      ).toEqual(['appended']);
      const rep = await sweepDerivedAudits({
        held: s.held,
        appender: s.appender,
        source: createReconcileSource({
          records: { readAll: async () => ({ kind: 'ok' as const, value: [r] }) },
        }),
      });
      expect(rep).toMatchObject({ present: 1, landed: 2, failed: [] });
    });
  });
});
