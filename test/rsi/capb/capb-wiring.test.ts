/**
 * CAP-B(0→1 前置 P1;契约 W0-46 占位号):`effects_ledger_write` / `audit_appender` / `audit_compaction` 三键翻真的验收。
 *
 * 能力表是手写布尔,所以「翻真」的证据不是表,而是:
 *  A 表与契约集合一致且三键为真,相位提升的缺口里不再含它们(D3-nf 起缺口为空);
 *  B 两处生产装配点(worker 的 `assemble-personal.ts` / 命令的 `assemble-write.ts`)的 `assembleRsiStore({...})` 都带 `reconcile`(水位线之下 replay 的权威事件取回),
 *    且它的读口形状是纯读读口(`personalRepoPureReader`);这里只是「注入形状」的静态检查(不跟踪绑定,不证明同一对象),真实语义由 C / D 的运行时用例证明;
 *    缺省 = `sealed_unknown_event` 的那条缝不再留在生产里(有负例:不带 reconcile / 带非纯读读口的调用块被判红);
 *  C 命令路:真 `assembleWriteAdapters` + 真私有 git 仓库 + 真存储核:水位线之下的 replay 经权威记录对账(命中 = `compacted`;键不在 / 字段不等 = `sealed_unknown_event`;记录读不出 / 坏记录 / bootstrap 未完 = `store_io`),
 *    且整个 replay 前后私有仓库目录与存储目录全状态逐项不变(文件列表 + 字节摘要 + 权限);一次装配内多条待 replay 行对权威记录只真读一次(底层读口计数 = 1,失败也固定);
 *    压缩器遇未满足批次时同装配的 `recoverThrough` 真被调用并落账;
 *    账端口经 `rollbackDeps().keyedEffects` 真落墓碑(调用计数 ≥ 1);
 *  D worker 路:真 `assembleWorkerStage`(ED1 世界,仅 phase / wired 两个测试缝)+ 真存储核:压缩器被真调用且带真对账源;
 *    终态记录的审计行在水位线之下被 replay → 经权威记录对账(`compacted`),没有 `sealed_unknown_event`;墓碑真落账;创建审计经真追加器落盘;
 *    真 worker 轮对满足默认压缩触发条件(行龄 > 365 天)的历史数据真推进水位线:`advanced`、`audit-compaction.json` 推进并带月度汇总、被压缩行离开 `audit.jsonl`；只存在于权威记录里的旧行计入 `derived_missing`(空源得 0);worker 装配的 reconcile 读口是纯读(.git 权限放宽下第一次 resolve = store_io 且未被收紧)。
 * 调用计数用 `vi.mock` 包住 `assembleRsiStore` / `compactorOf`(委托真实现,不替换行为;`recovery` / `held` / `registry` 保持同一对象,压缩装配校验要求同一次装配的三件套)。
 * 这里没有为生产加任何测试缝。
 */
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import {
  RSI_ASSEMBLY_CAPS,
  RSI_PRODUCTION_WIRED_CAPS,
  missingPhaseCaps,
} from '../../../src/contracts/rsi-phase-caps.js';
import type { PersonalLifecycleRecord } from '../../../src/contracts/rsi-personal.js';
import { RSI_AUDIT_COMPACTION_FILE, RSI_AUDIT_FILE } from '../../../src/contracts/rsi-store.js';
import { canonicalJson, canonicalJsonLine } from '../../../src/io/canonical-json.js';
import {
  exists,
  existsSync,
  lstat,
  readBytes,
  readDir,
  readText,
  readTextSync,
  realpath,
} from '../../../src/io/read-fs.js';
import { chmod, createExclusive, mkdirp, writeFile } from '../../../src/io/safe-fs.js';
import { PRODUCTION_CAPABILITY_TABLE, wiredFromTable } from '../../../src/rsi/assemble-worker.js';
import { assembleWriteAdapters } from '../../../src/rsi/assemble-write.js';
import { commitPersonal, openPersonalRepo } from '../../../src/rsi/personal/commit.js';
import { compactorOf } from '../../../src/rsi/store/compactor.js';
import { acquirePersonalLock } from '../../../src/rsi/personal/personal-lock.js';
import {
  ownerRepoFingerprints,
  personalHome,
  readJournal,
} from '../../../src/rsi/personal/home-state.js';
import {
  terminalEffectKey,
  terminalEffectsOf,
} from '../../../src/rsi/personal/terminal-effects.js';
import { auditOf } from '../../../src/rsi/personal/transition.js';
import { StoreError } from '../../../src/rsi/store/errors.js';
import { createReconcileSource } from '../../../src/rsi/store/reconcile-source.js';
import { ROOT } from '../closure-util.js';
import {
  T1,
  T2,
  makeEd1World,
  repoDirOf,
  runRound,
  withRealHome,
  type Ed1World,
} from '../d3d/ed1-fixture.js';
import { ID, entry, rec } from '../personal/transition-fixture.js';
import {
  BOOT_OPTS,
  InjectedCrash,
  crashAt,
  makeWorld,
  repoDeps,
  slowTests,
  withLock,
  type World,
} from '../personal/repo-helpers.js';

// ---------------------------------------------------------------------------
// 调用探针(委托真实现;只计数 / 记录结果)
// ---------------------------------------------------------------------------
const probe = vi.hoisted(() => ({
  assembled: [] as { hasReconcile: boolean }[],
  calls: new Map<string, number>(),
  sinkOutcomes: [] as string[],
  compactors: [] as { hasSource: boolean }[],
  compactResults: [] as string[],
  /** 纯读读口 `readAll` 的真读次数(底层读口计数;包在 `candidate-repo` 的 mock 里) */
  pureReads: 0,
  /** 权威读口(`personalRepoStore`)`readAll` 的真读次数;压缩器的源读它 */
  authReads: 0,
  /** 每次 `compact()` 期间 `authReads` 的增量(压缩源每个方法调用都重读 = 一次压缩 ≥ 3 次) */
  compactAuthReads: [] as number[],
  /** 每次 `reconcile.resolve` 的结局(`ok` / `err:<code>`)、after 钩子取到的值(如 .git 权限)与这次调用期间底层读口的真读次数 */
  resolveSeen: [] as { outcome: string; after: number | null; reads: number; note: string }[],
  /** 测试缝:`resolve` 之前 / 之后(同一调用栈内)执行;只在测试里设置,生产代码没有任何缝 */
  resolveHooks: {} as { before?: () => Promise<void>; after?: () => Promise<number> },
  /** 同一次装配的 `recovery.recoverThrough` 调用(原地 spy:同一对象,不破坏三件套同源校验) */
  recoveries: [] as { keys: string[]; states: string[] }[],
  /** CAP-AS 注入:含这些 idem_key 的 `appendKeyed` 抛 store_io(模拟审计派生扫描对该行追加失败;只在测试里设置) */
  failKeys: new Set<string>(),
  reset(): void {
    this.failKeys.clear();
    this.pureReads = 0;
    this.authReads = 0;
    this.compactAuthReads.length = 0;
    this.resolveSeen.length = 0;
    this.resolveHooks = {};
    this.recoveries.length = 0;
    this.assembled.length = 0;
    this.calls.clear();
    this.sinkOutcomes.length = 0;
    this.compactors.length = 0;
    this.compactResults.length = 0;
  },
  bump(name: string): void {
    this.calls.set(name, (this.calls.get(name) ?? 0) + 1);
  },
  count(name: string): number {
    return this.calls.get(name) ?? 0;
  },
}));

vi.mock('../../../src/rsi/store/store.js', async (orig) => {
  const m = await orig<typeof import('../../../src/rsi/store/store.js')>();
  const wrap = <T extends object>(prefix: string, obj: T): T => {
    const out: Record<string, unknown> = { ...(obj as Record<string, unknown>) };
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v !== 'function') continue;
      out[k] = (...a: unknown[]): unknown => {
        probe.bump(`${prefix}.${k}`);
        return (v as (...x: unknown[]) => unknown).apply(obj, a);
      };
    }
    return out as T;
  };
  return {
    ...m,
    assembleRsiStore: (deps: Parameters<typeof m.assembleRsiStore>[0]) => {
      probe.assembled.push({ hasReconcile: deps.reconcile !== undefined });
      const real = deps.reconcile;
      const seen: typeof deps =
        real === undefined
          ? deps
          : {
              ...deps,
              reconcile: {
                resolve: async (...a: Parameters<typeof real.resolve>) => {
                  let reads0 = probe.pureReads;
                  let outcome = 'ok';
                  let note = '';
                  try {
                    await probe.resolveHooks.before?.();
                    reads0 = probe.pureReads;
                    return await real.resolve(...a);
                  } catch (e) {
                    outcome = `err:${(e as { code?: string }).code ?? 'unknown'}`;
                    note = (e as Error).message;
                    throw e;
                  } finally {
                    const after = (await probe.resolveHooks.after?.()) ?? null;
                    probe.resolveSeen.push({
                      outcome,
                      after,
                      reads: probe.pureReads - reads0,
                      note,
                    });
                  }
                },
              },
            };
      const s = m.assembleRsiStore(seen);
      const rt = s.recovery.recoverThrough.bind(s.recovery);
      s.recovery.recoverThrough = async (W, batches) => {
        const res = await rt(W, batches);
        probe.recoveries.push({ keys: batches.map((b) => b.key), states: res.map((r) => r.state) });
        return res;
      };
      const sink = {
        applyOnce: async (...a: Parameters<typeof s.sink.applyOnce>) => {
          probe.bump('sink.applyOnce');
          try {
            const r = await s.sink.applyOnce(...a);
            probe.sinkOutcomes.push(`ok:${r.ledger}/${r.audit}`);
            return r;
          } catch (e) {
            probe.sinkOutcomes.push(`err:${(e as { code?: string }).code ?? 'unknown'}`);
            throw e;
          }
        },
      };
      // held / registry / recovery 保持同一对象(`compactorOf` 要求三件套取自同一次装配)
      return {
        ...s,
        sink,
        userVeto: wrap('userVeto', s.userVeto),
        appender: (() => {
          const w = wrap('appender', s.appender);
          const inner = w.appendKeyed.bind(w);
          return {
            ...w,
            appendKeyed: ((items: readonly { idem_key?: string }[], origin: never) => {
              if (items.some((i) => i.idem_key !== undefined && probe.failKeys.has(i.idem_key))) {
                return Promise.reject(Object.assign(new Error('injected'), { code: 'store_io' }));
              }
              return inner(items as never, origin);
            }) as typeof w.appendKeyed,
          };
        })(),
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
          probe.authReads += 1;
          return r.readAll();
        },
      };
    },
    personalRepoPureReader: (...a: Parameters<typeof m.personalRepoPureReader>) => {
      const r = m.personalRepoPureReader(...a);
      return {
        ...r,
        readAll: async () => {
          probe.pureReads += 1;
          return r.readAll();
        },
      };
    },
  };
});

vi.mock('../../../src/rsi/store/compactor.js', async (orig) => {
  const m = await orig<typeof import('../../../src/rsi/store/compactor.js')>();
  return {
    ...m,
    compactorOf: (...a: Parameters<typeof m.compactorOf>) => {
      probe.compactors.push({ hasSource: a[1]?.source !== undefined });
      const c = m.compactorOf(...a);
      return {
        ...c,
        compact: async (...x: Parameters<typeof c.compact>) => {
          probe.bump('compactor.compact');
          const auth0 = probe.authReads;
          try {
            const r = await c.compact(...x);
            probe.compactAuthReads.push(probe.authReads - auth0);
            probe.compactResults.push(r.kind);
            return r;
          } catch (e) {
            probe.compactResults.push(
              `err:${(e as { code?: string }).code ?? 'unknown'}:${(e as Error).message}`,
            );
            throw e;
          }
        },
      };
    },
  };
});

vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS, hookTimeout: SLOW_TEST_TIMEOUT_MS });
slowTests();

beforeEach(() => probe.reset());

/** 所有 resolve 调用期间底层纯读读口的真读次数之和(不含 resolve 之外别处对纯读读口的使用) */
const resolveReads = (): number => probe.resolveSeen.reduce((n, x) => n + x.reads, 0);

const THREE = ['effects_ledger_write', 'audit_appender', 'audit_compaction'] as const;

// ---------------------------------------------------------------------------
// A 表与契约集合
// ---------------------------------------------------------------------------
describe('CAP-B A:三键在表与契约集合里为真,缺口里不再含它们', () => {
  it('capb_three_caps_true_in_table_and_contract_set:表、契约生产集合、wiredFromTable 三者逐项一致且含三键', () => {
    for (const k of THREE) {
      expect(RSI_ASSEMBLY_CAPS, k).toContain(k);
      expect(PRODUCTION_CAPABILITY_TABLE[k], k).toBe(true);
      expect(RSI_PRODUCTION_WIRED_CAPS.has(k), k).toBe(true);
      expect(wiredFromTable().has(k), k).toBe(true);
    }
    expect([...wiredFromTable()].sort()).toEqual([...RSI_PRODUCTION_WIRED_CAPS].sort());
  });

  it('capb_phase_gap_excludes_three_and_is_empty_after_nf:相位提升缺口不含三键;D3-nf(W0-50 占位)后缺口为空,剥离 near_fp_producer 后缺口恰为它', () => {
    const missing = missingPhaseCaps(1);
    for (const k of THREE) expect(missing, k).not.toContain(k);
    // D3-nf(W0-50 占位):最后一个未接线键翻真,缺口为空(精确相等 + 剥离后的正向对照,不改成空循环)
    expect(missing).toEqual([]);
    expect(PRODUCTION_CAPABILITY_TABLE.near_fp_producer).toBe(true);
    const stripped = new Set<string>(RSI_PRODUCTION_WIRED_CAPS);
    stripped.delete('near_fp_producer');
    expect(missingPhaseCaps(1, stripped)).toEqual(['near_fp_producer']);
  });
});

// ---------------------------------------------------------------------------
// B 两处装配点都带 reconcile(静态;带负例)
// ---------------------------------------------------------------------------
/** 取 `name({ ... })` 的调用实参块(括号配平);找不到 = null */
function callBlocks(src: string, name: string): string[] {
  const out: string[] = [];
  let from = 0;
  for (;;) {
    const i = src.indexOf(`${name}({`, from);
    if (i < 0) return out;
    let depth = 0;
    let j = i + name.length;
    for (; j < src.length; j++) {
      const c = src[j];
      if (c === '(' || c === '{') depth++;
      else if (c === ')' || c === '}') {
        depth--;
        if (depth === 0) break;
      }
    }
    out.push(src.slice(i, j + 1));
    from = j + 1;
  }
}
// 注入形状:records = 纯读读口(`personalRepoPureReader(...)` 或名为 `pure` 的绑定)。不跟踪绑定、不区分注释 / 字符串,所以只是形状检查
const RECONCILE_RE =
  /\breconcile:\s*createReconcileSource\(\{\s*records:\s*(?:snapshotRecordsPort\(\s*)?(?:pure\b|personalRepoPureReader\()/;
const hasReconcile = (block: string): boolean => RECONCILE_RE.test(block);

describe('CAP-B B:assembleRsiStore 的两处生产调用点的 reconcile 注入形状(静态;语义证据在 C / D 运行时用例)', () => {
  it('capb_reconcile_checker_negative:不带 reconcile / 带别的来源的调用块被判红(检查器本身不是恒真)', () => {
    expect(hasReconcile('assembleRsiStore({ fs, rsi, personal, clock })')).toBe(false);
    expect(hasReconcile('assembleRsiStore({ reconcile: undefined, fs })')).toBe(false);
    expect(hasReconcile('assembleRsiStore({ reconcile: fakeResolver })')).toBe(false);
    expect(
      hasReconcile('assembleRsiStore({ reconcile: createReconcileSource({ records: pure }), fs })'),
    ).toBe(true);
    expect(
      hasReconcile(
        'assembleRsiStore({ reconcile: createReconcileSource({ records: personalRepoPureReader(d, l) }) })',
      ),
    ).toBe(true);
    // 单次装配快照包一层纯读读口 = 绿;包一层非纯读读口 = 红
    expect(
      hasReconcile(
        'assembleRsiStore({ reconcile: createReconcileSource({ records: snapshotRecordsPort(pure) }) })',
      ),
    ).toBe(true);
    expect(
      hasReconcile(
        'assembleRsiStore({ reconcile: createReconcileSource({ records: snapshotRecordsPort(auth) }) })',
      ),
    ).toBe(false);
    // 非纯读读口(`readAll` 会建目录 / 收紧 .git / 恢复 journal / 写 head.json)= 红
    expect(
      hasReconcile('assembleRsiStore({ reconcile: createReconcileSource({ records: auth }) })'),
    ).toBe(false);
    expect(
      hasReconcile(
        'assembleRsiStore({ reconcile: createReconcileSource({ records: personalRepoStore(d, l) }) })',
      ),
    ).toBe(false);
    // 对账源读的不是权威记录(假读口)= 红
    expect(
      hasReconcile(
        'assembleRsiStore({ reconcile: createReconcileSource({ records: fakeRecords }) })',
      ),
    ).toBe(false);
  });

  it.each(['src/rsi/assemble-personal.ts', 'src/rsi/assemble-write.ts'])(
    'capb_reconcile_injection_shape_at_both_assembly_points %s:注入形状:恰一个 assembleRsiStore 调用块,带 reconcile = 真对账源(records = 纯读读口)',
    (f) => {
      const src = readTextSync(path.join(ROOT, f));
      const blocks = callBlocks(src, 'assembleRsiStore');
      expect(blocks, f).toHaveLength(1);
      expect(hasReconcile(blocks[0] as string), f).toBe(true);
      // 形状:该文件里确有纯读读口的构造点(绑定是否同一对象不在此证明)
      expect(src, f).toContain('personalRepoPureReader(');
    },
  );

  it('capb_personal_pure_reader_built_before_store:worker 装配里纯读读口先于存储核建好(reconcile 引用它;注入形状)', () => {
    const src = readTextSync(path.join(ROOT, 'src/rsi/assemble-personal.ts'));
    const pureAt = src.indexOf('const pure = personalRepoPureReader(repoDeps, locks);');
    const storeAt = src.indexOf('assembleRsiStore({');
    expect(pureAt).toBeGreaterThan(-1);
    expect(storeAt).toBeGreaterThan(-1);
    expect(pureAt).toBeLessThan(storeAt);
  });
});

// ---------------------------------------------------------------------------
// C 命令路
// ---------------------------------------------------------------------------
const CLOCK = new Date('2026-11-10T12:00:00.000Z');

async function seed(w: World, r: PersonalLifecycleRecord): Promise<void> {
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

/** 把压缩水位线推到 `through`(与 `b-commands-real` 的封存时钟用例同一份文件形状) */
async function sealThrough(w: World, through: string): Promise<void> {
  await mkdirp(w.io, w.io.stateDir, 0o700);
  const dir = await rsiDirOf(w);
  await mkdirp(w.io, dir, 0o700);
  await createExclusive(
    w.io,
    path.join(dir, 'audit-compaction.json'),
    canonicalJson({ schema_version: 1, gen: 1, through, months: {} }),
    0o600,
  );
}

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

/** 目录树全状态快照(相对路径 + 类型 + 权限 + 内容 sha256;不含 mtime;只经 read-fs) */
async function snapshotTree(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const e of await readDir(dir)) {
      const p = path.join(dir, e.name);
      const st = await lstat(p);
      const rel = path.relative(root, p);
      const mode = (st.mode & 0o7777).toString(8);
      if (e.isSymbolicLink) out.push(`${rel} L ${mode}`);
      else if (e.isDirectory) {
        out.push(`${rel} D ${mode}`);
        await walk(p);
      } else if (e.isFile) {
        const bytes = await readBytes(p);
        out.push(`${rel} F ${mode} ${createHash('sha256').update(bytes).digest('hex')}`);
      } else out.push(`${rel} O ${mode}`);
    }
  };
  await walk(root);
  return out;
}

const REPLAY = (key: string) =>
  ({ kind: 'replay', source: { kind: 'entry', ref: `${ID}:${key}` } }) as const;

describe('CAP-B C:命令路(真装配 + 真私有仓库)', () => {
  it('capb_cmd_replay_under_watermark_reconciled_via_authoritative_records:命中权威事件 = compacted 且零写入;键不在 / 字段不等 = sealed_unknown_event 且零写入', async () => {
    const w = await makeWorld('capb-cmd-replay-');
    const r = rec('shadow');
    await seed(w, r);
    await sealThrough(w, '2026-11-09');
    const e0 = r.transitions[0] as PersonalLifecycleRecord['transitions'][number];
    // 行与键取自生产的派生函数(对账源 `derivedOf` 用同一个 `auditOf`),不手写字段
    const row = { ...auditOf(e0, ID), idem_key: e0.idem_key };
    const a = await adaptersOf(w);
    await a.locks.withLocks('rsi_personal_sync', async (held) => {
      const s = a.storeOf(held);
      if (s === undefined) throw new Error('存储核未装配');
      expect(await s.appender.appendKeyed([row], REPLAY(e0.idem_key))).toEqual(['compacted']);
      // 键不在权威记录里
      const ghost = { ...row, idem_key: 'f'.repeat(16) };
      await expect(s.appender.appendKeyed([ghost], REPLAY(ghost.idem_key))).rejects.toMatchObject({
        code: 'sealed_unknown_event',
      });
      // 同键但字段不等
      const forged = { ...row, reason: 'forged' };
      await expect(s.appender.appendKeyed([forged], REPLAY(e0.idem_key))).rejects.toMatchObject({
        code: 'sealed_unknown_event',
      });
    });
    expect(existsSync(path.join(await rsiDirOf(w), RSI_AUDIT_FILE))).toBe(false);
    expect(probe.assembled.length).toBeGreaterThan(0);
    expect(probe.assembled.every((x) => x.hasReconcile)).toBe(true);
    expect(probe.count('appender.appendKeyed')).toBeGreaterThanOrEqual(3);
  });

  it('capb_cmd_reconcile_fail_closed_when_records_unreadable:权威记录读不出(仓库未建)→ 抛 store_io,不是 compacted / appended;零写入', async () => {
    const w = await makeWorld('capb-cmd-unreadable-');
    await sealThrough(w, '2026-11-09');
    const r = rec('shadow');
    const e0 = r.transitions[0] as PersonalLifecycleRecord['transitions'][number];
    const row = { ...auditOf(e0, ID), idem_key: e0.idem_key };
    const a = await adaptersOf(w);
    let caught: unknown;
    await a.locks.withLocks('rsi_personal_sync', async (held) => {
      const s = a.storeOf(held);
      if (s === undefined) throw new Error('存储核未装配');
      try {
        await s.appender.appendKeyed([row], REPLAY(e0.idem_key));
      } catch (e) {
        caught = e;
      }
    });
    expect(caught).toBeInstanceOf(StoreError);
    expect((caught as StoreError).code).toBe('store_io');
    expect(existsSync(path.join(await rsiDirOf(w), RSI_AUDIT_FILE))).toBe(false);
  });

  it('capb_cmd_replay_is_zero_write_on_repo_and_store_dirs:replay(命中 / 不命中 / 字段不等)前后,私有仓库目录与存储目录全状态(文件列表 + 字节摘要 + 权限)逐项不变', async () => {
    const w = await makeWorld('capb-cmd-zerowrite-');
    const r = rec('shadow');
    await seed(w, r);
    await sealThrough(w, '2026-11-09');
    const e0 = r.transitions[0] as PersonalLifecycleRecord['transitions'][number];
    const row = { ...auditOf(e0, ID), idem_key: e0.idem_key };
    const a = await adaptersOf(w);
    await a.locks.withLocks('rsi_personal_sync', async (held) => {
      const s = a.storeOf(held);
      if (s === undefined) throw new Error('存储核未装配');
      const before = await snapshotTree(w.dir);
      expect(before.some((l) => l.startsWith(`${path.relative(w.dir, w.h.repoDir)}/.git `))).toBe(
        true,
      );
      expect(await s.appender.appendKeyed([row], REPLAY(e0.idem_key))).toEqual(['compacted']);
      const ghost = { ...row, idem_key: 'f'.repeat(16) };
      await expect(s.appender.appendKeyed([ghost], REPLAY(ghost.idem_key))).rejects.toMatchObject({
        code: 'sealed_unknown_event',
      });
      await expect(
        s.appender.appendKeyed([{ ...row, reason: 'forged' }], REPLAY(e0.idem_key)),
      ).rejects.toMatchObject({ code: 'sealed_unknown_event' });
      expect(await snapshotTree(w.dir)).toEqual(before);
    });
  });

  it('capb_cmd_replay_unreadable_repo_is_store_io_and_zero_write:读不出(.git 权限被放宽:非纯读的读口会就地收紧再读成功)→ store_io;.git 权限与全状态不变', async () => {
    const w = await makeWorld('capb-cmd-looseGit-');
    const r = rec('shadow');
    await seed(w, r);
    await sealThrough(w, '2026-11-09');
    const dotGit = path.join(w.h.repoDir, '.git');
    await chmod(w.io, dotGit, 0o755);
    const e0 = r.transitions[0] as PersonalLifecycleRecord['transitions'][number];
    const row = { ...auditOf(e0, ID), idem_key: e0.idem_key };
    const a = await adaptersOf(w);
    await a.locks.withLocks('rsi_personal_sync', async (held) => {
      const s = a.storeOf(held);
      if (s === undefined) throw new Error('存储核未装配');
      const before = await snapshotTree(w.dir);
      await expect(s.appender.appendKeyed([row], REPLAY(e0.idem_key))).rejects.toMatchObject({
        code: 'store_io',
      });
      // 读失败整体固定:同一次装配内第二条 replay 拿到同一个失败,不再真读第二遍
      await expect(s.appender.appendKeyed([row], REPLAY(e0.idem_key))).rejects.toMatchObject({
        code: 'store_io',
      });
      expect(resolveReads()).toBe(1);
      expect(await snapshotTree(w.dir)).toEqual(before);
    });
    expect((await lstat(dotGit)).mode & 0o777).toBe(0o755);
  });

  it('capb_cmd_replay_bad_repo_record_is_store_io:仓库里有不合规的 lifecycle 记录(坏 JSON)→ 实际码 = store_io(读口折成 invalid,不是 state_invalid),零写入', async () => {
    const w = await makeWorld('capb-cmd-badrec-');
    const r = rec('shadow');
    await seed(w, r);
    // 再提交一条坏记录(内容不是 JSON;文件名合规)
    await withLock(w, async (locks) => {
      const res = await commitPersonal(repoDeps(w), locks, {
        kind: 'transition',
        txnId: '3'.padEnd(16, '0'),
        candidateIds: ['ra_aaaaaaaaaaaa'],
        upserts: [{ path: 'lifecycle/ra_aaaaaaaaaaaa.json', content: 'not json' }],
      });
      if (res.status !== 'committed') throw new Error(`seed-bad:${JSON.stringify(res)}`);
    });
    await sealThrough(w, '2026-11-09');
    const e0 = r.transitions[0] as PersonalLifecycleRecord['transitions'][number];
    const row = { ...auditOf(e0, ID), idem_key: e0.idem_key };
    const a = await adaptersOf(w);
    await a.locks.withLocks('rsi_personal_sync', async (held) => {
      const s = a.storeOf(held);
      if (s === undefined) throw new Error('存储核未装配');
      const before = await snapshotTree(w.dir);
      let caught: unknown;
      try {
        await s.appender.appendKeyed([row], REPLAY(e0.idem_key));
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(StoreError);
      expect((caught as StoreError).code).toBe('store_io');
      expect(await snapshotTree(w.dir)).toEqual(before);
    });
  });

  it('capb_cmd_replay_reads_authoritative_records_once_per_assembly:一次装配内多条待 replay 行(含批内多行 / 命中 / 不命中 / 字段不等)对权威记录只真读一次', async () => {
    const w = await makeWorld('capb-cmd-once-');
    const r = rec('shadow', {
      transitions: [
        entry(1),
        entry(2, 'shadow', '2026-10-02T00:00:00Z'),
        entry(3, 'canary', '2026-10-03T00:00:00Z'),
      ],
    });
    await seed(w, r);
    await sealThrough(w, '2026-11-09');
    const rowOf = (i: number) => {
      const e = r.transitions[i] as PersonalLifecycleRecord['transitions'][number];
      return { ...auditOf(e, ID), idem_key: e.idem_key };
    };
    const a = await adaptersOf(w);
    await a.locks.withLocks('rsi_personal_sync', async (held) => {
      const s = a.storeOf(held);
      if (s === undefined) throw new Error('存储核未装配');
      probe.pureReads = 0;
      // 批内两行 = 两次 resolve
      expect(await s.appender.appendKeyed([rowOf(0), rowOf(1)], REPLAY(rowOf(0).idem_key))).toEqual(
        ['compacted', 'compacted'],
      );
      expect(await s.appender.appendKeyed([rowOf(2)], REPLAY(rowOf(2).idem_key))).toEqual([
        'compacted',
      ]);
      const ghost = { ...rowOf(0), idem_key: 'f'.repeat(16) };
      await expect(s.appender.appendKeyed([ghost], REPLAY(ghost.idem_key))).rejects.toMatchObject({
        code: 'sealed_unknown_event',
      });
      await expect(
        s.appender.appendKeyed([{ ...rowOf(1), reason: 'forged' }], REPLAY(rowOf(1).idem_key)),
      ).rejects.toMatchObject({ code: 'sealed_unknown_event' });
    });
    // 5 次 resolve(2 + 1 + 1 + 1),真读 1 次
    expect(probe.resolveSeen.map((x) => x.outcome)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok']);
    expect(resolveReads()).toBe(1);
    // 失效边界 = 一次装配:下一次装配(新的锁会话)重新读,不跨装配缓存
    const a2 = await adaptersOf(w);
    await a2.locks.withLocks('rsi_personal_sync', async (held) => {
      const s = a2.storeOf(held);
      if (s === undefined) throw new Error('存储核未装配');
      await s.appender.appendKeyed([rowOf(0)], REPLAY(rowOf(0).idem_key));
    });
    expect(resolveReads()).toBe(2);
  });

  it('capb_cmd_snapshot_pinned_within_command_and_dropped_across_commands:同一个 adapters 实例:第一次命令内读失败被固定(只真读一次);释放锁并修复仓库后的下一次命令重新读,成功(失败不跨命令)', async () => {
    const w = await makeWorld('capb-cmd-invalidate-');
    const r = rec('shadow');
    await seed(w, r);
    await sealThrough(w, '2026-11-09');
    const dotGit = path.join(w.h.repoDir, '.git');
    await chmod(w.io, dotGit, 0o755);
    const e0 = r.transitions[0] as PersonalLifecycleRecord['transitions'][number];
    const row = { ...auditOf(e0, ID), idem_key: e0.idem_key };
    const a = await adaptersOf(w);
    await a.locks.withLocks('rsi_personal_sync', async (held) => {
      const s = a.storeOf(held);
      if (s === undefined) throw new Error('存储核未装配');
      for (let i = 0; i < 2; i++) {
        await expect(s.appender.appendKeyed([row], REPLAY(e0.idem_key))).rejects.toMatchObject({
          code: 'store_io',
        });
      }
    });
    expect(resolveReads(), '命令 1:两次 replay 只真读一次').toBe(1);
    await chmod(w.io, dotGit, 0o700); // 修复
    await a.locks.withLocks('rsi_personal_sync', async (held) => {
      const s = a.storeOf(held);
      if (s === undefined) throw new Error('存储核未装配');
      expect(await s.appender.appendKeyed([row], REPLAY(e0.idem_key))).toEqual(['compacted']);
    });
    expect(resolveReads(), '命令 2:同一 adapters 实例重新读(没有跨命令的旧失败)').toBe(2);
  });

  it('capb_cmd_replay_bootstrap_journal_is_store_io_and_state_unchanged:合法 bootstrap journal 在场 → replay 抛 store_io(records_bootstrap_pending);journal 不被恢复 / 删除,全状态前后不变', async () => {
    const w = await makeWorld('capb-cmd-bootj-');
    await expect(
      withLock(w, (locks) =>
        openPersonalRepo(repoDeps(w, { onStep: crashAt('journal:planned') }), locks, BOOT_OPTS),
      ),
    ).rejects.toBeInstanceOf(InjectedCrash);
    expect((await readJournal(w.h)).kind, '前置:合法 bootstrap journal 在场').toBe('ok');
    await sealThrough(w, '2026-11-09');
    const r = rec('shadow');
    const e0 = r.transitions[0] as PersonalLifecycleRecord['transitions'][number];
    const row = { ...auditOf(e0, ID), idem_key: e0.idem_key };
    const a = await adaptersOf(w);
    await a.locks.withLocks('rsi_personal_sync', async (held) => {
      const s = a.storeOf(held);
      if (s === undefined) throw new Error('存储核未装配');
      const before = await snapshotTree(w.dir);
      let caught: unknown;
      try {
        await s.appender.appendKeyed([row], REPLAY(e0.idem_key));
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(StoreError);
      expect((caught as StoreError).code).toBe('store_io');
      expect((caught as StoreError).detail).toBe('records_bootstrap_pending');
      expect(await snapshotTree(w.dir)).toEqual(before);
    });
    expect((await readJournal(w.h)).kind, 'journal 没有被恢复 / 删除').toBe('ok');
    expect(existsSync(path.join(await rsiDirOf(w), RSI_AUDIT_FILE))).toBe(false);
  });

  it('capb_cmd_compactor_recovers_unsatisfied_batch_through_same_assembly:压缩器遇未满足批次 → 同装配的 recoverThrough 真被调用并落账(墓碑在账),随后水位线推进', async () => {
    const w = await makeWorld('capb-cmd-recover-');
    // 终态记录全部早于「今日 − 365 天」(2025-11-10);账里没有它的墓碑(= 未满足批次)
    const r = rec('rejected', {
      transitions: [
        entry(1, 'proposed', '2025-06-01T00:00:00Z'),
        { ...entry(2, 'rejected', '2025-06-05T00:00:00Z'), from: 'shadow' },
      ],
    });
    await seed(w, r);
    const source = createReconcileSource({
      records: { readAll: async () => ({ kind: 'ok' as const, value: [r] }) },
    });
    const derived = await source.derivedThrough('2025-12-31');
    expect(derived.length).toBeGreaterThanOrEqual(1);
    const dir = await rsiDirOf(w);
    await mkdirp(w.io, w.io.stateDir, 0o700);
    await mkdirp(w.io, dir, 0o700);
    await createExclusive(
      w.io,
      path.join(dir, RSI_AUDIT_FILE),
      derived.map((d) => canonicalJsonLine(d.row)).join(''),
      0o600,
    );
    expect(existsSync(path.join(dir, 'effects.json')), '前置:账里还没有任何记录').toBe(false);
    const a = await adaptersOf(w);
    let result: Awaited<ReturnType<ReturnType<typeof compactorOf>['compact']>> | undefined;
    await a.locks.withLocks('rsi_personal_sync', async (held) => {
      const s = a.storeOf(held);
      if (s === undefined) throw new Error('存储核未装配');
      result = await compactorOf(s, { clock: () => CLOCK, source }).compact();
    });
    expect(result?.kind).toBe('advanced');
    expect(probe.recoveries).toHaveLength(1);
    expect(probe.recoveries[0]?.keys).toEqual([terminalEffectKey(r)]);
    expect(probe.recoveries[0]?.states.every((x) => x !== 'ledger_not_committed')).toBe(true);
    const ledger = JSON.parse(await readText(path.join(dir, 'effects.json'))) as {
      tombstones: { id: string }[];
    };
    expect(ledger.tombstones.map((t) => t.id)).toEqual([ID]);
    const cmp = JSON.parse(await readText(path.join(dir, RSI_AUDIT_COMPACTION_FILE))) as {
      through: string;
    };
    expect(cmp.through).toBe('2025-11-10');
  });

  it('capb_cmd_ledger_port_called_and_landed:keyedEffects.applyOnce 经真 sink 落墓碑(调用计数 ≥ 1,账文件里有该候选)', async () => {
    const w = await makeWorld('capb-cmd-ledger-');
    const r = rec('rejected', {
      transitions: [entry(1), { ...entry(2, 'rejected', '2026-11-10T08:00:00Z'), from: 'shadow' }],
    });
    await seed(w, r);
    const a = await adaptersOf(w);
    const effects = terminalEffectsOf(r);
    expect(effects.some((e) => e.type === 'write_tombstone')).toBe(true);
    expect(effects.some((e) => e.type === 'blacklist_veto')).toBe(false);
    await a.locks.withLocks('rsi_personal_sync', async (held) => {
      const d = a.ports.rollbackDeps?.(held);
      expect(await d?.keyedEffects.applyOnce(terminalEffectKey(r), effects)).toBe('applied');
    });
    expect(probe.count('sink.applyOnce')).toBeGreaterThanOrEqual(1);
    const ledger = JSON.parse(await readText(path.join(await rsiDirOf(w), 'effects.json'))) as {
      tombstones: { id: string }[];
    };
    expect(ledger.tombstones.map((t) => t.id)).toEqual([ID]);
  });
});

// ---------------------------------------------------------------------------
// D worker 路(ED1 世界:真 assembleWorkerStage + 真存储核 + 真 git)
// ---------------------------------------------------------------------------
async function seedWorkerRecord(e: Ed1World, r: PersonalLifecycleRecord): Promise<void> {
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
        txnId: '2'.padEnd(16, '0'),
        candidateIds: [r.id],
        upserts: [{ path: `lifecycle/${r.id}.json`, content: canonicalJson(r) }],
      });
      if (res.status !== 'committed') throw new Error(`seed:${JSON.stringify(res)}`);
    } finally {
      await lock.release();
    }
  });
}

describe('CAP-B D:worker 路(真 assembleWorkerStage + 真存储核)', () => {
  it('capb_worker_creation_audit_through_real_appender_and_compactor_wired:创建审计经真追加器落盘;压缩器被真调用且带真对账源;每次装配都带 reconcile', async () => {
    const e = await makeEd1World('capb-w-');
    expect((await runRound(e, T1)).outcome).toBe('ok');
    expect((await runRound(e, T2)).outcome).toBe('ok');
    expect(probe.assembled.length).toBeGreaterThan(0);
    expect(probe.assembled.every((x) => x.hasReconcile)).toBe(true);
    expect(probe.count('appender.appendKeyed')).toBeGreaterThanOrEqual(1);
    const audit = path.join(e.w.s.rsi, RSI_AUDIT_FILE);
    expect(await exists(audit)).toBe(true);
    const auditRows = (await readText(audit)).split('\n').filter((l) => l !== '');
    expect(auditRows.length).toBeGreaterThanOrEqual(1);
    expect(probe.compactors.length).toBeGreaterThanOrEqual(1);
    expect(probe.compactors.every((c) => c.hasSource)).toBe(true);
    expect(probe.count('compactor.compact')).toBeGreaterThanOrEqual(1);
  });

  it('capb_worker_terminal_recovery_replays_under_watermark_via_authoritative_records:终态记录的墓碑真落账,其审计行在水位线之下 replay = compacted(没有 sealed_unknown_event)', async () => {
    const e = await makeEd1World('capb-w-term-');
    expect((await runRound(e, T1)).outcome).toBe('ok');
    expect(await exists(path.join(repoDirOf(e), '.git')), '前置:第 1 轮已建仓').toBe(true);
    const r = rec('expired', {
      terminal_reason: 'auto_expired',
      transitions: [
        entry(1, 'proposed', '2026-10-01T00:00:00Z'),
        {
          dim: 'lifecycle',
          from: 'shadow',
          to: 'expired',
          at: '2026-10-05T00:00:00Z',
          reason: 'limit_reached',
          idem_key: '0000000000000002',
        },
      ],
    });
    await seedWorkerRecord(e, r);
    // 压缩已把水位线推到 2026-11-09(行在 10-05,落在封存区间内)
    await writeFile(
      e.w.s.f.fx,
      path.join(e.w.s.rsi, 'audit-compaction.json'),
      canonicalJson({ schema_version: 1, gen: 1, through: '2026-11-09', months: {} }),
      { mode: 0o600 },
    );
    probe.reset();
    expect((await runRound(e, T2)).outcome).toBe('ok');
    const ledger = JSON.parse(await readText(path.join(e.w.s.rsi, 'effects.json'))) as {
      tombstones: { id: string }[];
    };
    expect(ledger.tombstones.map((t) => t.id)).toContain(r.id);
    expect(probe.count('sink.applyOnce')).toBeGreaterThanOrEqual(1);
    expect(probe.sinkOutcomes.filter((o) => o === 'err:sealed_unknown_event')).toEqual([]);
    expect(probe.sinkOutcomes.some((o) => o.endsWith('/compacted'))).toBe(true);
    // 一次装配内多条待 replay 行共用一次权威记录读取(没有「每行一次全仓读」):resolve 次数 > 真读次数,且真读不超过装配数
    expect(probe.resolveSeen.length).toBeGreaterThanOrEqual(2);
    expect(resolveReads()).toBeGreaterThanOrEqual(1);
    expect(resolveReads()).toBeLessThan(probe.resolveSeen.length);
    expect(resolveReads()).toBeLessThanOrEqual(probe.assembled.length);
  });

  it('capb_worker_compaction_really_advances_watermark_with_summary:真 worker 轮对满足默认触发条件(行龄 > 365 天)的历史数据真推进:advanced、水位线推进、月度汇总落盘、被压缩行离开审计文件', async () => {
    const e = await makeEd1World('capb-w-compact-');
    expect((await runRound(e, T1)).outcome).toBe('ok');
    // 历史终态记录(全部条目早于 T2 一年以上)+ 审计文件里与权威派生同形的旧行(行由生产的对账源派生,不手写)
    const r = rec('expired', {
      terminal_reason: 'auto_expired',
      transitions: [
        entry(1, 'proposed', '2025-06-01T00:00:00Z'),
        {
          dim: 'lifecycle',
          from: 'shadow',
          to: 'expired',
          at: '2025-06-05T00:00:00Z',
          reason: 'limit_reached',
          idem_key: '0000000000000002',
        },
      ],
    });
    await seedWorkerRecord(e, r);
    const derived = await createReconcileSource({
      records: { readAll: async () => ({ kind: 'ok' as const, value: [r] }) },
    }).derivedThrough('2025-12-31');
    expect(derived.length).toBeGreaterThanOrEqual(2);
    const auditPath = path.join(e.w.s.rsi, RSI_AUDIT_FILE);
    const existing = (await exists(auditPath)) ? await readText(auditPath) : '';
    await writeFile(
      e.w.s.f.fx,
      auditPath,
      `${derived.map((d) => canonicalJsonLine(d.row)).join('')}${existing}`,
      { mode: 0o600 },
    );
    probe.reset();
    expect((await runRound(e, T2)).outcome).toBe('ok');
    // 默认触发:今日 = 2026-11-10 → 目标 = 今日 − 365 天 = 2025-11-10
    expect(probe.compactResults.join(' | ')).toContain('advanced');
    const cmp = JSON.parse(await readText(path.join(e.w.s.rsi, RSI_AUDIT_COMPACTION_FILE))) as {
      gen: number;
      through: string;
      months: Record<string, { lines: number; deleted: number }>;
    };
    expect(cmp.through).toBe('2025-11-10');
    expect(cmp.gen).toBeGreaterThanOrEqual(1);
    expect(Object.values(cmp.months).reduce((n, m) => n + m.deleted, 0)).toBe(derived.length);
    expect(Object.values(cmp.months).reduce((n, m) => n + m.lines, 0)).toBe(derived.length);
    expect(Object.keys(cmp.months)).toEqual(['2025-06']);
    // 被压缩行已离开审计文件
    const left = (await readText(auditPath)).split('\n').filter((l) => l !== '');
    expect(left.some((l) => (JSON.parse(l) as { at: string }).at < '2025-12-31')).toBe(false);
    // 压缩前恢复(P1):该终态记录的墓碑已在账里
    const ledger = JSON.parse(await readText(path.join(e.w.s.rsi, 'effects.json'))) as {
      tombstones: { id: string }[];
    };
    expect(ledger.tombstones.map((t) => t.id)).toContain(r.id);
  });

  it('capb_worker_compaction_counts_derived_missing_from_authoritative_source:只存在于权威记录、文件里没有的旧行(CAP-AS 起 S1 的审计派生扫描会补它,所以这里注入「扫描对该键追加失败」)→ 汇总 derived_missing = 1(空源 / 假源得 0)', async () => {
    const e = await makeEd1World('capb-w-dmiss-');
    expect((await runRound(e, T1)).outcome).toBe('ok');
    const MID = '0000000000000003';
    const r = rec('expired', {
      terminal_reason: 'auto_expired',
      transitions: [
        entry(1, 'proposed', '2025-06-01T00:00:00Z'),
        // 终态之前的中间转移:不是创建行、不在回滚路径的审计补做范围(auditItemsOf 从终态条目起);CAP-AS 的派生扫描本会补它,下面注入追加失败使它在压缩时仍缺
        { ...entry(3, 'shadow', '2025-06-03T00:00:00Z'), idem_key: MID },
        {
          dim: 'lifecycle',
          from: 'shadow',
          to: 'expired',
          at: '2025-06-05T00:00:00Z',
          reason: 'limit_reached',
          idem_key: '0000000000000002',
        },
      ],
    });
    await seedWorkerRecord(e, r);
    const derived = await createReconcileSource({
      records: { readAll: async () => ({ kind: 'ok' as const, value: [r] }) },
    }).derivedThrough('2025-12-31');
    const missing = derived.filter((d) => d.idem_key === MID);
    expect(missing, '前置:权威源派生出了中间转移行').toHaveLength(1);
    const inFile = derived.filter((d) => d.idem_key !== MID);
    const auditPath = path.join(e.w.s.rsi, RSI_AUDIT_FILE);
    const existing = (await exists(auditPath)) ? await readText(auditPath) : '';
    await writeFile(
      e.w.s.f.fx,
      auditPath,
      `${inFile.map((d) => canonicalJsonLine(d.row)).join('')}${existing}`,
      { mode: 0o600 },
    );
    probe.reset();
    probe.failKeys.add(MID);
    expect((await runRound(e, T2)).outcome).toBe('ok');
    expect(probe.compactResults.join(' | ')).toContain('advanced');
    // 压缩源没有被包快照:一次推进压缩里 entries / batches / derived 三个读各自重读权威记录(≥ 3 次真读);包了快照只会有 1 次
    expect(Math.max(...probe.compactAuthReads)).toBeGreaterThanOrEqual(3);
    const cmp = JSON.parse(await readText(path.join(e.w.s.rsi, RSI_AUDIT_COMPACTION_FILE))) as {
      through: string;
      months: Record<string, { lines: number; deleted: number; derived_missing: number }>;
    };
    expect(cmp.through).toBe('2025-11-10');
    expect(cmp.months['2025-06']).toMatchObject({
      derived_missing: 1,
      deleted: inFile.length,
      lines: derived.length,
    });
    // 中间转移行没有被补写进文件(扫描的追加被注入失败挡住)
    const left = (await readText(auditPath)).split('\n').filter((l) => l !== '');
    expect(left.some((l) => (JSON.parse(l) as { idem_key?: string }).idem_key === MID)).toBe(false);
  });

  it('capb_worker_resolve_uses_pure_reader:worker 装配的 reconcile 读口是纯读:.git 权限被放宽时,第一次 resolve = store_io 且权限未被收紧(非纯读读口会就地收紧并读成功)', async () => {
    const e = await makeEd1World('capb-w-pure-');
    expect((await runRound(e, T1)).outcome).toBe('ok');
    const r = rec('expired', {
      terminal_reason: 'auto_expired',
      transitions: [
        entry(1, 'proposed', '2026-10-01T00:00:00Z'),
        {
          dim: 'lifecycle',
          from: 'shadow',
          to: 'expired',
          at: '2026-10-05T00:00:00Z',
          reason: 'limit_reached',
          idem_key: '0000000000000002',
        },
      ],
    });
    await seedWorkerRecord(e, r);
    await writeFile(
      e.w.s.f.fx,
      path.join(e.w.s.rsi, 'audit-compaction.json'),
      canonicalJson({ schema_version: 1, gen: 1, through: '2026-11-09', months: {} }),
      { mode: 0o600 },
    );
    const dotGit = path.join(repoDirOf(e), '.git');
    probe.reset();
    // 扰动与第一次 resolve 之间没有其它读:S1 先前的权威读(非纯读)已经做完,此刻放宽 .git,再看 resolve 怎么读
    let loosened = false;
    probe.resolveHooks.before = async (): Promise<void> => {
      if (loosened) return;
      loosened = true;
      // 写入闸在 KIT_REAL_HOME_OVERRIDE 生效时拒绝「仓库根在 HOME 之上」的 ctx:放宽权限的这一下临时摘掉覆盖(夹具层面的写;生产代码不受影响),随即还原
      vi.unstubAllEnvs();
      try {
        await chmod(e.w.s.f.fx, dotGit, 0o755);
      } finally {
        vi.stubEnv('KIT_REAL_HOME_OVERRIDE', e.home);
      }
    };
    let firstMode = -1;
    let first = true;
    probe.resolveHooks.after = async (): Promise<number> => {
      const mode = (await lstat(dotGit)).mode & 0o777;
      if (first) {
        first = false;
        firstMode = mode;
      }
      return mode;
    };
    const out = await runRound(e, T2);
    expect(probe.resolveSeen.length, `round=${out.outcome}`).toBeGreaterThanOrEqual(1);
    expect(probe.resolveSeen[0]?.outcome, probe.resolveSeen[0]?.note).toBe('err:store_io');
    expect(probe.resolveSeen[0]?.after).toBe(0o755);
    expect(firstMode).toBe(0o755);
  });
});
