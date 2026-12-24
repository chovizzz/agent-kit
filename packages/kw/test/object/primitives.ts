/**
 * KW6 §20.6 对象原语 P1–P5 与权限矩阵拒绝项:**单一来源**的用例文件。各 harness 只提供「一个空命名空间」与
 * (object-real)同一命名空间在别的凭证下的视图;判定全部由真平台(或按 §20.6 实现的内存原语)作出,harness 不得
 * 模拟结果、跳过或改写用例。适用矩阵与检查点在独立冻结文件 `primitives.frozen.ts`。
 *
 * 断言只比较投影后的纯数据(code / reason / fact / 字节),不把原始错误对象交给断言库:断言失败时打印的差异里
 * 不会带出错误里可能夹带的凭证值;凭证不回显另由 `no_echo` 检查点按布尔判定。
 */
import { describe, expect, it } from 'vitest';
import type { ObjectStore, ObjectWrite } from '../../src/object/port.js';
import { probeConditionalWrite } from '../../src/object/publish-target.js';
import { utf8 } from '../../src/util/hash.js';
import {
  P3_PAGED_KEYS,
  P3_PAGED_MAX_UNKNOWN,
  P4_ROUNDS,
  P4_WRITERS,
  PRIM_FROZEN,
} from './primitives.frozen.js';
import type { PrimHarnessName } from './primitives.frozen.js';

/** 删除请求的应答:状态码与白名单内的服务端错误码(认不出的记 `other`,不带原文)。 */
export type DeleteAnswer = { status: number; code: string };

/** 只有真平台能判的视图(都落在同一个命名空间上)。 */
export type RealViews = {
  /** 发布者的访问标识配错误的签名值 / 不存在的访问标识。 */
  badValue: ObjectStore;
  badId: ObjectStore;
  /** 发布者凭证,发送时限 1 毫秒。 */
  tight: ObjectStore;
  /** 查询端凭证,版本桶。 */
  readerVersions: ObjectStore;
  /** 授权桶上的同名命名空间:发布者凭证 / 查询端凭证。 */
  publisherAuth: ObjectStore;
  readerAuth: ObjectStore;
  /** 查询端凭证签名的删除请求(版本桶,命名空间内的键)。 */
  readerDelete(key: string): Promise<DeleteAnswer>;
  /** 只拉取成员的凭证:版本桶 / 授权桶。 */
  pullVersions: ObjectStore;
  pullAuth: ObjectStore;
  /** 只拉取成员凭证签名的删除请求(版本桶,命名空间内的键)。 */
  pullDelete(key: string): Promise<DeleteAnswer>;
  /** 不得出现在任何错误文本里的值(凭证、账号标识、端点主机)。 */
  secrets: readonly string[];
};

export type Space = {
  /** 版本桶上的一个空命名空间,发布者凭证。 */
  store: ObjectStore;
  real?: RealViews;
};

export type PrimHarness = {
  name: PrimHarnessName;
  /** 单条用例超时;缺省 120_000。 */
  timeoutMs?: number;
  space(): Promise<Space>;
};

const text = (b: Uint8Array): string => new TextDecoder().decode(b);

type Settled = { ok: boolean; code?: string; reason?: string; raw: unknown };
async function settle(p: Promise<unknown>): Promise<Settled> {
  try {
    await p;
    return { ok: true, raw: undefined };
  } catch (e) {
    const x = e as { code?: unknown; detail?: { reason?: unknown } };
    return {
      ok: false,
      ...(typeof x.code === 'string' ? { code: x.code } : {}),
      ...(typeof x.detail?.reason === 'string' ? { reason: x.detail.reason } : {}),
      raw: e,
    };
  }
}
/**
 * 交给断言库的投影只含封闭枚举:认不出的 code / reason 一律变成 `<other>`,断言失败时打印的差异里不会出现
 * 被拼进错误的任意字符串(包括凭证)。
 */
const CODES: ReadonlySet<string> = new Set([
  'E_BACKEND_IO',
  'E_BACKEND_CREDENTIAL',
  'E_BACKEND_CAPABILITY',
  'E_CONFIG',
  'E_INTERNAL',
]);
const REASONS: ReadonlySet<string> = new Set([
  'auth',
  'timeout',
  'throttled',
  'network',
  'no_bucket',
  'http',
  'no_etag',
  'list_shape',
  'object_key',
  'object_real_guard',
]);
const enumOf = (v: string | undefined, known: ReadonlySet<string>): string | undefined =>
  v === undefined ? undefined : known.has(v) ? v : '<other>';
// MUTATION-ANCHOR: M-PRIM-SHAPE-ENUM
const shape = (s: Settled) => ({
  ok: s.ok,
  code: enumOf(s.code, CODES),
  reason: enumOf(s.reason, REASONS),
});
const AUTH = { ok: false, code: 'E_BACKEND_IO', reason: 'auth' };

/** 被拒的写在 P5 下必须是抛出的鉴权失败,不是「前置条件失败」结果值。 */
async function deniedWrite(p: Promise<ObjectWrite>): Promise<Settled> {
  const s = await settle(p);
  expect(shape(s)).toEqual(AUTH);
  return s;
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? '';
  } catch {
    return '';
  }
}

/** 错误的全部可见文本里不含任一配置值(只报布尔,不打印值)。 */
function expectNoEcho(errors: readonly Settled[], secrets: readonly string[]): void {
  expect(errors.length).toBeGreaterThan(0);
  expect(secrets.length).toBeGreaterThan(0);
  for (const s of errors) {
    const e = s.raw as { stack?: unknown; detail?: unknown } | undefined;
    const all = [String(e), String(e?.stack ?? ''), safeJson(e), safeJson(e?.detail)].join('\n');
    const leaked = secrets.filter((v) => v !== '' && all.includes(v)).length;
    expect(leaked, '错误文本带出了配置值(值不打印)').toBe(0);
  }
}

/**
 * 有界并发执行。首个失败后停止派发,并等已派发的全部收敛再抛出:用例失败时不会有迟到的写与清理并发。
 */
export async function pool<T>(
  n: number,
  jobs: ReadonlyArray<() => Promise<T>>,
  signal?: AbortSignal,
): Promise<T[]> {
  const out = new Array<T>(jobs.length);
  const failures: unknown[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, jobs.length) }, async () => {
      // 用例超时(signal 中止)后不再领取新任务
      while (failures.length === 0 && signal?.aborted !== true && next < jobs.length) {
        const i = next++;
        try {
          out[i] = await (jobs[i] as () => Promise<T>)();
        } catch (e) {
          failures.push(e);
        }
      }
    }),
  );
  if (failures.length > 0) throw failures[0];
  signal?.throwIfAborted();
  return out;
}

/** 同时发出的一批请求:全部收敛后才返回或抛出(不留在途请求)。 */
async function settledAll<T>(ps: ReadonlyArray<Promise<T>>): Promise<T[]> {
  const rs = await Promise.allSettled(ps);
  const bad = rs.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (bad !== undefined) throw bad.reason;
  return rs.map((r) => (r as PromiseFulfilledResult<T>).value);
}

const sorted = (xs: readonly string[]): string[] => [...xs].sort();

type Ctx = { space(): Promise<Space>; checked(name: string): void; signal: AbortSignal };
type Body = (c: Ctx) => Promise<void>;

function realOf(s: Space): RealViews {
  expect(s.real, 'object-real 必须提供真平台视图').toBeDefined();
  return s.real as RealViews;
}

/**
 * 结局为 `unknown` 的新键创建,按 §20.6 的口径由重读判定:读到了就核字节;没读到就再做一次条件创建,直到读到
 * 或尝试用尽(用尽即失败)。不把 `unknown` 当成已生效。
 */
export async function resolveUnknownCreate(
  store: ObjectStore,
  key: string,
  bytes: Uint8Array,
): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const got = await store.get(key);
    if (got !== null) {
      // MUTATION-ANCHOR: M-PRIM-PAGED-UNKNOWN
      expect(text(got.bytes), key).toBe(text(bytes));
      return;
    }
    // 结局不论(applied / precondition_failed / unknown),下一轮重读为准
    await store.createIfAbsent(key, bytes);
  }
  const last = await store.get(key);
  expect(last === null ? null : text(last.bytes), `${key}: unknown 后三次重读与重建仍无对象`).toBe(
    text(bytes),
  );
}

/** 对版本桶只读的角色:读与列举放行,条件写、条件替换与删除都拒,对象不变。 */
async function readOnlyVersionBucket(
  c: Ctx,
  s: Space,
  view: ObjectStore,
  del: (key: string) => Promise<DeleteAnswer>,
  secrets: readonly string[],
): Promise<void> {
  expect(await s.store.createIfAbsent('mx/v', utf8('orig'))).toEqual({ fact: 'applied' });
  const orig = await s.store.get('mx/v');
  const seen = await view.get('mx/v');
  expect(seen === null ? null : text(seen.bytes)).toBe('orig');
  c.checked('get_allowed');
  expect(await view.list('mx/')).toEqual(['mx/v']);
  c.checked('list_allowed');
  const errors: Settled[] = [];
  errors.push(await deniedWrite(view.createIfAbsent('mx/new', utf8('evil'))));
  c.checked('create_denied');
  errors.push(await deniedWrite(view.replaceIfMatch('mx/v', orig!.etag, utf8('evil'))));
  c.checked('replace_denied');
  // 只认「无权」:签名错(SignatureDoesNotMatch)也是 403,但说明不了角色没有删除权
  expect(await del('mx/v')).toEqual({ status: 403, code: 'AccessDenied' });
  c.checked('delete_denied');
  const after = await s.store.get('mx/v');
  expect(after === null ? null : text(after.bytes)).toBe('orig');
  expect(after!.etag).toBe(orig!.etag);
  expect(await s.store.get('mx/new')).toBeNull();
  c.checked('bytes_unchanged');
  expectNoEcho(errors, secrets);
  c.checked('no_echo');
}

/** 对授权桶无权的角色:读、列举、条件写都拒(鉴权失败),授权桶上什么也没写下(由查询端核对)。 */
async function noAccessAuthBucket(c: Ctx, r: RealViews, view: ObjectStore): Promise<void> {
  const errors: Settled[] = [];
  const get = await settle(view.get('mx/k'));
  expect(shape(get)).toEqual(AUTH);
  errors.push(get);
  c.checked('get_denied');
  const list = await settle(view.list(''));
  expect(shape(list)).toEqual(AUTH);
  errors.push(list);
  c.checked('list_denied');
  errors.push(await deniedWrite(view.createIfAbsent('mx/k', utf8('evil'))));
  c.checked('create_denied');
  expect(await r.readerAuth.get('mx/k')).toBeNull();
  expect(await r.readerAuth.list('')).toEqual([]);
  c.checked('nothing_written');
  expectNoEcho(errors, r.secrets);
  c.checked('no_echo');
}

export function describeObjectPrimitives(harness: PrimHarness): void {
  const applicable = Object.entries(PRIM_FROZEN)
    .filter(([, c]) => c.applies.includes(harness.name))
    .map(([id]) => id);
  const ledger = new Map<string, { done: number; checks: Set<string> }>();
  const bodies = new Map<string, Body>();
  const prim = (id: string, body: Body): void => {
    if (!applicable.includes(id)) return;
    bodies.set(id, body);
  };
  const run = async (id: string, signal: AbortSignal): Promise<void> => {
    const body = bodies.get(id);
    expect(body, `${id} 没有登记用例体`).toBeDefined();
    const e = ledger.get(id) ?? { done: 0, checks: new Set<string>() };
    ledger.set(id, e);
    await body!({
      space: () => harness.space(),
      checked: (n) => void e.checks.add(n),
      signal,
    });
    signal.throwIfAborted(); // 超时后才跑完的用例体不算完成
    e.done++; // 只在最后一个业务断言之后记
  };

  describe(`对象原语 P1–P5 与权限矩阵 [${harness.name}]`, { shuffle: false }, () => {
    prim('P1', async (c) => {
      const { store } = await c.space();
      expect(await store.createIfAbsent('p1/k', utf8('one'))).toEqual({ fact: 'applied' });
      c.checked('created');
      expect(await store.createIfAbsent('p1/k', utf8('two'))).toEqual({
        fact: 'precondition_failed',
      });
      c.checked('second_refused');
      const got = await store.get('p1/k');
      expect(got === null ? null : text(got.bytes)).toBe('one');
      c.checked('bytes_unchanged');
      expect(await store.replaceIfMatch('p1/k', got!.etag, utf8('three'))).toEqual({
        fact: 'applied',
      });
      expect(await store.createIfAbsent('p1/k', utf8('four'))).toEqual({
        fact: 'precondition_failed',
      });
      const after = await store.get('p1/k');
      expect(after === null ? null : text(after.bytes)).toBe('three');
      c.checked('refused_after_replace');
    });

    prim('P2', async (c) => {
      const { store } = await c.space();
      expect(await store.createIfAbsent('p2/k', utf8('v1'))).toEqual({ fact: 'applied' });
      const v1 = await store.get('p2/k');
      expect(await store.replaceIfMatch('p2/k', v1!.etag, utf8('v2'))).toEqual({
        fact: 'applied',
      });
      c.checked('read_tag_applied');
      // 读到 v1 之后对象已变:旧标签不再成立
      expect(await store.replaceIfMatch('p2/k', v1!.etag, utf8('v3'))).toEqual({
        fact: 'precondition_failed',
      });
      c.checked('stale_tag_refused');
      expect(await store.replaceIfMatch('p2/k', '"0"', utf8('v4'))).toEqual({
        fact: 'precondition_failed',
      });
      c.checked('forged_tag_refused');
      const v2 = await store.get('p2/k');
      expect(await store.replaceIfMatch('p2/absent', v2!.etag, utf8('x'))).toEqual({
        fact: 'precondition_failed',
      });
      expect(await store.get('p2/absent')).toBeNull();
      c.checked('absent_refused');
      expect(v2 === null ? null : text(v2.bytes)).toBe('v2');
      expect(v2!.etag).not.toBe(v1!.etag);
      c.checked('bytes_after');
    });

    prim('P3', async (c) => {
      const { store } = await c.space();
      expect(await store.createIfAbsent('p3/a', utf8('a1'))).toEqual({ fact: 'applied' });
      const a = await store.get('p3/a');
      expect(a === null ? null : text(a.bytes)).toBe('a1');
      c.checked('get_after_create');
      expect(await store.list('p3/')).toEqual(['p3/a']);
      c.checked('list_after_create');
      expect(await store.replaceIfMatch('p3/a', a!.etag, utf8('a2'))).toEqual({
        fact: 'applied',
      });
      const a2 = await store.get('p3/a');
      expect(a2 === null ? null : text(a2.bytes)).toBe('a2');
      c.checked('get_after_replace');
      expect(await store.createIfAbsent('p3/b', utf8('b1'))).toEqual({ fact: 'applied' });
      expect(await store.createIfAbsent('p3x', utf8('x'))).toEqual({ fact: 'applied' });
      expect(sorted(await store.list('p3/'))).toEqual(['p3/a', 'p3/b']);
      expect(sorted(await store.list('p3'))).toEqual(['p3/a', 'p3/b', 'p3x']);
      expect(await store.list('p3/none/')).toEqual([]);
      c.checked('list_exact_set');
    });

    prim('P3_PAGED', async (c) => {
      const { store } = await c.space();
      const keys = Array.from(
        { length: P3_PAGED_KEYS },
        (_, i) => `paged/k-${String(i).padStart(5, '0')}`,
      );
      const facts = await pool(
        16,
        keys.map((k) => () => store.createIfAbsent(k, utf8('x'))),
        c.signal,
      );
      // 新键不可能已存在:前置条件失败一个都不许有
      expect(facts.filter((f) => f.fact === 'precondition_failed')).toEqual([]);
      const unknown = keys.filter((_, i) => facts[i]!.fact === 'unknown');
      console.log(
        `PRIM-STAT ${harness.name} P3_PAGED keys=${keys.length} unknown=${unknown.length}`,
      );
      expect(unknown.length, 'unknown 过多:不是偶发').toBeLessThanOrEqual(P3_PAGED_MAX_UNKNOWN);
      for (const k of unknown) {
        c.signal.throwIfAborted(); // 用例超时后不再发写
        await resolveUnknownCreate(store, k, utf8('x'));
      }
      const listed = await store.list('paged/');
      expect(listed.length).toBe(P3_PAGED_KEYS);
      expect(sorted(listed)).toEqual(keys);
      c.checked('list_paged');
    });

    prim('P4_CREATE', async (c) => {
      const { store } = await c.space();
      let unknown = 0;
      for (let round = 0; round < P4_ROUNDS; round++) {
        c.signal.throwIfAborted();
        const key = `p4c/${round}`;
        const results = await settledAll(
          Array.from({ length: P4_WRITERS }, (_, i) =>
            store.createIfAbsent(key, utf8(`writer-${i}`)),
          ),
        );
        const winners = results.flatMap((r, i) => (r.fact === 'applied' ? [i] : []));
        expect(winners.length, `round ${round}`).toBe(1);
        unknown += results.filter((r) => r.fact === 'unknown').length;
        c.checked('create_one_winner');
        const got = await store.get(key);
        expect(got === null ? null : text(got.bytes)).toBe(`writer-${winners[0]}`);
        c.checked('create_winner_bytes');
      }
      console.log(
        `PRIM-STAT ${harness.name} P4_CREATE writers=${P4_WRITERS} rounds=${P4_ROUNDS} unknown=${unknown}`,
      );
    });

    prim('P4_REPLACE', async (c) => {
      const { store } = await c.space();
      let unknown = 0;
      for (let round = 0; round < P4_ROUNDS; round++) {
        c.signal.throwIfAborted();
        const key = `p4r/${round}`;
        expect(await store.createIfAbsent(key, utf8('base'))).toEqual({ fact: 'applied' });
        const base = await store.get(key);
        const results = await settledAll(
          Array.from({ length: P4_WRITERS }, (_, i) =>
            store.replaceIfMatch(key, base!.etag, utf8(`writer-${i}`)),
          ),
        );
        const winners = results.flatMap((r, i) => (r.fact === 'applied' ? [i] : []));
        expect(winners.length, `round ${round}`).toBe(1);
        unknown += results.filter((r) => r.fact === 'unknown').length;
        c.checked('replace_one_winner');
        const got = await store.get(key);
        expect(got === null ? null : text(got.bytes)).toBe(`writer-${winners[0]}`);
        c.checked('replace_winner_bytes');
      }
      console.log(
        `PRIM-STAT ${harness.name} P4_REPLACE writers=${P4_WRITERS} rounds=${P4_ROUNDS} unknown=${unknown}`,
      );
    });

    prim('P5_AUTH', async (c) => {
      const s = await c.space();
      const r = realOf(s);
      expect(await s.store.createIfAbsent('p5/k', utf8('good'))).toEqual({ fact: 'applied' });
      const good = await s.store.get('p5/k');
      const errors: Settled[] = [];
      for (const [view, check] of [
        [r.badValue, 'bad_value_auth'],
        [r.badId, 'bad_id_auth'],
      ] as const) {
        // 逐个发出:同时发出时先到的拒绝之外,另一个可能成为未处理的拒绝
        for (const op of [() => view.get('p5/k'), () => view.list('p5/')]) {
          const got = await settle(op());
          expect(shape(got)).toEqual(AUTH);
          errors.push(got);
        }
        // 键已存在、标签正确:鉴权失败必须报鉴权,不能看成「前置条件失败」或「已生效」
        errors.push(await deniedWrite(view.createIfAbsent('p5/k', utf8('evil'))));
        errors.push(await deniedWrite(view.replaceIfMatch('p5/k', good!.etag, utf8('evil'))));
        errors.push(await deniedWrite(view.createIfAbsent('p5/new', utf8('evil'))));
        c.checked(check);
      }
      const after = await s.store.get('p5/k');
      expect(after === null ? null : text(after.bytes)).toBe('good');
      expect(after!.etag).toBe(good!.etag);
      expect(await s.store.get('p5/new')).toBeNull();
      c.checked('nothing_written');
      expectNoEcho(errors, r.secrets);
      c.checked('no_echo');
    });

    prim('P5_TIMEOUT', async (c) => {
      const s = await c.space();
      const r = realOf(s);
      const read = await settle(r.tight.get('p5t/k'));
      expect(shape(read)).toEqual({ ok: false, code: 'E_BACKEND_IO', reason: 'timeout' });
      c.checked('read_timeout');
      expect(await r.tight.createIfAbsent('p5t/k', utf8('x'))).toEqual({ fact: 'unknown' });
      c.checked('write_unknown');
      expectNoEcho([read], r.secrets);
      c.checked('no_echo');
    });

    prim('PROBE', async (c) => {
      const { store } = await c.space();
      await probeConditionalWrite(store, `prim-${harness.name}`);
      expect(await store.list('probe/')).toEqual([`probe/prim-${harness.name}`]);
      c.checked('probe_passes');
    });

    prim('MX_PUBLISHER_AUTH_BUCKET', async (c) => {
      const r = realOf(await c.space());
      await noAccessAuthBucket(c, r, r.publisherAuth);
    });

    prim('MX_READER_VERSION_BUCKET', async (c) => {
      const s = await c.space();
      const r = realOf(s);
      await readOnlyVersionBucket(c, s, r.readerVersions, r.readerDelete, r.secrets);
    });

    prim('MX_PULL_VERSION_BUCKET', async (c) => {
      const s = await c.space();
      const r = realOf(s);
      await readOnlyVersionBucket(c, s, r.pullVersions, r.pullDelete, r.secrets);
    });

    prim('MX_PULL_AUTH_BUCKET', async (c) => {
      const r = realOf(await c.space());
      await noAccessAuthBucket(c, r, r.pullAuth);
    });

    prim('MX_READER_AUTH_BUCKET', async (c) => {
      const s = await c.space();
      const r = realOf(s);
      expect(await r.readerAuth.get('mx/a')).toBeNull();
      c.checked('get_allowed');
      expect(await r.readerAuth.list('')).toEqual([]);
      c.checked('list_allowed');
      const denied = await deniedWrite(r.readerAuth.createIfAbsent('mx/a', utf8('evil')));
      c.checked('create_denied');
      expect(await r.readerAuth.get('mx/a')).toBeNull();
      c.checked('nothing_written');
      expectNoEcho([denied], r.secrets);
      c.checked('no_echo');
    });

    const timeout = harness.timeoutMs ?? 120_000;
    for (const id of applicable) it(id, { timeout }, ({ signal }) => run(id, signal));

    it('M-PRIM-NO-SKIP:每个适用 ID 恰完成一次,检查点齐全', () => {
      expect(applicable.length).toBeGreaterThan(0);
      expect([...ledger.keys()].sort()).toEqual([...applicable].sort());
      for (const id of applicable) {
        const e = ledger.get(id)!;
        // MUTATION-ANCHOR: M-PRIM-NO-SKIP
        expect(e.done, id).toBe(1);
        expect([...e.checks].sort(), id).toEqual([...PRIM_FROZEN[id]!.checks].sort());
      }
    });
  });
}
