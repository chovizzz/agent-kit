/**
 * D3c:FactsProvider 的生产读适配器与组合工厂。
 *  - `makeHeadAtomReader`(经受限只读 git 端口 `RecordedReadPort` 的假件,同一份契约:`missing` / `unreadable`):三态映射——不存在 → null,读失败 → 抛(绝不当成 null / 空文本);
 *  - `makeTaintInputsReader`(窄化 `TaintFactsPort`):`missing` / `unreadable` / `invalid` 一律抛,不当成 clean / 不在场;
 *  - `makeProductionFactsProvider`:契约套件(与假件、`makeFactsProvider` 同跑)+ 每次调用按能力快照给近似匹配(ready 才给;`near_fp = []` 旧项恒只精确)+ 阈值构造时校验 +
 *    `hold_facts_legacy_budget_unavailable_logged_not_denying`(记 `triggers_partial`,日志失败不影响返回)。
 * 未真机演练:`makeHeadAtomReader` 对真 git(`makeGitReadonly`)的集成未在本块跑(`git-readonly.test.ts` 已覆盖该适配器自身);见交付说明。
 */
import { describe, expect, it } from 'vitest';
import type { PersonalLifecycleRecord } from '../../../src/contracts/rsi-personal.js';
import type { RsiBlacklistItem, RsiEffectsLedger } from '../../../src/contracts/rsi-store.js';
import { RsiLockError } from '../../../src/rsi/lock-error.js';
import {
  HeadAtomReadError,
  makeHeadAtomReader,
} from '../../../src/rsi/personal/facts/head-atom-reader.js';
import { makeProductionFactsProvider } from '../../../src/rsi/personal/facts/production-facts.js';
import {
  TaintInputsError,
  makeTaintInputsReader,
} from '../../../src/rsi/personal/facts/taint-inputs-reader.js';
import type { FpKeyPort, NearAlgo } from '../../../src/rsi/personal/fp/fp-ports.js';
import {
  makeNearFpProducer,
  makeNearHasher,
  nearSketch,
} from '../../../src/rsi/personal/fp/near-algo.js';
import {
  makeNearFpCapabilitySource,
  type NearFpCapabilitySource,
} from '../../../src/rsi/personal/fp/near-capability.js';
import type {
  RecordedRead,
  RecordedReadPort,
  RecordedTreeEntry,
} from '../../../src/rsi/personal/read/recorded-port.js';
import type {
  PurgeJournalFacts,
  RunTaintState,
} from '../../../src/rsi/personal/steps/steps-types.js';
import { BODY, NOW } from '../personal/w3-fixture.js';
import { TEST_KEY } from '../d1a/d1a-fixture.js';
import { runFactsContract } from '../d1a/facts-contract.js';
import { fingerprintOf, makeWorld, readersOf } from '../d1a/facts-world.js';

const HEAD = 'a'.repeat(40);
const headJson = (o: Record<string, unknown> = {}): string =>
  JSON.stringify({ schema_version: 1, head: HEAD, owner_repo_fp: '0123456789abcdef', ...o });
const rejects = async (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => undefined,
    (e: unknown) => e,
  );

// ---------------------------------------------------------------------------
// HeadAtomReader
// ---------------------------------------------------------------------------
interface Git {
  commit: RecordedRead<{ oid: string }>;
  tree: RecordedRead<readonly RecordedTreeEntry[]>;
  blob: RecordedRead<string>;
}
type HeadRead = { kind: 'ok'; text: string } | { kind: 'absent' } | { kind: 'unreadable' };
function headWorld(over: Partial<Git> = {}, head: HeadRead = { kind: 'ok', text: headJson() }) {
  const w = makeWorld();
  const rel = w.rec.target_paths[0] as string;
  const g: Git = {
    commit: { kind: 'ok', value: { oid: HEAD } },
    tree: {
      kind: 'ok',
      value: [
        { path: 'lifecycle/x.json', oid: 'b'.repeat(40), mode: '100644' },
        { path: rel, oid: 'c'.repeat(40), mode: '100644' },
      ],
    },
    blob: { kind: 'ok', value: w.headText as string },
    ...over,
  };
  const calls: string[] = [];
  const recorded: RecordedReadPort = {
    readCommit: async (oid) => {
      calls.push(`commit:${oid}`);
      return g.commit;
    },
    listTree: async (oid) => {
      calls.push(`tree:${oid}`);
      return g.tree;
    },
    readBlob: async (oid) => {
      calls.push(`blob:${oid}`);
      return g.blob;
    },
  };
  const reader = makeHeadAtomReader({ home: { head: async () => head }, recorded });
  return { w, rec: w.rec as PersonalLifecycleRecord, calls, reader, rel };
}
describe('HeadAtomReader(经受限只读 git 端口)', () => {
  it('成功:head.json → readCommit → listTree → readBlob(取 target_paths[0] 对应条目的 oid);返回 blob 全文', async () => {
    const h = headWorld();
    expect(await h.reader.read(h.rec)).toBe(h.w.headText);
    expect(h.calls).toEqual([`commit:${HEAD}`, `tree:${HEAD}`, `blob:${'c'.repeat(40)}`]);
  });

  it('head.json 不存在(私有仓库从未建过)→ null,且不触碰 git', async () => {
    const h = headWorld({}, { kind: 'absent' });
    expect(await h.reader.read(h.rec)).toBeNull();
    expect(h.calls).toEqual([]);
  });

  it('树里没有该路径 → null;条目是符号链接 / 子模块 → null(不读 blob);可执行位文件照常读', async () => {
    const w = makeWorld();
    const rel = w.rec.target_paths[0] as string;
    const none = headWorld({ tree: { kind: 'ok', value: [] } });
    expect(await none.reader.read(none.rec)).toBeNull();
    for (const mode of ['120000', '160000']) {
      const h = headWorld({
        tree: { kind: 'ok', value: [{ path: rel, oid: 'c'.repeat(40), mode }] },
      });
      expect(await h.reader.read(h.rec)).toBeNull();
      expect(h.calls.some((c) => c.startsWith('blob:'))).toBe(false);
    }
    const x = headWorld({
      tree: { kind: 'ok', value: [{ path: rel, oid: 'c'.repeat(40), mode: '100755' }] },
    });
    expect(await x.reader.read(x.rec)).toBe(x.w.headText);
  });

  it.each([
    ['head.json 读不出', {}, { kind: 'unreadable' } as const],
    ['head.json 不是 JSON', {}, { kind: 'ok', text: 'nope' } as const],
    ['head.json 多余键(strict)', {}, { kind: 'ok', text: headJson({ extra: 1 }) } as const],
    [
      'head.json 的 head 不是 40 位十六进制',
      {},
      { kind: 'ok', text: headJson({ head: 'zz' }) } as const,
    ],
    ['提交对象消失(missing → retry)', { commit: { kind: 'missing' } } as Partial<Git>, undefined],
    ['提交读失败', { commit: { kind: 'unreadable', why: 'timeout' } } as Partial<Git>, undefined],
    ['树消失', { tree: { kind: 'missing' } } as Partial<Git>, undefined],
    ['树读失败', { tree: { kind: 'unreadable', why: 'nonzero_exit' } } as Partial<Git>, undefined],
    ['blob 消失', { blob: { kind: 'missing' } } as Partial<Git>, undefined],
    [
      'blob 读失败',
      { blob: { kind: 'unreadable', why: 'output_limit' } } as Partial<Git>,
      undefined,
    ],
  ])('%s → 抛 HeadAtomReadError(绝不当成 null / 空文本)', async (_n, over, head) => {
    const h = headWorld(over, head);
    const e = await rejects(h.reader.read(h.rec));
    expect(e).toBeInstanceOf(HeadAtomReadError);
  });

  it('记录没有 target_paths[0] → 抛(不猜路径)', async () => {
    const h = headWorld();
    const bad = { ...h.rec, target_paths: [] } as unknown as PersonalLifecycleRecord;
    expect(await rejects(h.reader.read(bad))).toBeInstanceOf(HeadAtomReadError);
  });
});

// ---------------------------------------------------------------------------
// TaintInputsReader
// ---------------------------------------------------------------------------
describe('TaintInputsReader(窄化 TaintFactsPort)', () => {
  const port = (run: RunTaintState, journal: PurgeJournalFacts) => ({
    runState: async () => run,
    journal: async () => journal,
  });
  it('runTainted:tainted → true;clean → false;missing / unreadable → 抛(不当成 clean)', async () => {
    expect(await makeTaintInputsReader(port('tainted', { kind: 'absent' })).runTainted('r')).toBe(
      true,
    );
    expect(await makeTaintInputsReader(port('clean', { kind: 'absent' })).runTainted('r')).toBe(
      false,
    );
    for (const s of ['missing', 'unreadable'] as const) {
      const e = await rejects(makeTaintInputsReader(port(s, { kind: 'absent' })).runTainted('r'));
      expect(e).toBeInstanceOf(TaintInputsError);
    }
  });
  it('purgeJournalPresent:ok(含 runs)→ true;absent → false;invalid / unreadable → 抛(状态不明 ≠ 不在场)', async () => {
    expect(
      await makeTaintInputsReader(
        port('clean', { kind: 'ok', runs: ['r1'] }),
      ).purgeJournalPresent(),
    ).toBe(true);
    expect(
      await makeTaintInputsReader(port('clean', { kind: 'absent' })).purgeJournalPresent(),
    ).toBe(false);
    for (const k of ['invalid', 'unreadable'] as const) {
      const e = await rejects(
        makeTaintInputsReader(port('clean', { kind: k })).purgeJournalPresent(),
      );
      expect(e).toBeInstanceOf(TaintInputsError);
    }
  });
  it('端口抛错原样传播(含 RsiLockError)', async () => {
    const lock = new RsiLockError('lock_lost');
    const r = makeTaintInputsReader({
      runState: async () => {
        throw lock;
      },
      journal: async () => ({ kind: 'absent' }),
    });
    expect(await rejects(r.runTainted('r'))).toBe(lock);
  });
});

// ---------------------------------------------------------------------------
// makeProductionFactsProvider
// ---------------------------------------------------------------------------
runFactsContract('生产组合工厂(makeProductionFactsProvider over 内存读端口)', (w, f) =>
  makeProductionFactsProvider({
    readers: readersOf(w, f),
    fingerprint: fingerprintOf,
    now: () => NOW,
  }),
);

const ledgerWith = (over: Partial<RsiEffectsLedger>): RsiEffectsLedger => ({
  schema_version: 1,
  gen: 1,
  blacklist: [],
  tombstones: [],
  cooldowns: [],
  applied: [],
  ...over,
});
const item = (o: Partial<RsiBlacklistItem> = {}): RsiBlacklistItem => ({
  candidate_id: `ra_${'1'.repeat(12)}`,
  content_sha256: '1'.repeat(64),
  fp_hmac: '1'.repeat(16),
  near_fp: [],
  at: '2026-11-01T00:00:00Z',
  vetoed_gen: 1,
  ...o,
});

function capSource(frozen: boolean, reads: { n: number }, throws = false): NearFpCapabilitySource {
  const fpKey: FpKeyPort = {
    read: async () => {
      reads.n++;
      return { kind: 'ok', key: Uint8Array.from(TEST_KEY) };
    },
    ensure: async () => 'exists',
  };
  const base = makeNearFpCapabilitySource({
    producer: makeNearFpProducer(TEST_KEY),
    fpKey,
    algo: { version: 'rsi-near-v1', frozen, threshold: 0.5 } as NearAlgo,
  });
  return throws
    ? {
        snapshot: async () => {
          throw new Error('snapshot boom');
        },
      }
    : base;
}

describe('生产组合工厂:近似匹配按能力快照', () => {
  const vetoedText = `${BODY.do}\n${BODY.why}`;
  const nearItem = item({
    near_fp: nearSketch(TEST_KEY, vetoedText),
    fp_hmac: '2'.repeat(16),
    content_sha256: '2'.repeat(64),
  });
  const mk = (
    w: ReturnType<typeof makeWorld>,
    near?: { capability: NearFpCapabilitySource; threshold?: number },
  ) =>
    makeProductionFactsProvider({
      readers: readersOf(w),
      fingerprint: fingerprintOf,
      now: () => NOW,
      ...(near !== undefined
        ? {
            near: {
              capability: near.capability,
              hasher: makeNearHasher(TEST_KEY),
              ...(near.threshold !== undefined ? { threshold: near.threshold } : {}),
            },
          }
        : {}),
    });

  it('能力 ready:近似项命中(blacklisted = true);对照:不装配 near / 能力 algo_unfrozen / 快照读失败 → 只精确(false)', async () => {
    const w = makeWorld();
    w.ledger = ledgerWith({ blacklist: [nearItem] });
    const reads = { n: 0 };
    expect(
      (await mk(w, { capability: capSource(true, reads) }).promoteFacts(w.rec, w.wc))?.blacklisted,
    ).toBe(true);
    expect((await mk(w).promoteFacts(w.rec, w.wc))?.blacklisted).toBe(false);
    expect(
      (await mk(w, { capability: capSource(false, reads) }).promoteFacts(w.rec, w.wc))?.blacklisted,
    ).toBe(false);
    expect(
      (await mk(w, { capability: capSource(true, reads, true) }).promoteFacts(w.rec, w.wc))
        ?.blacklisted,
    ).toBe(false);
  });

  it('near_fp = [] 的旧项:能力 ready 时也只精确匹配(不当作近似保护);精确指纹命中照常', async () => {
    const w = makeWorld();
    const legacy = item({ near_fp: [], fp_hmac: '3'.repeat(16), content_sha256: '3'.repeat(64) });
    w.ledger = ledgerWith({ blacklist: [legacy] });
    const reads = { n: 0 };
    expect(
      (await mk(w, { capability: capSource(true, reads) }).promoteFacts(w.rec, w.wc))?.blacklisted,
    ).toBe(false);
    w.ledger = ledgerWith({ blacklist: [{ ...legacy, fp_hmac: w.rec.fp_hmac }] });
    expect(
      (await mk(w, { capability: capSource(true, reads) }).promoteFacts(w.rec, w.wc))?.blacklisted,
    ).toBe(true);
  });

  it('每次调用恰取一次能力快照(读 key 一次);gateFacts / promoteFacts 各自一次', async () => {
    const w = makeWorld();
    const reads = { n: 0 };
    const p = mk(w, { capability: capSource(true, reads) });
    await p.gateFacts(w.rec, w.wc);
    expect(reads.n).toBe(1);
    await p.promoteFacts(w.rec, w.wc);
    expect(reads.n).toBe(2);
  });

  it('能力快照抛 RsiLockError 原样传播(不吞成「只精确」)', async () => {
    const w = makeWorld();
    const lock = new RsiLockError('lock_lost');
    const p = mk(w, {
      capability: {
        snapshot: async () => {
          throw lock;
        },
      },
    });
    expect(await rejects(p.promoteFacts(w.rec, w.wc))).toBe(lock);
  });

  it('阈值不合法(0 / NaN / 1.5)→ 构造时抛 RangeError;0.5 与缺省(= NEAR_ALGO.threshold)通过', () => {
    const w = makeWorld();
    const reads = { n: 0 };
    for (const t of [0, Number.NaN, 1.5]) {
      expect(() => mk(w, { capability: capSource(true, reads), threshold: t })).toThrowError(
        new RangeError('near_fp threshold must be a finite number in (0, 1]'),
      );
    }
    expect(() => mk(w, { capability: capSource(true, reads), threshold: 0.5 })).not.toThrow();
    expect(() => mk(w, { capability: capSource(true, reads) })).not.toThrow();
  });
});

describe('holdFacts:hold_facts_legacy_budget_unavailable_logged_not_denying', () => {
  it('恒两码 unavailable;每次调用记一笔 triggers_partial;日志端口抛错不影响返回', () => {
    const w = makeWorld();
    const logged: (readonly string[])[] = [];
    const p = makeProductionFactsProvider({
      readers: readersOf(w),
      fingerprint: fingerprintOf,
      now: () => NOW,
      onTriggersPartial: (c) => void logged.push(c),
    });
    expect(p.holdFacts()).toEqual({
      budget_high_legacy: 'unavailable',
      cost_high_legacy: 'unavailable',
    });
    expect(p.holdFacts()).toEqual({
      budget_high_legacy: 'unavailable',
      cost_high_legacy: 'unavailable',
    });
    expect(logged).toEqual([
      ['budget_high_legacy', 'cost_high_legacy'],
      ['budget_high_legacy', 'cost_high_legacy'],
    ]);
    const q = makeProductionFactsProvider({
      readers: readersOf(w),
      fingerprint: fingerprintOf,
      now: () => NOW,
      onTriggersPartial: () => {
        throw new Error('log down');
      },
    });
    expect(q.holdFacts()).toEqual({
      budget_high_legacy: 'unavailable',
      cost_high_legacy: 'unavailable',
    });
  });
});
