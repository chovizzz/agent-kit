/**
 * KW6 §20.2 发布协议一致性套件(单一来源)。后端只提供 harness:建空存储、建发布者与读者、按命名点注入、
 * 直接读写原始存储、声明提交策略。期望结果全部在本文件里推出,harness 不得模拟结果、跳过或改写用例。
 * 判定用的序比较是本文件自己的 `newer`,不复用被测的 `staleCheck`。
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { PublishOutcome, ReleaseReader } from '../../src/publish/types.js';
import { canonicalJson, sha256Hex } from '../../src/util/hash.js';
import { holds } from '../helpers/prop.js';
import { FM08_RUNS, FROZEN } from './conformance.frozen.js';
import type { Point, Strategy } from './conformance.frozen.js';

export type Spec = { gen: number; rev: number; id?: string; salt?: string };
export type ProcOpts = {
  pid: number;
  /** 到达该点时执行一次(另一发布者插进来、篡改现场)。`k`:mid_upload 的第几个文件。 */
  at?: { point: Point; k?: number; run: () => Promise<void> };
  /** 到达该点时「杀进程」:之后本进程的一切存储操作失败。 */
  crash?: { point: Point; k?: number };
  failClose?: boolean;
};
export type Proc = {
  publish(s: Spec): Promise<PublishOutcome>;
  repair(): Promise<void>;
  /** 本进程每次条件写返回的事实,按序。 */
  facts: string[];
  reached: Set<Point>;
};
export type Row = {
  release_id: string;
  generation: number;
  revision: number;
  release_sha256: string;
  commit_seq: number;
};
export type Bench = {
  proc(o: ProcOpts): Proc;
  reader(): ReleaseReader;
  raw: {
    pointer(): string | null;
    /** 存放端记录的已提交历史(旧到新)。 */
    history(): Row[];
    /** 版本前缀下全部文件:相对路径 -> 文本;前缀不存在 -> null。 */
    files(id: string): Record<string, string> | null;
    write(id: string, path: string, text: string): void;
    remove(id: string, path: string): void;
    setPointer(text: string | null): void;
    setHistory(text: string): void;
    /** 暂存残留名。 */
    staging(): string[];
  };
};
export type Harness = {
  name: string;
  strategy: Strategy;
  create(onReach: (p: Point) => void): Promise<Bench>;
};

type Key = { gen: number; rev: number };
const newer = (a: Key, b: Key | null): boolean =>
  b === null || a.gen > b.gen || (a.gen === b.gen && a.rev > b.rev);
const idOf = (s: Spec): string => s.id ?? `r-g${s.gen}-v${s.rev}`;
const ids = (b: Bench): string[] => b.raw.history().map((r) => r.release_id);

/** 首次见到某个已提交版本时记下它的字节,此后每次都比对(I1:前缀内绝不覆盖)。 */
function frozenBytes(b: Bench, seen: Map<string, string>): void {
  for (const r of b.raw.history()) {
    const bytes = canonicalJson(b.raw.files(r.release_id));
    const before = seen.get(r.release_id);
    if (before === undefined) seen.set(r.release_id, bytes);
    // MUTATION-ANCHOR: M-CONF-HISTORY-BYTES
    else expect(bytes).toBe(before);
  }
}

/** 历史与指针的不变量(I1 / I3 / I5)。 */
async function invariants(b: Bench, seen: Map<string, string>): Promise<void> {
  const h = b.raw.history();
  h.forEach((r, i) => expect(r.commit_seq).toBe(i + 1));
  for (let i = 1; i < h.length; i++) {
    const a = h[i - 1] as Row;
    const c = h[i] as Row;
    expect(
      newer({ gen: c.generation, rev: c.revision }, { gen: a.generation, rev: a.revision }),
    ).toBe(true);
  }
  const last = h[h.length - 1];
  const ptr = b.raw.pointer();
  if (last === undefined) expect(ptr).toBeNull();
  else expect(JSON.parse(ptr as string)).toMatchObject({ ...last });
  frozenBytes(b, seen);
  for (const r of h) {
    const handle = await b.reader().open({ release_id: r.release_id });
    for (const f of handle.listFiles()) await handle.readPage(f.path);
    await handle.close();
  }
}

/** 用例名单独成表:名字与注册都不取决于 `conform` 是否收到用例体。 */
const TITLES: Readonly<Record<string, string>> = {
  CF01: '两个首次创建用同一「不存在」条件:恰一次成功,另一个按策略处理',
  CF02: '顺序两次发布:旧版仍可读且字节不变',
  CF03: '旧快照晚到:REJECTED_STALE,指针字节不变',
  CF04: '两发布者读到同一指针后交错:同一期望恰一次成功',
  CF05a: '低代际先提交、高代际后提交:成功',
  CF06: '前缀已存在且内容不同:E_RELEASE_EXISTS,原对象不变',
  CF07: '核验前对象被改、缺失、多出:不提交',
  CF08: '页面 / 清单与历史不符 / 指针与历史结构非法:读取拒绝',
  CF09: '指针缺失但存放端留有曾提交证据:E_STORE_CORRUPT',
  CF10: '显式读取未提交 / 孤儿版本:E_RELEASE_UNPUBLISHED',
  FM01: '两发布者在每个注入点交错:不变量成立',
  FM02: '上传途中与提交前杀进程:残留不可读,下次成功',
  FM08: '随机序列性质:不变量 + I5,oracle 按 reread_retry',
  FM14: '提交成功后 closeBuild 失败:committed_unconfirmed',
};

export function describePublishConformance(harness: Harness): void {
  const applicable = Object.entries(FROZEN)
    .filter(([, c]) => c.applies.includes(harness.strategy))
    .map(([id]) => id);
  const ledger = new Map<string, { done: number; points: Set<Point>; checks: Set<string> }>();

  type Ctx = { bench(): Promise<Bench>; checked(name: string): void };
  type Body = (c: Ctx) => Promise<void>;
  const bodies = new Map<string, Body>();
  const conform = (id: string, body: Body): void => {
    if (!applicable.includes(id)) return;
    bodies.set(id, body);
  };
  /**
   * 按冻结表注册用例(不按 `conform` 的调用):漏登记任一适用 ID 时它的用例照样在、以断言失败,
   * 而不是整条用例消失。
   */
  const run = async (id: string): Promise<void> => {
    const body = bodies.get(id);
    expect(body, `${id} 没有登记用例体`).toBeDefined();
    const e = ledger.get(id) ?? { done: 0, points: new Set<Point>(), checks: new Set<string>() };
    ledger.set(id, e);
    await body!({
      bench: () => harness.create((p) => e.points.add(p)),
      checked: (n) => void e.checks.add(n),
    });
    e.done++; // 只在最后一个业务断言之后记
  };

  describe(`发布一致性套件 [${harness.name} / ${harness.strategy}]`, () => {
    conform('CF01', async (c) => {
      for (const [mine, other, check] of [
        [3, 2, 'loser_newer_retries'],
        [2, 3, 'loser_older_rejected'],
      ] as const) {
        const b = await c.bench();
        const q = b.proc({ pid: 200 });
        const p = b.proc({
          pid: 100,
          at: {
            point: 'before_commit',
            run: async () => {
              expect(b.raw.pointer()).toBeNull();
              expect((await q.publish({ gen: other, rev: 0 })).kind).toBe('committed');
            },
          },
        });
        const out = await p.publish({ gen: mine, rev: 0 });
        expect(q.facts).toEqual(['applied']);
        expect(p.facts[0]).toBe('not_applied');
        if (mine > other) {
          expect(out.kind).toBe('committed');
          expect(ids(b)).toEqual([`r-g${other}-v0`, `r-g${mine}-v0`]);
        } else {
          expect(out.kind).toBe('rejected_stale');
          expect(ids(b)).toEqual([`r-g${other}-v0`]);
        }
        c.checked(check);
      }
    });

    conform('CF02', async (c) => {
      const b = await c.bench();
      await b.proc({ pid: 100 }).publish({ gen: 1, rev: 0 });
      const before = canonicalJson(b.raw.files('r-g1-v0'));
      expect((await b.proc({ pid: 101 }).publish({ gen: 2, rev: 0 })).kind).toBe('committed');
      expect(canonicalJson(b.raw.files('r-g1-v0'))).toBe(before);
      const h = await b.reader().open({ release_id: 'r-g1-v0' });
      expect((await h.readPage('index.md')).text).toContain('r-g1-v0');
      await h.close();
      c.checked('old_readable_unchanged');
    });

    conform('CF03', async (c) => {
      const b = await c.bench();
      await b.proc({ pid: 100 }).publish({ gen: 3, rev: 0 });
      const before = b.raw.pointer();
      const out = await b.proc({ pid: 101 }).publish({ gen: 2, rev: 0 });
      expect(out.kind).toBe('rejected_stale');
      expect(b.raw.pointer()).toBe(before);
      c.checked('stale_pointer_unchanged');
    });

    conform('CF04', async (c) => {
      const b = await c.bench();
      await b.proc({ pid: 100 }).publish({ gen: 1, rev: 0 });
      const q = b.proc({ pid: 200 });
      const p = b.proc({
        pid: 101,
        at: { point: 'before_commit', run: async () => void (await q.publish({ gen: 3, rev: 0 })) },
      });
      const out = await p.publish({ gen: 2, rev: 0 });
      expect([p.facts, q.facts]).toEqual([['not_applied'], ['applied']]);
      expect(out.kind).toBe('rejected_stale');
      expect(ids(b)).toEqual(['r-g1-v0', 'r-g3-v0']);
      c.checked('one_success_per_expectation');
    });

    conform('CF05a', async (c) => {
      const b = await c.bench();
      await b.proc({ pid: 100 }).publish({ gen: 1, rev: 0 });
      const low = b.proc({ pid: 200 });
      const high = b.proc({
        pid: 101,
        at: {
          point: 'before_commit',
          run: async () => void (await low.publish({ gen: 2, rev: 0 })),
        },
      });
      expect((await high.publish({ gen: 3, rev: 0 })).kind).toBe('committed');
      expect(high.facts).toEqual(['not_applied', 'applied']);
      expect(ids(b)).toEqual(['r-g1-v0', 'r-g2-v0', 'r-g3-v0']);
      c.checked('higher_commits');
    });

    conform('CF06', async (c) => {
      const b = await c.bench();
      await b.proc({ pid: 100 }).publish({ gen: 1, rev: 0 });
      const before = canonicalJson(b.raw.files('r-g1-v0'));
      const ptr = b.raw.pointer();
      const out = await b
        .proc({ pid: 101 })
        .publish({ gen: 2, rev: 0, id: 'r-g1-v0', salt: 'other' });
      expect(out).toMatchObject({ kind: 'aborted', code: 'E_RELEASE_EXISTS' });
      expect(canonicalJson(b.raw.files('r-g1-v0'))).toBe(before);
      expect(b.raw.pointer()).toBe(ptr);
      c.checked('exists_untouched');
    });

    conform('CF07', async (c) => {
      const tamper = {
        modified: (b: Bench) => b.raw.write('r-g2-v0', 'index.md', 'tampered'),
        missing: (b: Bench) => b.raw.remove('r-g2-v0', 'index.md'),
        extra: (b: Bench) => b.raw.write('r-g2-v0', 'extra.md', 'extra'),
      };
      for (const [name, f] of Object.entries(tamper)) {
        const b = await c.bench();
        await b.proc({ pid: 100 }).publish({ gen: 1, rev: 0 });
        const ptr = b.raw.pointer();
        const p = b.proc({ pid: 101, at: { point: 'before_verify', run: async () => f(b) } });
        const out = await p.publish({ gen: 2, rev: 0 });
        expect(out, name).toMatchObject({ kind: 'aborted', code: 'E_RELEASE_TAMPERED' });
        expect(p.facts).toEqual([]);
        expect(b.raw.pointer()).toBe(ptr);
        c.checked(name);
      }
    });

    conform('CF08', async (c) => {
      const fresh = async (): Promise<Bench> => {
        const b = await c.bench();
        await b.proc({ pid: 100 }).publish({ gen: 1, rev: 0 });
        return b;
      };
      const a = await fresh();
      a.raw.write('r-g1-v0', 'index.md', 'tampered');
      const h = await a.reader().open();
      await expect(h.readPage('index.md')).rejects.toMatchObject({ code: 'E_RELEASE_TAMPERED' });
      await h.close();
      c.checked('page');

      const b = await fresh();
      const rel = JSON.parse(
        (b.raw.files('r-g1-v0') as Record<string, string>)['RELEASE.json']!,
      ) as Record<string, unknown>;
      const body: Record<string, unknown> = { ...rel, merger_version: 'rewritten' };
      delete body['release_sha256'];
      b.raw.write(
        'r-g1-v0',
        'RELEASE.json',
        canonicalJson({ ...body, release_sha256: sha256Hex(canonicalJson(body)) }),
      );
      await expect(b.reader().open()).rejects.toMatchObject({ code: 'E_RELEASE_TAMPERED' });
      c.checked('manifest_vs_history');

      for (const [name, f] of [
        ['pointer_shape', (x: Bench) => x.raw.setPointer('{"v":1}')],
        ['history_shape', (x: Bench) => x.raw.setHistory('not-json\n')],
      ] as const) {
        const x = await fresh();
        f(x);
        await expect(x.reader().open(), name).rejects.toMatchObject({ code: 'E_STORE_CORRUPT' });
        c.checked(name);
      }
    });

    conform('CF09', async (c) => {
      const b = await c.bench();
      await b.proc({ pid: 100 }).publish({ gen: 1, rev: 0 });
      b.raw.setPointer(null);
      const out = await b.proc({ pid: 101 }).publish({ gen: 2, rev: 0 });
      expect(out).toMatchObject({ kind: 'aborted', code: 'E_STORE_CORRUPT' });
      expect(b.raw.pointer()).toBeNull();
      c.checked('publish_refused');
      await expect(b.reader().open()).rejects.toMatchObject({ code: 'E_STORE_CORRUPT' });
      c.checked('read_refused');
    });

    conform('CF10', async (c) => {
      const b = await c.bench();
      await b.proc({ pid: 100 }).publish({ gen: 3, rev: 0 });
      await b.proc({ pid: 101, crash: { point: 'before_commit' } }).publish({ gen: 4, rev: 0 });
      expect(b.raw.files('r-g4-v0')).not.toBeNull();
      await expect(b.reader().open({ release_id: 'r-g4-v0' })).rejects.toMatchObject({
        code: 'E_RELEASE_UNPUBLISHED',
      });
      c.checked('killed_uncommitted');
      const late = await b.proc({ pid: 102 }).publish({ gen: 2, rev: 0 });
      expect(late.kind).toBe('rejected_stale');
      expect(b.raw.files('r-g2-v0')).not.toBeNull();
      await expect(b.reader().open({ release_id: 'r-g2-v0' })).rejects.toMatchObject({
        code: 'E_RELEASE_UNPUBLISHED',
      });
      c.checked('stale_orphan');
    });

    conform('FM01', async (c) => {
      for (const point of FROZEN['FM01']!.points) {
        for (const [mine, other, check] of [
          [2, 3, 'other_newer'],
          [3, 2, 'other_older'],
        ] as const) {
          const b = await c.bench();
          await b.proc({ pid: 100 }).publish({ gen: 1, rev: 0 });
          const seen = new Map<string, string>();
          frozenBytes(b, seen);
          const q = b.proc({ pid: 200 });
          let theirs: PublishOutcome | undefined;
          const p = b.proc({
            pid: 101,
            at: {
              point,
              k: 2,
              run: async () => void (theirs = await q.publish({ gen: other, rev: 0 })),
            },
          });
          const out = await p.publish({ gen: mine, rev: 0 });
          const otherFirst = point !== 'after_commit';
          const firstGen = otherFirst ? other : mine;
          const secondGen = otherFirst ? mine : other;
          const second = secondGen > firstGen;
          const kinds = [out.kind, theirs?.kind];
          const want = (first: boolean): string => (first ? 'committed' : 'rejected_stale');
          expect(kinds, `${point} ${check}`).toEqual(
            otherFirst ? [want(second), 'committed'] : ['committed', want(second)],
          );
          expect(ids(b)).toEqual(
            ['r-g1-v0', `r-g${firstGen}-v0`].concat(second ? [`r-g${secondGen}-v0`] : []),
          );
          await invariants(b, seen);
          c.checked(check);
        }
      }
    });

    conform('FM02', async (c) => {
      const crashes = [
        { point: 'mid_upload', k: 1 },
        { point: 'mid_upload', k: 3 },
        { point: 'after_upload' },
        { point: 'before_verify' },
        { point: 'before_commit' },
      ] as const;
      for (const crash of crashes) {
        const b = await c.bench();
        await b.proc({ pid: 100 }).publish({ gen: 1, rev: 0 });
        const seen = new Map<string, string>();
        frozenBytes(b, seen);
        const ptr = b.raw.pointer();
        const p = b.proc({ pid: 101, crash });
        await p.publish({ gen: 2, rev: 0 });
        expect(p.reached.has(crash.point)).toBe(true);
        if (crash.point === 'mid_upload') expect(b.raw.staging()).not.toEqual([]);
        expect(b.raw.pointer()).toBe(ptr);
        await expect(b.reader().open({ release_id: 'r-g2-v0' })).rejects.toMatchObject({
          code: 'E_RELEASE_UNPUBLISHED',
        });
        c.checked('unreadable');
        const n = b.proc({ pid: 300 });
        await n.repair();
        expect(b.raw.staging()).toEqual([]);
        expect((await n.publish({ gen: 3, rev: 0 })).kind).toBe('committed');
        await invariants(b, seen);
        c.checked('recovered');
      }
    });

    conform('FM08', async (c) => {
      const gen = fc.record({ gen: fc.integer({ min: 1, max: 6 }), rev: fc.nat(2) });
      const point = fc.constantFrom(...FROZEN['FM08']!.points);
      const op = fc.record({
        who: fc.nat(2),
        spec: gen,
        event: fc.oneof(
          { weight: 5, arbitrary: fc.constant(null) },
          { weight: 1, arbitrary: fc.record({ kind: fc.constant('crash' as const), point }) },
          {
            weight: 2,
            arbitrary: fc.record({ kind: fc.constant('other' as const), point, spec: gen }),
          },
        ),
      });
      let runs = 0;
      await holds(
        fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 30 }), async (ops) => {
          runs++;
          const b = await c.bench();
          const pids = [100, 101, 102];
          let restarts = 0;
          let serial = 0;
          let last: Key | null = null;
          const model: string[] = [];
          const seen = new Map<string, string>();
          /** 单写者视角的期望:更新才提交。 */
          const apply = (s: Spec): 'committed' | 'rejected_stale' => {
            if (!newer(s, last)) return 'rejected_stale';
            last = { gen: s.gen, rev: s.rev };
            model.push(idOf(s));
            return 'committed';
          };
          const named = (s: Key): Spec => ({ ...s, id: `r-n${serial++}` });
          for (const o of ops) {
            const mine = named(o.spec);
            const ev = o.event;
            if (ev?.kind === 'crash' && restarts < 2) {
              const p = b.proc({ pid: pids[o.who] as number, crash: { point: ev.point, k: 2 } });
              const out = await p.publish(mine);
              if (!p.reached.has(ev.point)) expect(out.kind).toBe(apply(mine));
              else {
                if (ev.point === 'after_commit') apply(mine);
                restarts++;
                pids[o.who] = 1000 + restarts;
              }
            } else if (ev?.kind === 'other') {
              const theirs = named(ev.spec);
              const q = b.proc({ pid: 500 });
              let got: string | undefined;
              const p = b.proc({
                pid: pids[o.who] as number,
                at: {
                  point: ev.point,
                  k: 2,
                  run: async () => void (got = (await q.publish(theirs)).kind),
                },
              });
              const out = await p.publish(mine);
              if (!p.reached.has(ev.point)) expect(out.kind).toBe(apply(mine));
              else if (ev.point === 'after_commit') {
                expect(out.kind).toBe(apply(mine));
                expect(got).toBe(apply(theirs));
              } else {
                expect(got).toBe(apply(theirs));
                expect(out.kind).toBe(apply(mine));
              }
            } else {
              const p = b.proc({ pid: pids[o.who] as number });
              expect((await p.publish(mine)).kind).toBe(apply(mine));
            }
            expect(ids(b)).toEqual(model);
            frozenBytes(b, seen);
          }
          await invariants(b, seen);
        }),
        { numRuns: FM08_RUNS, seed: 20261221 },
      );
      expect(runs).toBeGreaterThanOrEqual(FM08_RUNS);
      c.checked('runs');
      c.checked('invariants');
    });

    conform('FM14', async (c) => {
      const b = await c.bench();
      const out = await b.proc({ pid: 100, failClose: true }).publish({ gen: 1, rev: 0 });
      expect(out.kind).toBe('committed_unconfirmed');
      expect(ids(b)).toEqual(['r-g1-v0']);
      c.checked('unconfirmed');
      expect((await b.proc({ pid: 101 }).publish({ gen: 2, rev: 0 })).kind).toBe('committed');
      c.checked('next_ok');
    });

    for (const id of applicable) it(`${id} ${TITLES[id]}`, { timeout: 600_000 }, () => run(id));

    it('M-CONF-NO-SKIP:每个适用 ID 恰完成一次,必达注入点与检查点齐全', () => {
      expect([...ledger.keys()].sort()).toEqual([...applicable].sort());
      for (const id of applicable) {
        const e = ledger.get(id)!;
        const f = FROZEN[id]!;
        // MUTATION-ANCHOR: M-CONF-NO-SKIP
        expect(e.done, id).toBe(1);
        expect(
          f.points.filter((p) => !e.points.has(p)),
          id,
        ).toEqual([]);
        expect([...e.checks].sort(), id).toEqual([...f.checks].sort());
      }
    });
  });
}
