/**
 * CAP-GS A(0→1 前置 P3;契约 W0-48 占位号):`growth_storage_guard` 的存储余量读口与判定。
 *
 *  - 纯判定 `storageGuardVerdict`:账 3 项计数 + 账字节 + 审计行数,**达到**软线(硬线 × 0.9)即 `store_full`;`applied` 不计;非法输入抛错(不当 0);
 *  - 读口 `makeStorageHeadroomReader`:账字节取规范化 UTF-8 字节数(与 `commitLedger` 的硬线同口径),审计行数取 `loadAuditState`;读不出一律抛,不返回「空」;
 *  - 装配 `productionStorageGuard`:读失败 = `store_unreadable`(失锁类原样上抛),超线 = `store_full`;
 *  - 守卫只被 G5 barrier 消费(静态:`src/**` 里只有 `assemble-growth.ts` 引用读口,且顺序在 `productionStoreBarrier` 之后)。
 * 期望的软线数值由本文件自己手写(不从被测的函数派生)。
 */
import * as path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  EMPTY_EFFECTS_LEDGER,
  RSI_STORE_SOFT_RATIO,
  type RsiEffectsLedger,
} from '../../../src/contracts/rsi-store.js';
import { readDir, readTextSync } from '../../../src/io/read-fs.js';
import { productionStorageGuard } from '../../../src/rsi/assemble-growth.js';
import { RsiLockError } from '../../../src/rsi/lock-error.js';
import { encodeLedger } from '../../../src/rsi/store/backend.js';
import {
  STORAGE_DIMS,
  makeStorageHeadroomReader,
  measureStorage,
  storageGuardVerdict,
  storageSoftLine,
  type StorageDim,
  type StorageUse,
} from '../../../src/rsi/store/headroom.js';
import { ROOT } from '../closure-util.js';
import {
  FILES,
  hex16,
  jsonLine,
  makeWorld,
  seed,
  trow,
  type FsKind,
} from '../store/store-fixture.js';

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------
const AT = '2026-11-01T00:00:00.000Z';
const hex12 = (n: number): string => n.toString(16).padStart(12, '0');
const ZERO: StorageUse = {
  blacklist: 0,
  tombstones: 0,
  cooldowns: 0,
  effects_bytes: 0,
  audit_rows: 0,
};
/** 手写的软线(硬线 × 0.9):blacklist 1000 / tombstones 5000 / cooldowns 2000 / 账 8 MiB / 审计 20000 行 */
const SOFT: Readonly<Record<StorageDim, number>> = {
  blacklist: 900,
  tombstones: 4500,
  cooldowns: 1800,
  effects_bytes: 7549747.2,
  audit_rows: 18000,
};
/** 「刚好达到软线」的最小整数用量(字节维度:7549747.2 取上整) */
const AT_SOFT: Readonly<Record<StorageDim, number>> = {
  blacklist: 900,
  tombstones: 4500,
  cooldowns: 1800,
  effects_bytes: 7549748,
  audit_rows: 18000,
};

/** 手写的硬线 */
const HARD: Readonly<Record<StorageDim, number>> = {
  blacklist: 1000,
  tombstones: 5000,
  cooldowns: 2000,
  effects_bytes: 8 * 1024 * 1024,
  audit_rows: 20000,
};

const tombs = (n: number): RsiEffectsLedger['tombstones'] =>
  Array.from({ length: n }, (_, i) => ({
    id: `ra_${hex12(i)}`,
    terminal: 'rejected' as const,
    reason: 'vetoed' as const,
    at: AT,
  }));
const cools = (
  n: number,
  cluster = (i: number): string => `c${i}`,
): RsiEffectsLedger['cooldowns'] =>
  Array.from({ length: n }, (_, i) => ({
    cluster_id: cluster(i),
    kind: 'expired' as const,
    days: 7,
    at: AT,
  }));
const blacks = (n: number): RsiEffectsLedger['blacklist'] =>
  Array.from({ length: n }, (_, i) => ({
    candidate_id: `ra_${hex12(i)}`,
    content_sha256: 'a'.repeat(64),
    fp_hmac: hex16(i),
    near_fp: [],
    at: AT,
    vetoed_gen: 1,
  }));
const applieds = (n: number): RsiEffectsLedger['applied'] =>
  Array.from({ length: n }, (_, i) => ({
    key: `k${i}`,
    event_at: AT,
    batch_sha256: 'b'.repeat(64),
  }));
const ledgerOf = (o: Partial<Omit<RsiEffectsLedger, 'schema_version'>> = {}): RsiEffectsLedger => ({
  schema_version: 1,
  gen: 1,
  blacklist: [],
  tombstones: [],
  cooldowns: [],
  applied: [],
  ...o,
});
const auditText = (n: number): string =>
  Array.from({ length: n }, (_, i) => jsonLine(trow(hex16(i + 0x100000)))).join('');

// ---------------------------------------------------------------------------
// 纯判定
// ---------------------------------------------------------------------------
describe('CAP-GS A:storageGuardVerdict(纯判定)', () => {
  it('soft_line_values_pinned:软线 = 硬线 × RSI_STORE_SOFT_RATIO,数值与手写字面量一致;维度全集与顺序钉住', () => {
    expect(RSI_STORE_SOFT_RATIO).toBe(0.9);
    expect([...STORAGE_DIMS]).toEqual([
      'blacklist',
      'tombstones',
      'cooldowns',
      'effects_bytes',
      'audit_rows',
    ]);
    for (const d of STORAGE_DIMS) expect(storageSoftLine(d), d).toBe(SOFT[d]);
  });

  it.each(STORAGE_DIMS)(
    'boundary_at_soft_line:%s 低一格放行、达到软线即拒绝(dims 恰为该维度)',
    (dim) => {
      expect(storageGuardVerdict(ZERO)).toEqual({ ok: true });
      expect(storageGuardVerdict({ ...ZERO, [dim]: AT_SOFT[dim] - 1 }), '软线下一格').toEqual({
        ok: true,
      });
      expect(storageGuardVerdict({ ...ZERO, [dim]: AT_SOFT[dim] }), '刚好达到软线').toEqual({
        ok: false,
        code: 'store_full',
        dims: [dim],
      });
    },
  );

  it('hard_line_also_blocked:到硬线(含更高的脏值)同样拒绝;不会因「已满」反而放行', () => {
    for (const d of STORAGE_DIMS) {
      expect(storageGuardVerdict({ ...ZERO, [d]: HARD[d] }), d).toMatchObject({ ok: false });
      expect(storageGuardVerdict({ ...ZERO, [d]: HARD[d] + 1 }), `${d}+1`).toMatchObject({
        ok: false,
      });
    }
  });

  it('multi_dim_lists_all_in_dim_order:多维同时超线 → dims 全列,顺序 = STORAGE_DIMS', () => {
    expect(
      storageGuardVerdict({ ...ZERO, audit_rows: 18000, tombstones: 4500, blacklist: 10 }),
    ).toEqual({ ok: false, code: 'store_full', dims: ['tombstones', 'audit_rows'] });
  });

  it.each([
    ['NaN', { ...ZERO, tombstones: Number.NaN }],
    ['Infinity', { ...ZERO, tombstones: Number.POSITIVE_INFINITY }],
    ['负数', { ...ZERO, blacklist: -1 }],
    ['小数', { ...ZERO, cooldowns: 1.5 }],
    ['数字串', { ...ZERO, audit_rows: '5' }],
    ['缺维度', { blacklist: 0, tombstones: 0, cooldowns: 0, effects_bytes: 0 }],
    ['多余键(applied)', { ...ZERO, applied: 0 }],
    ['null', null],
    ['数组', []],
    ['字符串', 'full'],
  ])('invalid_use_throws_not_zero:非法用量(%s)抛错,不当 0 放行', (_n, bad) => {
    expect(() => storageGuardVerdict(bad)).toThrow(/^storage_use_invalid/);
  });

  it('returned_use_is_not_reread:校验通过后不重读同一个对象(getter 第二次读到的值不影响结论)', () => {
    let reads = 0;
    const evil = {
      ...ZERO,
      get tombstones(): number {
        reads += 1;
        return reads === 1 ? 0 : 99999;
      },
    };
    expect(storageGuardVerdict(evil)).toEqual({ ok: true });
    expect(reads).toBe(1);
  });
});

describe('CAP-GS A:measureStorage', () => {
  it('measure_counts_and_utf8_bytes:账 3 项计数 + 规范化 UTF-8 字节(非 ASCII 的字节数大于字符数);applied 不进用量', () => {
    const l = ledgerOf({
      blacklist: blacks(3),
      tombstones: tombs(5),
      cooldowns: cools(2, (i) => `集群${i}`),
      applied: applieds(40),
    });
    const use = measureStorage(l, 7);
    const text = encodeLedger(l);
    expect(use).toEqual({
      blacklist: 3,
      tombstones: 5,
      cooldowns: 2,
      effects_bytes: Buffer.byteLength(text, 'utf8'),
      audit_rows: 7,
    });
    expect(Buffer.byteLength(text, 'utf8')).toBeGreaterThan(text.length);
    expect(Object.keys(use).sort()).toEqual([...STORAGE_DIMS].sort());
  });

  it('applied_does_not_count:applied 20000(硬线)不触发守卫', () => {
    const use = measureStorage(ledgerOf({ applied: applieds(20000) }), 0);
    expect(use.blacklist + use.tombstones + use.cooldowns).toBe(0);
    expect(storageGuardVerdict(use)).toEqual({ ok: true });
  });
});

// ---------------------------------------------------------------------------
// 读口
// ---------------------------------------------------------------------------
describe.each<FsKind>(['mem', 'real'])('CAP-GS A:读口 makeStorageHeadroomReader(%s)', (kind) => {
  const readerOf = (w: Awaited<ReturnType<typeof makeWorld>>) =>
    makeStorageHeadroomReader({ fs: w.fs, clock: () => new Date(w.clock.iso) });

  it('reader_missing_files_are_zero:账与审计都缺失 = 全 0(虚拟空账,合法)', async () => {
    const w = await makeWorld(kind);
    expect(await readerOf(w).read()).toEqual({
      ...ZERO,
      effects_bytes: Buffer.byteLength(encodeLedger(EMPTY_EFFECTS_LEDGER), 'utf8'),
    });
  });

  it('reader_counts_match_files:账字节 = 文件字节;计数与审计行数 = 播种值', async () => {
    const w = await makeWorld(kind);
    const l = ledgerOf({ tombstones: tombs(12), cooldowns: cools(3), blacklist: blacks(2) });
    await seed(w, FILES.effects, encodeLedger(l));
    await seed(w, FILES.audit, auditText(6));
    const use = await readerOf(w).read();
    expect(use).toEqual({
      blacklist: 2,
      tombstones: 12,
      cooldowns: 3,
      effects_bytes: (await w.bytes(FILES.effects))?.length,
      audit_rows: 6,
    });
  });

  it('reader_throws_on_unreadable:账或审计读不出 → 抛(不返回空冒充余量充足)', async () => {
    const w = await makeWorld(kind);
    await seed(w, FILES.audit, 'not json\n');
    await expect(readerOf(w).read()).rejects.toMatchObject({ code: 'audit_bad_line' });
    await seed(w, FILES.audit, '');
    await seed(w, FILES.effects, '{ not a ledger');
    await expect(readerOf(w).read()).rejects.toMatchObject({ code: 'state_invalid' });
  });
});

// ---------------------------------------------------------------------------
// 装配组合 productionStorageGuard
// ---------------------------------------------------------------------------
describe.each<FsKind>(['mem', 'real'])('CAP-GS A:productionStorageGuard(装配组合;%s)', (kind) => {
  const run = (w: Awaited<ReturnType<typeof makeWorld>>) =>
    productionStorageGuard({ fs: w.fs, clock: () => new Date(w.clock.iso) });

  it('guard_blocks_at_soft_and_releases_after_reduction:墓碑 4500 → store_full;减到 4499 → 放行(同世界只改一个变量)', async () => {
    const w = await makeWorld(kind);
    expect(await run(w), '对照:空世界').toEqual({ ok: true });
    await seed(w, FILES.effects, encodeLedger(ledgerOf({ tombstones: tombs(4500) })));
    expect(await run(w)).toEqual({ ok: false, code: 'store_full' });
    await seed(w, FILES.effects, encodeLedger(ledgerOf({ tombstones: tombs(4499) })));
    expect(await run(w), '撤回后').toEqual({ ok: true });
  });

  it('guard_blocks_on_audit_rows:审计 18000 行 → store_full;17999 → 放行', async () => {
    const w = await makeWorld('mem');
    await seed(w, FILES.audit, auditText(17999));
    expect(await run(w)).toEqual({ ok: true });
    await seed(w, FILES.audit, auditText(18000));
    expect(await run(w)).toEqual({ ok: false, code: 'store_full' });
  });

  it('guard_unreadable_before_full:审计坏行 + 账同时超线 → store_unreadable(读失败先于余量结论)', async () => {
    const w = await makeWorld(kind);
    await seed(w, FILES.effects, encodeLedger(ledgerOf({ tombstones: tombs(4500) })));
    await seed(w, FILES.audit, 'not json\n');
    expect(await run(w)).toEqual({ ok: false, code: 'store_unreadable' });
  });

  it('guard_lock_lost_rethrown:失锁类错误原样上抛(不是读失败)', async () => {
    const w = await makeWorld(kind);
    const fs = {
      ...w.fs,
      read: async (): Promise<never> => {
        throw new RsiLockError('lock_lost');
      },
    };
    await expect(
      productionStorageGuard({ fs, clock: () => new Date(w.clock.iso) }),
    ).rejects.toBeInstanceOf(RsiLockError);
  });
});

// ---------------------------------------------------------------------------
// 静态:守卫只接在 G5 barrier 上
// ---------------------------------------------------------------------------
const parse = (file: string, text: string): ts.SourceFile =>
  ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

async function walkTs(dir: string, out: string[] = []): Promise<string[]> {
  for (const e of await readDir(dir)) {
    const p = path.join(dir, e.name);
    if (e.isDirectory) await walkTs(p, out);
    else if (e.isFile && p.endsWith('.ts')) out.push(p);
  }
  return out;
}
const rel = (abs: string): string => path.relative(ROOT, abs).split(path.sep).join('/');

/** 引用 `store/headroom.js` 的文件(import / export-from / 动态 import 的字面量说明符) */
export function headroomImporters(file: string, text: string): string[] {
  const sf = parse(file, text);
  const hits: string[] = [];
  const visit = (n: ts.Node): void => {
    if (
      (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) &&
      n.moduleSpecifier !== undefined &&
      ts.isStringLiteral(n.moduleSpecifier) &&
      /(^|\/)headroom\.js$/.test(n.moduleSpecifier.text)
    ) {
      hits.push(file);
    }
    if (
      ts.isCallExpression(n) &&
      n.expression.kind === ts.SyntaxKind.ImportKeyword &&
      n.arguments[0] !== undefined &&
      ts.isStringLiteral(n.arguments[0]) &&
      /(^|\/)headroom\.js$/.test(n.arguments[0].text)
    ) {
      hits.push(file);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return hits;
}

/**
 * barrier 属性里的调用顺序问题:必须先调 `productionStoreBarrier`(可读性),再调 `productionStorageGuard`(余量);
 * 余量的结果必须被返回(不能算了不用)。
 */
export function barrierOrderProblems(file: string, text: string): string[] {
  const sf = parse(file, text);
  const out: string[] = [];
  let found = false;
  const visit = (n: ts.Node): void => {
    if (
      ts.isPropertyAssignment(n) &&
      ts.isIdentifier(n.name) &&
      n.name.text === 'barrier' &&
      (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))
    ) {
      found = true;
      const calls: { name: string; pos: number; inReturn: boolean }[] = [];
      const inner = (m: ts.Node, inReturn: boolean): void => {
        if (ts.isCallExpression(m) && ts.isIdentifier(m.expression)) {
          calls.push({ name: m.expression.text, pos: m.getStart(sf), inReturn });
        }
        const next = ts.isReturnStatement(m) ? true : inReturn;
        ts.forEachChild(m, (c) => inner(c, next));
      };
      inner(n.initializer, false);
      const a = calls.find((c) => c.name === 'productionStoreBarrier');
      const b = calls.find((c) => c.name === 'productionStorageGuard');
      if (a === undefined) out.push('missing_readable_barrier');
      if (b === undefined) out.push('missing_storage_guard');
      if (a !== undefined && b !== undefined && a.pos > b.pos) out.push('guard_before_readable');
      if (b !== undefined && !b.inReturn) out.push('guard_result_not_returned');
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  if (!found) out.push('no_barrier_property');
  return out;
}

describe('CAP-GS A:守卫只接在 G5 barrier 上(静态)', () => {
  it('headroom_only_consumed_by_growth_assembly:src/** 里只有 assemble-growth.ts 引用读口(保护写 / 压缩 / 终态效果 / 命令路不读余量)', async () => {
    const files = await walkTs(path.join(ROOT, 'src'));
    expect(files.length).toBeGreaterThan(100);
    const hits = files.flatMap((f) => headroomImporters(rel(f), readTextSync(f)));
    expect(hits.sort()).toEqual(['src/rsi/assemble-growth.ts']);
  });

  it('headroom_importer_checker_negative:别的文件引用(import / export-from / 动态 import)都被报出;无关说明符不报', () => {
    expect(headroomImporters('a.ts', "import { x } from './store/headroom.js';")).toEqual(['a.ts']);
    expect(headroomImporters('a.ts', "export { x } from '../store/headroom.js';")).toEqual([
      'a.ts',
    ]);
    expect(headroomImporters('a.ts', "const m = await import('./headroom.js');")).toEqual(['a.ts']);
    expect(headroomImporters('a.ts', "import { x } from './store/other.js';")).toEqual([]);
  });

  it('barrier_order_real_source:assemble-growth.ts 的 barrier 先可读性后余量,且返回余量结果', () => {
    const f = path.join(ROOT, 'src/rsi/assemble-growth.ts');
    expect(barrierOrderProblems('assemble-growth.ts', readTextSync(f))).toEqual([]);
  });

  it('barrier_order_checker_negative:去掉守卫 / 顺序颠倒 / 算了不返回 / 没有 barrier 属性,各自被报出', () => {
    const mk = (body: string): string => `const r = { barrier: async () => { ${body} } };`;
    expect(
      barrierOrderProblems(
        'x.ts',
        mk(
          'const a = await productionStoreBarrier(d); if (!a.ok) return a; return productionStorageGuard(d);',
        ),
      ),
    ).toEqual([]);
    expect(barrierOrderProblems('x.ts', mk('return productionStoreBarrier(d);'))).toEqual([
      'missing_storage_guard',
    ]);
    expect(
      barrierOrderProblems(
        'x.ts',
        mk('const g = await productionStorageGuard(d); return productionStoreBarrier(d);'),
      ),
    ).toEqual(['guard_before_readable', 'guard_result_not_returned']);
    expect(
      barrierOrderProblems(
        'x.ts',
        mk('const a = await productionStoreBarrier(d); await productionStorageGuard(d); return a;'),
      ),
    ).toEqual(['guard_result_not_returned']);
    expect(barrierOrderProblems('x.ts', 'const r = { other: 1 };')).toEqual([
      'no_barrier_property',
    ]);
  });
});
