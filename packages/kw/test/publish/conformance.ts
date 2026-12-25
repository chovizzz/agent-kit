/**
 * KW6 §20.2 发布协议一致性套件(单一来源)。后端只提供 harness:建空存储、建发布者与读者、按命名点注入、
 * 直接读写原始存储、声明提交策略。期望结果全部在本文件里推出,harness 不得模拟结果、跳过或改写用例。
 * 判定用的序比较是本文件自己的 `newer`,不复用被测的 `staleCheck`。
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Anchor } from '../../src/ports/release.js';
import type { PublishOutcome, ReleaseReader } from '../../src/publish/types.js';
import { canonicalJson, sha256Hex } from '../../src/util/hash.js';
import { scopedCreate } from '../helpers/case-scope.js';
import { concludeCase, judgeAttempts, verdictLine, verdictOffenders } from '../object/redo.js';
import type { Verdict } from '../object/redo.js';
import { outcome } from '../helpers/outcome.js';
import { holds } from '../helpers/prop.js';
import { FM08_RUNS, FROZEN } from './conformance.frozen.js';
import type { Family, Point, Strategy } from './conformance.frozen.js';

export type Spec = { gen: number; rev: number; id?: string; salt?: string };
export type ProcOpts = {
  pid: number;
  /** 到达该点时执行一次(另一发布者插进来、篡改现场)。`k`:mid_upload 的第几个文件。 */
  at?: { point: Point; k?: number; run: () => Promise<void> };
  /** 到达该点时「杀进程」:之后本进程的一切存储操作失败。 */
  crash?: { point: Point; k?: number };
  failClose?: boolean;
  /** 到达提交类注入点时同时结束远端助手进程(ssh FM12);其他 harness 不适用。 */
  exitHelper?: boolean;
};
export type Proc = {
  publish(s: Spec): Promise<PublishOutcome>;
  repair(): Promise<void>;
  /** 本进程每次条件写返回的事实,按序。 */
  facts: string[];
  reached: Set<Point>;
  /** `base_bound`:最近一次发布携带的基版 release_id(首次为 null);`reread_retry` 不填。 */
  base?: string | null;
};

/** `base_bound` harness 另给的远端能力(镜像、分配、审批时钟、存放端改写);单一来源的 FM 用例只经它驱动。 */
export type MirrorBench = {
  /** 拉取一次(持 build.lock)。`at`:到达注入点时执行一次;`crash`:到达该点即「杀进程」。 */
  pull(o?: {
    at?: { point: 'during_pull' | 'during_mirror_install'; run: () => Promise<void> };
    crash?: 'during_mirror_install';
  }): Promise<{ kind: string }>;
  /** 镜像读者(核来源记录)。 */
  reader(): ReleaseReader;
  /** 本机镜像指针指向的 release_id。 */
  localPointer(): string | null;
  /** 以「构建」身份持有 build.lock,返回释放函数。 */
  holdLock(): Promise<() => Promise<void>>;
};
export type AllocBench = {
  generation(): Promise<number>;
  revision(gen: number): Promise<number>;
};
export type RemoteBench = {
  /** 让存放审批过期(推进注入时钟)。 */
  expireApproval(): void;
  /** 一个独立 `data_dir` 上的镜像(同名复用)。 */
  mirror(name: string): MirrorBench;
  /**
   * 一个独立 `data_dir` 上的分配器。`fault`:`response_lost` = 条件写生效而响应丢失(到达 during_alloc);
   * `local_write` = 远端写成功后本机回写失败。只作用于下一次分配。
   */
  allocators(name: string): AllocBench & { fault(f: 'response_lost' | 'local_write'): void };
  /** 存放端改写:最新一条的摘要换掉而序号不变(同序异摘要)。 */
  forgeSameSeq(): Awaitable<void>;
  /** 存放端改换目标身份。 */
  retarget(): void;
};
/** 原始存储读写:内存 harness 同步返回,经网络的 harness 返回 Promise;用例一律 await。 */
export type Awaitable<T> = T | Promise<T>;
/** 对象后端专属能力(FM11 / FM19)。 */
export type ObjectBench = {
  /** 「曾提交」标记是否在存放端。 */
  marker(): Awaitable<boolean>;
  /** 直接写一份结构合法的 `current`(指针 = 末项)与标记。 */
  seedHistory(history: readonly Anchor[]): Awaitable<void>;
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
  remote?: RemoteBench;
  object?: ObjectBench;
  raw: {
    pointer(): Awaitable<string | null>;
    /** 存放端记录的已提交历史(旧到新)。 */
    history(): Awaitable<Row[]>;
    /** 版本前缀下全部文件:相对路径 -> 文本;前缀不存在 -> null。 */
    files(id: string): Awaitable<Record<string, string> | null>;
    write(id: string, path: string, text: string): Awaitable<void>;
    remove(id: string, path: string): Awaitable<void>;
    setPointer(text: string | null): Awaitable<void>;
    setHistory(text: string): Awaitable<void>;
    /** 暂存残留名。 */
    staging(): Awaitable<string[]>;
  };
};
export type Harness = {
  name: string;
  strategy: Strategy;
  /** 后端族:`object` 另跑 FM11 / FM19,`ssh` 另跑 FM12;不给 = 只跑按策略适用的项。 */
  family?: Family;
  /** 单条用例超时;缺省 600_000(真子进程 / 真 ssh 的 harness 可放宽,不影响用例内容)。 */
  timeoutMs?: number;
  /**
   * 只跑适用集合的这个子集(同一 harness 拆成几个作业时用;缺省 = 全部适用项)。须非空、无重复、每个都适用,否则注册
   * 即抛;末尾的 NO-SKIP 元测按这个子集核对。拆分的并集须等于适用集合,由使用方另设闸测试钉住。
   */
  ids?: readonly string[];
  /**
   * 只给真平台接线:`faults` = 真网络发送端累计的非注入传输故障数。给了它,结果不符且期间有故障的用例判无结论、换
   * 全新用例台重做至多一次(见 `../object/redo.ts`)。不给(全部模拟器)= 不重做,行为不变。
   */
  redo?: { faults(): number; log(line: string): void };
  create(onReach: (p: Point) => void): Promise<Bench>;
};

/** 某策略(与后端族)的适用 ID,按冻结表的登记顺序。 */
export function applicableIds(strategy: Strategy, family?: Family): string[] {
  return Object.entries(FROZEN)
    .filter(
      ([, c]) => c.applies.includes(strategy) && (c.family === undefined || c.family === family),
    )
    .map(([id]) => id);
}

/** 子集选择:非空、无重复、每个都在适用集合里;否则抛(不静默跑少)。消息带 harness 名与不适用的 ID(仓内配置)。 */
export function selectIds(
  all: readonly string[],
  ids: readonly string[] | undefined,
  label = '',
): string[] {
  if (ids === undefined) return [...all];
  // 稀疏数组的空槽显式成 undefined 再核(`some` 会跳过空槽)
  const list: unknown[] = Array.from(ids);
  const bad = list.filter((id) => typeof id !== 'string' || !all.includes(id));
  // MUTATION-ANCHOR: M-CONF-IDS-SUBSET
  if (list.length === 0 || new Set(list).size !== list.length || bad.length > 0)
    throw new Error(
      `conformance${label === '' ? '' : ` [${label}]`}: ids must be a non-empty subset of the applicable set (not applicable: ${bad.map(String).join(', ') || '-'})`,
    );
  return all.filter((id) => list.includes(id));
}

type Key = { gen: number; rev: number };
const newer = (a: Key, b: Key | null): boolean =>
  b === null || a.gen > b.gen || (a.gen === b.gen && a.rev > b.rev);
const idOf = (s: Spec): string => s.id ?? `r-g${s.gen}-v${s.rev}`;
const ids = async (b: Bench): Promise<string[]> => (await b.raw.history()).map((r) => r.release_id);

/** 首次见到某个已提交版本时记下它的字节,此后每次都比对(I1:前缀内绝不覆盖)。 */
async function frozenBytes(b: Bench, seen: Map<string, string>): Promise<void> {
  for (const r of await b.raw.history()) {
    const bytes = canonicalJson(await b.raw.files(r.release_id));
    const before = seen.get(r.release_id);
    if (before === undefined) seen.set(r.release_id, bytes);
    // MUTATION-ANCHOR: M-CONF-HISTORY-BYTES
    else expect(bytes).toBe(before);
  }
}

/** 历史与指针的不变量(I1 / I3 / I5)。 */
async function invariants(b: Bench, seen: Map<string, string>): Promise<void> {
  const h = await b.raw.history();
  h.forEach((r, i) => expect(r.commit_seq).toBe(i + 1));
  for (let i = 1; i < h.length; i++) {
    const a = h[i - 1] as Row;
    const c = h[i] as Row;
    expect(
      newer({ gen: c.generation, rev: c.revision }, { gen: a.generation, rev: a.revision }),
    ).toBe(true);
  }
  const last = h[h.length - 1];
  const ptr = await b.raw.pointer();
  if (last === undefined) expect(ptr).toBeNull();
  else expect(JSON.parse(ptr as string)).toMatchObject({ ...last });
  await frozenBytes(b, seen);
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
  CF05b: '低代际先提交、高代际后提交:base_moved',
  CF06: '前缀已存在且内容不同:E_RELEASE_EXISTS,原对象不变',
  CF07: '核验前对象被改、缺失、多出:不提交',
  CF08: '页面 / 清单与历史不符 / 指针与历史结构非法:读取拒绝',
  CF09: '指针缺失但存放端留有曾提交证据:E_STORE_CORRUPT',
  CF10: '显式读取未提交 / 孤儿版本:E_RELEASE_UNPUBLISHED',
  FM01: '两发布者在每个注入点交错:不变量成立',
  FM02: '上传途中与提交前杀进程:残留不可读,下次成功',
  FM03: '提交请求丢失:重读见原条件仍成立,重发同一请求后提交',
  FM04: '提交响应丢失:重读见已在历史里,判已提交且不重发',
  FM05: '迟到生效:重发得条件失败,粘性重读判已提交,不先报未提交',
  FM06: '响应丢失后另一方又提交:仍判已提交',
  FM07: '拉取中远端切换:装的是固定版本且自洽',
  FM08: '随机序列性质:不变量 + I5(base_bound 另加 I6),oracle 按策略',
  FM09: '分配生效而响应丢失:号码作废不复用',
  FM10: '分配后本机回写失败:号码作废不复用',
  FM11: '指针建成、「曾提交」标记未写即崩:下次补写',
  FM12: '响应丢失且远端助手退出:新会话重读仲裁;旧证明不可复用',
  FM13: '迟到提交期间审批过期:不重发,unknown',
  FM14: '提交成功后 closeBuild 失败:committed_unconfirmed',
  FM15: '来源记录写完、本机指针未换即崩:旧版可读,重拉收敛',
  FM16: '两个 pull / pull 与构建并发:锁拒后到者',
  FM17: '远端同序异摘要或目标身份改变:拒绝',
  FM18: '上传中审批过期:提交前拒,指针不变',
  FM19: '历史 999 / 1000 边界两发布者交错:不超限不丢项',
};

export function describePublishConformance(harness: Harness): void {
  const applicable = selectIds(
    applicableIds(harness.strategy, harness.family),
    harness.ids,
    harness.name,
  );
  const ledger = new Map<string, { done: number; points: Set<Point>; checks: Set<string> }>();

  type Ctx = { bench(): Promise<Bench>; checked(name: string): void };
  type Body = (c: Ctx) => Promise<void>;
  const bodies = new Map<string, Body>();
  const conform = (id: string, body: Body): void => {
    if (!applicable.includes(id)) return;
    bodies.set(id, body);
  };
  const verdicts = new Map<string, Verdict[]>();
  /**
   * 按冻结表注册用例(不按 `conform` 的调用):漏登记任一适用 ID 时它的用例照样在、以断言失败,
   * 而不是整条用例消失。
   */
  const run = async (id: string, signal: AbortSignal): Promise<void> => {
    const body = bodies.get(id);
    expect(body, `${id} 没有登记用例体`).toBeDefined();
    const e = ledger.get(id) ?? { done: 0, points: new Set<Point>(), checks: new Set<string>() };
    ledger.set(id, e);
    const attempt = async (n: number): Promise<void> => {
      // 重做不带上一次尝试的注入点与检查点
      if (n > 1) Object.assign(e, { points: new Set<Point>(), checks: new Set<string>() });
      const { points, checks } = e;
      await body!({
        bench: scopedCreate(() => harness.create((p) => points.add(p)), signal),
        checked: (name) => void checks.add(name),
      });
      signal.throwIfAborted(); // 超时后才跑完的用例体不算完成
      e.done++; // 只在最后一个业务断言之后记
    };
    const redo = harness.redo;
    if (redo === undefined) return attempt(1);
    const r = await judgeAttempts({ attempt, faults: () => redo.faults(), signal });
    verdicts.set(id, [...(verdicts.get(id) ?? []), r.verdict]);
    concludeCase(id, r, (line) => redo.log(line));
  };

  // 末尾的 M-CONF-NO-SKIP 核对前面各用例写下的账本:显式钉住声明顺序,开了随机顺序也不打乱
  describe(`发布一致性套件 [${harness.name} / ${harness.strategy}]`, { shuffle: false }, () => {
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
              expect(await b.raw.pointer()).toBeNull();
              expect((await q.publish({ gen: other, rev: 0 })).kind).toBe('committed');
            },
          },
        });
        const out = await p.publish({ gen: mine, rev: 0 });
        expect(q.facts).toEqual(['applied']);
        // MUTATION-ANCHOR: M-CONF-CREATE-COND
        expect(p.facts[0]).toBe('not_applied');
        // reread_retry:代际更高者重读后继续提交;base_bound:基版(不存在)已被占,一律 base_moved
        if (mine > other && harness.strategy === 'reread_retry') {
          expect(out.kind).toBe('committed');
          expect(await ids(b)).toEqual([`r-g${other}-v0`, `r-g${mine}-v0`]);
        } else {
          expect(out.kind).toBe('rejected_stale');
          if (harness.strategy === 'base_bound')
            expect(out).toMatchObject({ reason: 'base_moved' });
          expect(await ids(b)).toEqual([`r-g${other}-v0`]);
        }
        c.checked(check);
      }
    });

    conform('CF02', async (c) => {
      const b = await c.bench();
      await b.proc({ pid: 100 }).publish({ gen: 1, rev: 0 });
      const before = canonicalJson(await b.raw.files('r-g1-v0'));
      expect((await b.proc({ pid: 101 }).publish({ gen: 2, rev: 0 })).kind).toBe('committed');
      // MUTATION-ANCHOR: M-CONF-HISTORY
      expect(canonicalJson(await b.raw.files('r-g1-v0'))).toBe(before);
      const h = await b.reader().open({ release_id: 'r-g1-v0' });
      expect((await h.readPage('index.md')).text).toContain('r-g1-v0');
      await h.close();
      c.checked('old_readable_unchanged');
    });

    conform('CF03', async (c) => {
      const b = await c.bench();
      await b.proc({ pid: 100 }).publish({ gen: 3, rev: 0 });
      const before = await b.raw.pointer();
      const out = await b.proc({ pid: 101 }).publish({ gen: 2, rev: 0 });
      expect(out.kind).toBe('rejected_stale');
      expect(await b.raw.pointer()).toBe(before);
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
      expect(await ids(b)).toEqual(['r-g1-v0', 'r-g3-v0']);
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
      expect(await ids(b)).toEqual(['r-g1-v0', 'r-g2-v0', 'r-g3-v0']);
      c.checked('higher_commits');
    });

    conform('CF05b', async (c) => {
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
      const before = await b.raw.pointer();
      const out = await high.publish({ gen: 3, rev: 0 });
      expect(out).toMatchObject({ kind: 'rejected_stale', reason: 'base_moved' });
      expect(high.base).toBe('r-g1-v0');
      // 条件写失败后不换期望值重试:恰一次条件写
      expect(high.facts).toEqual(['not_applied']);
      expect(await ids(b)).toEqual(['r-g1-v0', 'r-g2-v0']);
      expect(await b.raw.pointer()).not.toBe(before);
      c.checked('base_moved');
    });

    conform('CF06', async (c) => {
      const b = await c.bench();
      await b.proc({ pid: 100 }).publish({ gen: 1, rev: 0 });
      const before = canonicalJson(await b.raw.files('r-g1-v0'));
      const ptr = await b.raw.pointer();
      const out = await b
        .proc({ pid: 101 })
        .publish({ gen: 2, rev: 0, id: 'r-g1-v0', salt: 'other' });
      expect(out).toMatchObject({ kind: 'aborted', code: 'E_RELEASE_EXISTS' });
      expect(canonicalJson(await b.raw.files('r-g1-v0'))).toBe(before);
      expect(await b.raw.pointer()).toBe(ptr);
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
        const ptr = await b.raw.pointer();
        const p = b.proc({ pid: 101, at: { point: 'before_verify', run: async () => f(b) } });
        const out = await p.publish({ gen: 2, rev: 0 });
        expect(out, name).toMatchObject({ kind: 'aborted', code: 'E_RELEASE_TAMPERED' });
        expect(p.facts).toEqual([]);
        expect(await b.raw.pointer()).toBe(ptr);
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
      await a.raw.write('r-g1-v0', 'index.md', 'tampered');
      const h = await a.reader().open();
      await expect(h.readPage('index.md')).rejects.toMatchObject({ code: 'E_RELEASE_TAMPERED' });
      await h.close();
      c.checked('page');

      const b = await fresh();
      const rel = JSON.parse(
        ((await b.raw.files('r-g1-v0')) as Record<string, string>)['RELEASE.json']!,
      ) as Record<string, unknown>;
      const body: Record<string, unknown> = { ...rel, merger_version: 'rewritten' };
      delete body['release_sha256'];
      await b.raw.write(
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
        await f(x);
        const got = await outcome(x.reader().open());
        expect({ name, ...got }).toMatchObject({ name, ok: false, code: 'E_STORE_CORRUPT' });
        c.checked(name);
      }
    });

    conform('CF09', async (c) => {
      const b = await c.bench();
      await b.proc({ pid: 100 }).publish({ gen: 1, rev: 0 });
      await b.raw.setPointer(null);
      const out = await b.proc({ pid: 101 }).publish({ gen: 2, rev: 0 });
      expect(out).toMatchObject({ kind: 'aborted', code: 'E_STORE_CORRUPT' });
      expect(await b.raw.pointer()).toBeNull();
      c.checked('publish_refused');
      await expect(b.reader().open()).rejects.toMatchObject({ code: 'E_STORE_CORRUPT' });
      c.checked('read_refused');
    });

    conform('CF10', async (c) => {
      const b = await c.bench();
      await b.proc({ pid: 100 }).publish({ gen: 3, rev: 0 });
      await b.proc({ pid: 101, crash: { point: 'before_commit' } }).publish({ gen: 4, rev: 0 });
      expect(await b.raw.files('r-g4-v0')).not.toBeNull();
      await expect(b.reader().open({ release_id: 'r-g4-v0' })).rejects.toMatchObject({
        code: 'E_RELEASE_UNPUBLISHED',
      });
      c.checked('killed_uncommitted');
      const late = await b.proc({ pid: 102 }).publish({ gen: 2, rev: 0 });
      expect(late.kind).toBe('rejected_stale');
      expect(await b.raw.files('r-g2-v0')).not.toBeNull();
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
          await frozenBytes(b, seen);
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
          // base_bound:另一方先提交 -> 本方基版已移动,无论代际高低都不提交
          const second = secondGen > firstGen && !(otherFirst && harness.strategy === 'base_bound');
          const kinds = [out.kind, theirs?.kind];
          const want = (first: boolean): string => (first ? 'committed' : 'rejected_stale');
          expect(kinds, `${point} ${check}`).toEqual(
            otherFirst ? [want(second), 'committed'] : ['committed', want(second)],
          );
          expect(await ids(b)).toEqual(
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
        await frozenBytes(b, seen);
        const ptr = await b.raw.pointer();
        const p = b.proc({ pid: 101, crash });
        await p.publish({ gen: 2, rev: 0 });
        expect(p.reached.has(crash.point)).toBe(true);
        // local 的残留是暂存目录;远端的部分上传是孤儿前缀(保留,不可读,§20.6)
        if (crash.point === 'mid_upload' && harness.strategy === 'reread_retry')
          expect(await b.raw.staging()).not.toEqual([]);
        expect(await b.raw.pointer()).toBe(ptr);
        await expect(b.reader().open({ release_id: 'r-g2-v0' })).rejects.toMatchObject({
          code: 'E_RELEASE_UNPUBLISHED',
        });
        c.checked('unreadable');
        const n = b.proc({ pid: 300 });
        await n.repair();
        if (harness.strategy === 'reread_retry') expect(await b.raw.staging()).toEqual([]);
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
          /** I6(base_bound):每个提交的版本,它在历史里的前一项恰是它发布时携带的基版。 */
          const bases = new Map<string, string | null>();
          const noteBase = (p: Proc, s: Spec, kind: string): void => {
            if (harness.strategy === 'base_bound' && kind === 'committed') {
              expect(p.base).not.toBeUndefined();
              bases.set(idOf(s), p.base ?? null);
            }
          };
          for (const o of ops) {
            const mine = named(o.spec);
            const ev = o.event;
            if (ev?.kind === 'crash' && restarts < 2) {
              const p = b.proc({ pid: pids[o.who] as number, crash: { point: ev.point, k: 2 } });
              const out = await p.publish(mine);
              noteBase(p, mine, out.kind);
              if (!p.reached.has(ev.point)) expect(out.kind).toBe(apply(mine));
              else {
                if (ev.point === 'after_commit') {
                  apply(mine);
                  if (harness.strategy === 'base_bound') bases.set(idOf(mine), p.base ?? null);
                }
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
              noteBase(p, mine, out.kind);
              noteBase(q, theirs, got ?? '');
              if (!p.reached.has(ev.point)) expect(out.kind).toBe(apply(mine));
              else if (ev.point === 'after_commit') {
                expect(out.kind).toBe(apply(mine));
                expect(got).toBe(apply(theirs));
              } else {
                const theirsKind = apply(theirs);
                expect(got).toBe(theirsKind);
                // base_bound:另一方在本方基版之后提交了 -> 本方 base_moved,不论代际
                if (harness.strategy === 'base_bound' && theirsKind === 'committed')
                  expect(out.kind).toBe('rejected_stale');
                else expect(out.kind).toBe(apply(mine));
              }
            } else {
              const p = b.proc({ pid: pids[o.who] as number });
              const out = await p.publish(mine);
              noteBase(p, mine, out.kind);
              expect(out.kind).toBe(apply(mine));
            }
            expect(await ids(b)).toEqual(model);
            await frozenBytes(b, seen);
          }
          await invariants(b, seen);
          if (harness.strategy === 'base_bound') {
            const h = await ids(b);
            h.forEach((id, i) => {
              expect(bases.has(id), id).toBe(true);
              // MUTATION-ANCHOR: M-CONF-I6
              expect(bases.get(id), id).toBe(i === 0 ? null : h[i - 1]);
            });
          }
        }),
        { numRuns: FM08_RUNS, seed: 20261221 },
      );
      expect(runs).toBeGreaterThanOrEqual(FM08_RUNS);
      c.checked('runs');
      c.checked('invariants');
    });

    /** 对象后端专属项;缺能力即红。 */
    const objectOf = (b: Bench): ObjectBench => {
      expect(b.object, `${harness.name} 没有提供对象能力`).toBeDefined();
      return b.object as ObjectBench;
    };

    conform('FM11', async (c) => {
      const b = await c.bench();
      const o = objectOf(b);
      const p = b.proc({ pid: 100, crash: { point: 'before_marker' } });
      const out = await p.publish({ gen: 1, rev: 0 });
      expect(p.reached.has('before_marker')).toBe(true);
      expect(out.kind).toBe('committed_unconfirmed');
      expect(await ids(b)).toEqual(['r-g1-v0']);
      expect(await o.marker()).toBe(false);
      c.checked('unconfirmed_no_marker');
      await b.proc({ pid: 101 }).repair();
      expect(await o.marker()).toBe(true);
      expect((await b.proc({ pid: 102 }).publish({ gen: 2, rev: 0 })).kind).toBe('committed');
      c.checked('repaired');
      await b.raw.setPointer(null);
      await expect(b.reader().open()).rejects.toMatchObject({ code: 'E_STORE_CORRUPT' });
      c.checked('marker_effective');
    });

    conform('FM19', async (c) => {
      const seedOf = (n: number): Anchor[] =>
        Array.from({ length: n }, (_, i) => ({
          release_id: `r-s${i}`,
          generation: 0,
          revision: i,
          release_sha256: sha256Hex(`seed ${i}`),
        }));
      for (const seeded of [999, 998] as const) {
        const b = await c.bench();
        const seed = seedOf(seeded);
        await objectOf(b).seedHistory(seed);
        const q = b.proc({ pid: 200 });
        let theirs: PublishOutcome | undefined;
        const p = b.proc({
          pid: 101,
          at: {
            point: 'before_commit',
            run: async () => void (theirs = await q.publish({ gen: 3, rev: 0 })),
          },
        });
        const out = await p.publish({ gen: 2, rev: 0 });
        expect(theirs?.kind).toBe('committed');
        expect(out).toMatchObject({ kind: 'rejected_stale', reason: 'base_moved' });
        const h = await ids(b);
        expect(h).toEqual([...seed.map((a) => a.release_id), 'r-g3-v0']);
        expect(h.length).toBeLessThanOrEqual(1000);
        c.checked('nothing_lost');
        const last = await b.proc({ pid: 300 }).publish({ gen: 4, rev: 0 });
        if (seeded === 999) {
          // 已有 1000 条:在任何上传之前拒,历史不动
          expect(last).toMatchObject({ kind: 'aborted', code: 'E_BACKEND_CAPABILITY' });
          expect(await b.raw.files('r-g4-v0')).toBeNull();
          expect(await ids(b)).toHaveLength(1000);
        } else {
          expect(last.kind).toBe('committed');
          expect(await ids(b)).toHaveLength(1000);
        }
        c.checked('no_overflow');
      }
    });

    conform('FM14', async (c) => {
      const b = await c.bench();
      const out = await b.proc({ pid: 100, failClose: true }).publish({ gen: 1, rev: 0 });
      expect(out.kind).toBe('committed_unconfirmed');
      expect(await ids(b)).toEqual(['r-g1-v0']);
      c.checked('unconfirmed');
      expect((await b.proc({ pid: 101 }).publish({ gen: 2, rev: 0 })).kind).toBe('committed');
      c.checked('next_ok');
    });

    /** `base_bound` 专属项都要 harness 给出远端能力;缺了即红(不跳过)。 */
    const remoteOf = (b: Bench): RemoteBench => {
      expect(b.remote, `${harness.name} 没有提供远端能力`).toBeDefined();
      return b.remote as RemoteBench;
    };
    const committedTwo = async (
      c: Ctx,
      point: Point,
      run: (b: Bench) => Promise<void> = async () => undefined,
    ) => {
      const b = await c.bench();
      await b.proc({ pid: 100 }).publish({ gen: 1, rev: 0 });
      const p = b.proc({ pid: 101, at: { point, run: () => run(b) } });
      const out = await p.publish({ gen: 2, rev: 0 });
      expect(p.reached.has(point), point).toBe(true);
      return { b, p, out };
    };

    conform('FM03', async (c) => {
      const { b, p, out } = await committedTwo(c, 'commit_request_lost');
      expect(out.kind).toBe('committed');
      expect(p.facts).toEqual(['unknown', 'applied']);
      expect(await ids(b)).toEqual(['r-g1-v0', 'r-g2-v0']);
      c.checked('resent_committed');
      expect((await b.proc({ pid: 102 }).publish({ gen: 3, rev: 0 })).kind).toBe('committed');
      c.checked('next_ok');
    });

    conform('FM04', async (c) => {
      const { b, p, out } = await committedTwo(c, 'commit_response_lost');
      expect(out.kind).toBe('committed');
      expect(p.facts).toEqual(['unknown']);
      expect(await ids(b)).toEqual(['r-g1-v0', 'r-g2-v0']);
      c.checked('applied_no_resend');
    });

    conform('FM05', async (c) => {
      const { b, p, out } = await committedTwo(c, 'commit_delayed');
      // 首次请求在重读之后才生效;重发收到条件失败,必须回到历史仲裁(已在历史里),不得先报未提交
      expect(out.kind).toBe('committed');
      expect(p.facts).toEqual(['unknown', 'not_applied']);
      expect(await ids(b)).toEqual(['r-g1-v0', 'r-g2-v0']);
      c.checked('sticky_applied');
    });

    conform('FM06', async (c) => {
      let theirs: PublishOutcome | undefined;
      const b = await c.bench();
      await b.proc({ pid: 100 }).publish({ gen: 1, rev: 0 });
      const q = b.proc({ pid: 200 });
      const p = b.proc({
        pid: 101,
        at: {
          point: 'commit_response_lost',
          run: async () => void (theirs = await q.publish({ gen: 3, rev: 0 })),
        },
      });
      const out = await p.publish({ gen: 2, rev: 0 });
      expect(p.reached.has('commit_response_lost')).toBe(true);
      expect(theirs?.kind).toBe('committed');
      expect(out.kind).toBe('committed');
      expect(p.facts).toEqual(['unknown']);
      expect(await ids(b)).toEqual(['r-g1-v0', 'r-g2-v0', 'r-g3-v0']);
      c.checked('applied_after_other');
    });

    conform('FM12', async (c) => {
      // 响应丢失且助手退出:首次提交已生效;新会话重读历史 -> 已提交,不重发
      const b = await c.bench();
      await b.proc({ pid: 100 }).publish({ gen: 1, rev: 0 });
      const p = b.proc({
        pid: 101,
        exitHelper: true,
        at: { point: 'commit_response_lost', run: async () => undefined },
      });
      const out = await p.publish({ gen: 2, rev: 0 });
      expect(p.reached.has('commit_response_lost')).toBe(true);
      expect(out.kind).toBe('committed');
      expect(p.facts).toEqual(['unknown']);
      expect(await ids(b)).toEqual(['r-g1-v0', 'r-g2-v0']);
      c.checked('reread_applied');
      // 请求丢失且助手退出:原条件仍成立,但旧会话的证明不能在新会话上重发 -> 不确定,指针不变
      const before = await b.raw.pointer();
      const q = b.proc({
        pid: 102,
        exitHelper: true,
        at: { point: 'commit_request_lost', run: async () => undefined },
      });
      const out2 = await q.publish({ gen: 3, rev: 0 });
      expect(q.reached.has('commit_request_lost')).toBe(true);
      expect(out2.kind).toBe('committed_unconfirmed');
      expect(q.facts).toEqual(['unknown']);
      expect(await b.raw.pointer()).toBe(before);
      expect(await ids(b)).toEqual(['r-g1-v0', 'r-g2-v0']);
      c.checked('old_proof_refused');
      // 之后新进程照常发布
      expect((await b.proc({ pid: 103 }).publish({ gen: 4, rev: 0 })).kind).toBe('committed');
    });

    conform('FM13', async (c) => {
      const { b, p, out } = await committedTwo(c, 'commit_delayed', async (x) =>
        remoteOf(x).expireApproval(),
      );
      expect(out.kind).toBe('committed_unconfirmed');
      // 审批已过期:不重发;迟到的首次请求仍可能生效,如实归 unknown
      expect(p.facts).toEqual(['unknown']);
      expect(await ids(b)).toEqual(['r-g1-v0', 'r-g2-v0']);
      c.checked('unknown_no_resend');
    });

    conform('FM18', async (c) => {
      const b = await c.bench();
      const r = remoteOf(b);
      await b.proc({ pid: 100 }).publish({ gen: 1, rev: 0 });
      const ptr = await b.raw.pointer();
      const p = b.proc({
        pid: 101,
        at: { point: 'mid_upload', k: 2, run: async () => r.expireApproval() },
      });
      const out = await p.publish({ gen: 2, rev: 0 });
      expect(p.reached.has('mid_upload')).toBe(true);
      expect(out).toMatchObject({ kind: 'aborted', code: 'E_APPROVAL_DESTINATION' });
      expect(p.facts).toEqual([]);
      expect(await b.raw.pointer()).toBe(ptr);
      c.checked('refused_before_commit');
    });

    conform('FM07', async (c) => {
      const b = await c.bench();
      const r = remoteOf(b);
      await b.proc({ pid: 100 }).publish({ gen: 1, rev: 0 });
      const m = r.mirror('m1');
      const q = b.proc({ pid: 200 });
      await m.pull({
        at: { point: 'during_pull', run: async () => void (await q.publish({ gen: 2, rev: 0 })) },
      });
      expect(await ids(b)).toEqual(['r-g1-v0', 'r-g2-v0']);
      expect(m.localPointer()).toBe('r-g1-v0');
      const h = await m.reader().open();
      expect(h.release_id).toBe('r-g1-v0');
      for (const f of h.listFiles()) await h.readPage(f.path);
      await h.close();
      c.checked('pinned_consistent');
      await m.pull();
      expect(m.localPointer()).toBe('r-g2-v0');
      c.checked('next_pull');
    });

    conform('FM09', async (c) => {
      const b = await c.bench();
      const r = remoteOf(b);
      const a = r.allocators('d1');
      a.fault('response_lost');
      await expect(a.generation()).rejects.toMatchObject({ code: 'E_BACKEND_IO' });
      expect(await a.generation()).toBe(2);
      expect(await r.allocators('d2').generation()).toBe(3);
      c.checked('generation');
      a.fault('response_lost');
      await expect(a.revision(3)).rejects.toMatchObject({ code: 'E_BACKEND_IO' });
      expect(await a.revision(3)).toBe(1);
      c.checked('revision');
    });

    conform('FM10', async (c) => {
      const b = await c.bench();
      const r = remoteOf(b);
      const a = r.allocators('d1');
      a.fault('local_write');
      await expect(a.generation()).rejects.toBeDefined();
      expect(await a.generation()).toBe(2);
      expect(await r.allocators('d2').generation()).toBe(3);
      c.checked('generation');
      a.fault('local_write');
      await expect(a.revision(3)).rejects.toBeDefined();
      expect(await a.revision(3)).toBe(1);
      c.checked('revision');
    });

    conform('FM15', async (c) => {
      const b = await c.bench();
      const r = remoteOf(b);
      await b.proc({ pid: 100 }).publish({ gen: 1, rev: 0 });
      const m = r.mirror('m1');
      await m.pull();
      await b.proc({ pid: 101 }).publish({ gen: 2, rev: 0 });
      expect(await outcome(m.pull({ crash: 'during_mirror_install' }))).toMatchObject({
        ok: false,
      });
      expect(m.localPointer()).toBe('r-g1-v0');
      const h = await m.reader().open();
      expect(h.release_id).toBe('r-g1-v0');
      await h.close();
      c.checked('old_readable');
      // 期间远端推进,再崩一次:每个边界旧版仍可读,最终收敛
      await b.proc({ pid: 102 }).publish({ gen: 3, rev: 0 });
      expect(await outcome(m.pull({ crash: 'during_mirror_install' }))).toMatchObject({
        ok: false,
      });
      expect(m.localPointer()).toBe('r-g1-v0');
      const h2 = await m.reader().open();
      expect(h2.release_id).toBe('r-g1-v0');
      await h2.close();
      c.checked('twice_advanced');
      await m.pull();
      expect(m.localPointer()).toBe('r-g3-v0');
      const h3 = await m.reader().open();
      for (const f of h3.listFiles()) await h3.readPage(f.path);
      await h3.close();
      c.checked('converges');
    });

    conform('FM16', async (c) => {
      const b = await c.bench();
      const r = remoteOf(b);
      await b.proc({ pid: 100 }).publish({ gen: 1, rev: 0 });
      const m = r.mirror('m1');
      let inner: unknown;
      await m.pull({
        at: {
          point: 'during_pull',
          run: async () => {
            inner = await m.pull().then(
              () => 'ok',
              (e: { code?: string }) => e.code,
            );
          },
        },
      });
      expect(inner).toBe('E_BUILD_LOCKED');
      c.checked('pull_pull');
      const release = await m.holdLock();
      await expect(m.pull()).rejects.toMatchObject({ code: 'E_BUILD_LOCKED' });
      await release();
      await m.pull();
      c.checked('pull_build');
    });

    conform('FM17', async (c) => {
      const b = await c.bench();
      const r = remoteOf(b);
      await b.proc({ pid: 100 }).publish({ gen: 1, rev: 0 });
      const m = r.mirror('m1');
      await m.pull();
      const m2 = r.mirror('m2');
      await m2.pull();
      await r.forgeSameSeq();
      await expect(m.pull()).rejects.toMatchObject({
        code: 'E_STORE_CORRUPT',
        detail: { reason: 'remote_regressed' },
      });
      expect(m.localPointer()).toBe('r-g1-v0');
      c.checked('same_seq_other_digest');
      r.retarget();
      await expect(m2.pull()).rejects.toMatchObject({
        code: 'E_STORE_CORRUPT',
        detail: { reason: 'target_changed' },
      });
      c.checked('target_changed');
    });

    const timeout = harness.timeoutMs ?? 600_000;
    for (const id of applicable)
      it(`${id} ${TITLES[id]}`, { timeout }, ({ signal }) => run(id, signal));

    it('M-CONF-NO-SKIP:每个适用 ID 恰完成一次,必达注入点与检查点齐全', () => {
      // 汇总行先打:下面任一断言红时日志里仍有
      if (harness.redo !== undefined) {
        harness.redo.log(verdictLine(applicable, verdicts));
        expect(verdictOffenders(applicable, verdicts)).toEqual([]);
      }
      expect([...ledger.keys()].sort()).toEqual([...applicable].sort());
      for (const id of applicable) {
        // 失败 / 无结论的 ID 已由它自己的用例红了;这里只核通过的那些确实完整跑完
        if (harness.redo !== undefined && verdicts.get(id)?.[0] !== 'pass') continue;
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
