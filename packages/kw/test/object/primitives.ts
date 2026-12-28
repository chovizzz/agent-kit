/**
 * KW6 §20.6 对象原语 P1–P5 与权限矩阵拒绝项:**单一来源**的用例文件。各 harness 只提供「一个空命名空间」与
 * (object-real)同一命名空间在别的凭证下的视图;判定全部由真平台(或按 §20.6 实现的内存原语)作出,harness 不得
 * 模拟结果、跳过或改写用例。适用矩阵与检查点在独立冻结文件 `primitives.frozen.ts`。
 *
 * 断言只比较投影后的纯数据(code / reason / fact / 字节),不把原始错误对象交给断言库:断言失败时打印的差异里
 * 不会带出错误里可能夹带的凭证值;凭证不回显另由 `no_echo` 检查点按布尔判定。
 */
import { types } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { ObjectStore } from '../../src/object/port.js';
import { probeConditionalWrite } from '../../src/object/publish-target.js';
import { utf8 } from '../../src/util/hash.js';
import {
  P3_PAGED_KEYS,
  P3_PAGED_MAX_UNKNOWN,
  P4_ROUNDS,
  P4_WRITERS,
  PRIM_FROZEN,
} from './primitives.frozen.js';
import type { PrimCase, PrimHarnessName } from './primitives.frozen.js';

/** 平台应答的投影:状态码与白名单内的服务端错误码(认不出的记 `other`,无错误码 `-`,不带原文)。 */
export type PlatformAnswer = { readonly status: number; readonly code: string };
/** 删除请求的应答。 */
export type DeleteAnswer = PlatformAnswer;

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
  /** 只拉取成员凭证签名的删除请求(授权桶,命名空间内的键)。 */
  pullAuthDelete(key: string): Promise<DeleteAnswer>;
  /** 不得出现在任何错误文本里的值(凭证、账号标识、端点主机)。 */
  secrets: readonly string[];
  /** 取走经该视图最近一次收到的平台应答(取后清空);没有应答(传输失败 / 未发出)-> undefined。 */
  takeAnswer(view: ObjectStore): PlatformAnswer | undefined;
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

/** 逐字节相等(不经解码:不同的非法 UTF-8 序列解码后都是替换字符)。 */
export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

type Settled = { ok: boolean; code?: string; reason?: string; raw: unknown };
type Fields = { code?: string; reason?: string };
/**
 * 错误的 code 与 detail.reason(只取字符串)。全函数:读属性失败(取值器抛错、Proxy 陷阱抛错)不外抛,
 * 返回 `null`——二次错误可能带着任意文本,不能让它越过调用方的脱敏。
 */
function settledFields(e: unknown): Fields | null {
  try {
    if (types.isProxy(e)) return null;
    const x = (e ?? {}) as { code?: unknown; detail?: unknown };
    const code = x.code;
    const detail = x.detail;
    const reason =
      typeof detail === 'object' && detail !== null
        ? (detail as { reason?: unknown }).reason
        : undefined;
    return {
      ...(typeof code === 'string' ? { code } : {}),
      ...(typeof reason === 'string' ? { reason } : {}),
    };
  } catch {
    return null;
  }
}
async function settle(p: Promise<unknown>): Promise<Settled> {
  try {
    await p;
    return { ok: true, raw: undefined };
  } catch (e) {
    // 读不了的错误不带 code / reason:断言按投影失败,不带原文
    return { ok: false, ...(settledFields(e) ?? {}), raw: e };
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

/**
 * 拒绝原因(实测 12-24):角色无权 = 403 `AccessDenied`;签名值错 = 403 `SignatureDoesNotMatch`;两者在生产分类里都是
 * `auth`,但权限矩阵只认前者——签错的请求说明不了角色没有这项权限。
 */
export const NO_PERMISSION: PlatformAnswer = { status: 403, code: 'AccessDenied' };
export const BAD_SIGNATURE: PlatformAnswer = { status: 403, code: 'SignatureDoesNotMatch' };
/** 不存在的(等长)访问标识:平台的具体拒绝码未经实测钉死,只认鉴权类拒绝;参数错误(400)不算。 */
const UNKNOWN_ID_CODES: ReadonlySet<string> = new Set([
  'InvalidAccessKeyId',
  'AccessDenied',
  'Unauthorized',
  'SignatureDoesNotMatch',
]);
export type AnswerCheck = (a: PlatformAnswer | undefined) => void;
export const answerIs =
  (want: PlatformAnswer): AnswerCheck =>
  (a) =>
    expect(a, '平台应答').toEqual(want);
const unknownIdAnswer: AnswerCheck = (a) => {
  expect(a, '平台应答').toBeDefined();
  expect([401, 403], '平台应答状态').toContain(a!.status);
  expect(UNKNOWN_ID_CODES.has(a!.code), `平台应答错误码 ${a!.code}`).toBe(true);
};

/**
 * 被拒的操作:必须是抛出的鉴权失败(不是「前置条件失败」结果值或「已生效」),且平台给的拒绝原因符合 `want`。
 * 逐个调用(`op` 是函数):不会有同时在途的另一个拒绝变成未处理。
 */
export async function denied(
  r: Pick<RealViews, 'takeAnswer'>,
  view: ObjectStore,
  op: () => Promise<unknown>,
  want: AnswerCheck,
): Promise<Settled> {
  r.takeAnswer(view);
  const s = await settle(op());
  expect(shape(s)).toEqual(AUTH);
  // MUTATION-ANCHOR: M-PRIM-DENY-REASON
  want(r.takeAnswer(view));
  return s;
}

/** 不回显检查的遍历上限:对象图深度(根为 0)与对象节点数;超出仍有没看的值即「看不全」。 */
const NOECHO_MAX_DEPTH = 5;
const NOECHO_MAX_NODES = 64;
/** 单个对象的自有键数、单个 Map / Set 的条目数上限(超出即看不全)。 */
const NOECHO_MAX_KEYS = 1024;
/** 内建集合的读取一律用内建方法(不用被检查对象自己的迭代器:子类可以覆写它来藏条目)。 */
const mapSize = Object.getOwnPropertyDescriptor(Map.prototype, 'size')!.get!;
const setSize = Object.getOwnPropertyDescriptor(Set.prototype, 'size')!.get!;
const mapForEach = Map.prototype.forEach;
const setForEach = Set.prototype.forEach;
/** 二进制视图的缓冲区、偏移、长度同样用内建取值器读(自有属性可以遮蔽 `buffer` 等,让检查器解码别的字节)。 */
const getterOf = (proto: object, name: string): ((this: unknown) => unknown) =>
  Object.getOwnPropertyDescriptor(proto, name)!.get! as (this: unknown) => unknown;
const TYPED_ARRAY_PROTO = Object.getPrototypeOf(Uint8Array.prototype) as object;
const VIEW_GETTERS = {
  typed: ['buffer', 'byteOffset', 'byteLength', 'length'].map((n) =>
    getterOf(TYPED_ARRAY_PROTO, n),
  ),
  data: ['buffer', 'byteOffset', 'byteLength'].map((n) => getterOf(DataView.prototype, n)),
};
/**
 * 视图的字节与下标个数(内建取值器,按内部槽)。`whole` 是整个底层缓冲区:视图外的字节经 `.buffer` 同样可读,
 * 只看视图会把零长度子视图背后的整段内容判成「已看全」。
 */
function viewBytes(v: ArrayBufferView): { bytes: Uint8Array; whole: Uint8Array; indexed: number } {
  const typed = types.isTypedArray(v);
  const [buffer, offset, length, count] = (typed ? VIEW_GETTERS.typed : VIEW_GETTERS.data).map(
    (g) => Reflect.apply(g, v, []),
  );
  return {
    bytes: new Uint8Array(buffer as ArrayBufferLike, offset as number, length as number),
    whole: new Uint8Array(buffer as ArrayBufferLike),
    indexed: typed ? (count as number) : 0,
  };
}
/** 类型化数组的下标键(按字节解码看过,不逐个当属性读)。 */
const isIndexKey = (k: string | symbol, length: number): boolean =>
  typeof k === 'string' && /^(?:0|[1-9]\d*)$/.test(k) && Number(k) < length;
/** 内建原型:原型链走到这里为止(其上的取值器与方法不读)。 */
const BUILTIN_PROTOS: ReadonlySet<unknown> = new Set(
  [
    Object,
    Function,
    Array,
    Error,
    TypeError,
    RangeError,
    SyntaxError,
    ReferenceError,
    EvalError,
    URIError,
    AggregateError,
    Map,
    Set,
    Date,
    RegExp,
    Promise,
    ArrayBuffer,
    DataView,
    Object.getPrototypeOf(Uint8Array) as object,
    Uint8Array,
  ].map((c) => (c as { prototype: unknown }).prototype),
);

/**
 * 错误的全部可见文本与「是否看全」,分两个阶段:
 * 1. 只按属性描述符取数据(不执行被检查对象自己的任何代码):自有属性(含不可枚举的 `message` / `stack` / `cause` /
 *    `errors` 与 symbol 键)、非内建原型上的数据、Map / Set 条目(内建方法按内部槽读)、二进制视图的字节(内建取值器),
 *    从入口可达的整个数据子图当场记下(广度,至多 5 层、64 个对象)。
 * 2. 再执行会跑对象自己代码的读取:取值器(自有的与非内建原型上的)、字符串化、JSON 序列化;取到的对象当场按第 1 步
 *    整图记下,才执行下一个。任何取值器都来不及删改此前已可达的数据。
 * `complete` 为 false:有读取抛错(循环引用使序列化失败、取值器抛错)、遇到 Proxy 或弱集合、超出上限仍有没看的——
 * 看不全就不能断言没带出配置值(fail-closed)。
 */
export function inspectError(e: unknown): { text: string; complete: boolean } {
  const parts: string[] = [];
  let complete = true;
  const add = (f: () => string | undefined): void => {
    try {
      parts.push(f() ?? '');
    } catch {
      complete = false;
    }
  };
  const isObj = (v: unknown): v is object =>
    (typeof v === 'object' && v !== null) || typeof v === 'function';
  const addBytes = (bytes: Uint8Array): void => {
    add(() => new TextDecoder().decode(bytes));
    add(() => Buffer.from(bytes).toString('latin1'));
  };
  const seen = new Set<object>();
  /** 第 2 阶段的读取(会执行被检查对象自己的代码),与取到的值所在的层。 */
  const userReads: Array<{ read: () => unknown; depth: number }> = [];

  /** 第 1 阶段:从 `root` 起只按描述符取数据,整个可达的数据子图当场记下。 */
  const capture = (root: unknown, rootDepth: number): void => {
    let level: unknown[] = [root];
    for (let depth = rootDepth; level.length > 0; depth++) {
      const next: unknown[] = [];
      const take = (v: unknown): void => {
        if (isObj(v)) next.push(v);
        else add(() => String(v));
      };
      for (const cur of level) {
        if (!isObj(cur)) {
          add(() => String(cur));
          continue;
        }
        if (seen.has(cur)) continue;
        // MUTATION-ANCHOR: M-PRIM-NOECHO-LIMIT
        if (depth >= NOECHO_MAX_DEPTH || seen.size >= NOECHO_MAX_NODES) {
          complete = false;
          continue;
        }
        seen.add(cur);
        // Proxy 可以对各种读取给出不同的答案,弱集合的内容读不到:都算看不全
        if (types.isProxy(cur) || types.isWeakMap(cur) || types.isWeakSet(cur)) {
          complete = false;
          continue;
        }
        const later = (read: () => unknown): void =>
          void userReads.push({ read, depth: depth + 1 });
        try {
          // 二进制内容按字节解码是附加的一项:其上的其它属性(如不可枚举的 cause)照样往下看
          let indexed = 0;
          if (types.isArrayBufferView(cur)) {
            const view = viewBytes(cur);
            // MUTATION-ANCHOR: M-PRIM-NOECHO-VIEW-BUFFER
            addBytes(view.whole);
            indexed = view.indexed;
          } else if (types.isAnyArrayBuffer(cur)) addBytes(new Uint8Array(cur));
          const keys = Reflect.ownKeys(cur).filter((k) => !isIndexKey(k, indexed));
          if (keys.length > NOECHO_MAX_KEYS) complete = false;
          for (const k of keys.slice(0, NOECHO_MAX_KEYS)) {
            add(() => String(k));
            const d = Reflect.getOwnPropertyDescriptor(cur, k);
            if (d === undefined) continue;
            // MUTATION-ANCHOR: M-PRIM-NOECHO-GRAPH
            if ('value' in d) take(d.value);
            else if (d.get !== undefined) {
              const get = d.get;
              later(() => Reflect.apply(get, cur, []));
            }
          }
          // 内建集合按内部槽读(子类覆写的迭代器 / forEach 不用);条目数超上限即看不全、不读
          if (types.isMap(cur) || types.isSet(cur)) {
            const isMap = types.isMap(cur);
            const size = Reflect.apply(isMap ? mapSize : setSize, cur, []) as number;
            // MUTATION-ANCHOR: M-PRIM-NOECHO-COLLECTION
            if (size > NOECHO_MAX_KEYS) complete = false;
            else if (isMap)
              Reflect.apply(mapForEach, cur, [
                (v: unknown, k: unknown) => {
                  take(k);
                  take(v);
                },
              ]);
            else Reflect.apply(setForEach, cur, [(v: unknown) => take(v)]);
          }
          // 非内建原型上的数据(方法除外)当场记下,取值器按本对象排进第 2 阶段
          let proto: unknown = Object.getPrototypeOf(cur);
          for (let hop = 0; proto !== null && !BUILTIN_PROTOS.has(proto); hop++) {
            if (hop >= 4 || types.isProxy(proto)) {
              complete = false;
              break;
            }
            const p = proto as object;
            const protoKeys = Reflect.ownKeys(p);
            if (protoKeys.length > NOECHO_MAX_KEYS) complete = false;
            for (const k of protoKeys.slice(0, NOECHO_MAX_KEYS)) {
              if (k === 'constructor') continue;
              const d = Reflect.getOwnPropertyDescriptor(p, k);
              if (d === undefined) continue;
              if ('value' in d) {
                if (typeof d.value !== 'function') take(d.value);
              } else if (d.get !== undefined) {
                const get = d.get;
                later(() => Reflect.apply(get, cur, []));
              }
            }
            proto = Object.getPrototypeOf(p);
          }
          // 字符串化与 JSON 序列化会执行对象自己的 toString / toJSON / 取值器:同样排进第 2 阶段
          later(() => String(cur));
          later(() => JSON.stringify(cur));
        } catch {
          complete = false;
        }
      }
      level = next;
    }
  };

  capture(e, 0);
  for (let i = 0; i < userReads.length; i++) {
    const r = userReads[i] as { read: () => unknown; depth: number };
    let v: unknown;
    try {
      v = r.read();
    } catch {
      complete = false;
      continue;
    }
    // 取到的对象当场整图记下,才执行下一个读取
    if (isObj(v)) capture(v, r.depth);
    else add(() => String(v));
  }
  return { text: parts.join('\n'), complete };
}

export const errorText = (e: unknown): string => inspectError(e).text;

/**
 * 错误的全部可见文本里不含任一配置值(只报布尔,不打印值)。看不全的错误按失败处理(fail-closed)。
 */
export function expectNoEcho(
  errors: readonly { raw: unknown }[],
  secrets: readonly string[],
): void {
  expect(errors.length).toBeGreaterThan(0);
  expect(secrets.length).toBeGreaterThan(0);
  for (const s of errors) {
    const seen = inspectError(s.raw);
    // MUTATION-ANCHOR: M-PRIM-NOECHO-COMPLETE
    expect(seen.complete, '错误有字段转不成文本,无法核对不回显').toBe(true);
    const leaked = secrets.filter((v) => v !== '' && seen.text.includes(v)).length;
    expect(leaked, '错误文本带出了配置值(值不打印)').toBe(0);
  }
}

/**
 * 本套件断言失败抛出的错误类(由一次必败的断言取到;取不到则为空,断言失败也一律脱敏)。只认这个类本身,
 * 不按名字认:被测代码或依赖抛出的同名错误不放行。
 */
const ASSERTION_CLASSES: ReadonlySet<unknown> = new Set(
  [() => expect(0).toBe(1), () => expect({ a: 0 }).toEqual({ a: 1 })].flatMap((f) => {
    try {
      f();
    } catch (e) {
      return e instanceof Error ? [e.constructor] : [];
    }
    return [];
  }),
);
/**
 * 来源标记:断言库的构造函数把 `message` 定义成自有的可枚举数据属性、`name` 留在类原型上;`new Error(x)` 换原型
 * 得到的对象 `message` 不可枚举。(蓄意逐个伪造属性描述符不在此防护内。)
 */
const constructedByAssertionClass = (e: object): boolean =>
  Object.getOwnPropertyDescriptor(e, 'message')?.enumerable === true && !Object.hasOwn(e, 'name');
/** `e` 是不是本套件断言库抛出的断言失败(按类与来源标记,不按名字)。 */
export const isSuiteAssertion = (e: unknown): boolean => {
  // 全函数:判类本身抛错(Proxy 陷阱、原型上的取值器)按「不是」处理;只认真错误对象(不认 Proxy 与仿造原型的对象)
  try {
    return (
      !types.isProxy(e) &&
      types.isNativeError(e) &&
      e instanceof Error &&
      ASSERTION_CLASSES.has(Object.getPrototypeOf(e)?.constructor) &&
      // MUTATION-ANCHOR: M-PRIM-SANITIZE-ORIGIN
      constructedByAssertionClass(e)
    );
  } catch {
    return false;
  }
};

/**
 * 用例体里意外抛出的非断言错误换成只含封闭枚举的错误再交给测试框架:原错误(及其 `cause`)不进报告。
 * 断言失败原样上抛(断言只比较投影后的纯数据)。全函数:读原错误时再抛的错误(取值器、Proxy 陷阱)也不外抛,
 * 退回固定文本 `unexpected error: uninspectable`。
 */
export function sanitizeUnexpected(e: unknown, abortReason?: unknown): unknown {
  // 用例超时的中止只认本用例信号的原因对象本身(不按名字认)
  if (abortReason !== undefined && e === abortReason) return e;
  // 断言失败原样上抛:断言只比较投影后的纯数据与布尔值。只认断言库的类本身,同名的别的错误照样脱敏
  // MUTATION-ANCHOR: M-PRIM-SANITIZE-CLASS
  if (isSuiteAssertion(e)) return e;
  const f = settledFields(e);
  // MUTATION-ANCHOR: M-PRIM-SANITIZE-TOTAL
  if (f === null) return new Error('unexpected error: uninspectable');
  const s = shape({ ok: false, ...f, raw: undefined });
  return new Error(`unexpected error: code=${s.code ?? '-'} reason=${s.reason ?? '-'}`);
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
/**
 * 交给断言库的只有投影:写结果投影成封闭枚举(多出任何字段也算 `<other>`),对象内容与键集合只给比较结果的布尔。
 * 后端回归时把签名头或错误正文塞进返回值,失败报告里也不会出现它们。
 */
const WRITE_FACTS: ReadonlySet<string> = new Set(['applied', 'precondition_failed', 'unknown']);
export function factOf(w: unknown): string {
  if (typeof w !== 'object' || w === null) return '<other>';
  const keys = Object.keys(w);
  const f = (w as { fact?: unknown }).fact;
  return keys.length === 1 && typeof f === 'string' && WRITE_FACTS.has(f) ? f : '<other>';
}
/** 读到的对象存在且字节等于 `want` 的 UTF-8 编码。 */
export const bytesAre = (v: { bytes: Uint8Array } | null, want: string): boolean =>
  v !== null && sameBytes(v.bytes, utf8(want));
/** 两个键集合相同(不计顺序、不许重复)。 */
export function sameKeys(got: readonly string[], want: readonly string[]): boolean {
  const a = sorted(got);
  const b = sorted(want);
  return a.length === b.length && a.every((k, i) => k === b[i]);
}
/** 对象不应存在:只断言布尔(失败时不把读到的字节与标签交给断言库)。 */
async function expectAbsent(p: Promise<unknown>, what: string): Promise<void> {
  expect((await p) === null, `${what}: 对象不应存在`).toBe(true);
}
/** 列举应为空:只断言个数(失败时不打印键)。 */
async function expectEmptyList(p: Promise<readonly string[]>, what: string): Promise<void> {
  expect((await p).length, `${what}: 列举应为空`).toBe(0);
}

export type Ctx = { space(): Promise<Space>; checked(name: string): void; signal: AbortSignal };
export type Body = (c: Ctx) => Promise<void>;
/** 每个 ID 的完成记录。 */
export type LedgerEntry = { done: number; checks: Set<string> };

/**
 * 跑一个用例体:意外错误脱敏后上抛(不记完成);超时后才跑完的不算完成;只有正常跑完才记一次完成。
 */
export async function runCase(body: Body, ctx: Ctx, entry: LedgerEntry): Promise<void> {
  const { signal } = ctx;
  try {
    await body(ctx);
  } catch (err) {
    // MUTATION-ANCHOR: M-PRIM-SANITIZE
    throw sanitizeUnexpected(err, signal.reason);
  }
  signal.throwIfAborted(); // 超时后才跑完的用例体不算完成
  entry.done++; // 只在最后一个业务断言之后记
}

/** NO-SKIP 元测的判定:登记的 ID 集合等于适用集合,每个恰完成一次,检查点与冻结表一致。 */
export function checkLedger(
  applicable: readonly string[],
  ledger: ReadonlyMap<string, LedgerEntry>,
  frozen: Readonly<Record<string, PrimCase>> = PRIM_FROZEN,
): void {
  expect(applicable.length).toBeGreaterThan(0);
  expect([...ledger.keys()].sort()).toEqual([...applicable].sort());
  for (const id of applicable) {
    const e = ledger.get(id)!;
    // MUTATION-ANCHOR: M-PRIM-NO-SKIP
    expect(e.done, id).toBe(1);
    expect([...e.checks].sort(), id).toEqual([...(frozen[id]?.checks ?? [])].sort());
  }
}

/**
 * P4 一轮竞态的判定(§20.6;Q2 口径,12-24 定):每个写者的结局都在封闭枚举内(`applied` / `precondition_failed` /
 * `unknown`),`applied` 至多一个。有一个时落盘字节须逐字节等于它的;一个都没有时按重读判定:对象须在,且落盘字节
 * 恰等于某一个 `unknown` 写者的(写者内容两两不同,故「恰好一个写者的内容落盘」)。返回本轮 `unknown` 个数。
 */
export function judgeRace(
  results: readonly unknown[],
  landed: Uint8Array | null,
  bytesOf: (writer: number) => Uint8Array,
  label: string,
): number {
  // 与其它写结果同一投影(`factOf`):枚举外的值与多出字段都是 `<other>`
  const facts = results.map(factOf);
  // MUTATION-ANCHOR: M-PRIM-P4-OUTCOMES
  expect(
    facts.filter((f) => f === '<other>'),
    `${label}: 结局须在封闭枚举内`,
  ).toEqual([]);
  const idx = (fact: string): number[] => facts.flatMap((f, i) => (f === fact ? [i] : []));
  const winners = idx('applied');
  const unknown = idx('unknown');
  expect(winners.length, `${label}: applied 至多一个`).toBeLessThanOrEqual(1);
  expect(landed !== null, `${label}: 竞态后对象须在`).toBe(true);
  if (winners.length === 1) {
    expect(sameBytes(landed!, bytesOf(winners[0]!)), `${label}: 落盘字节是赢家的`).toBe(true);
  } else {
    // MUTATION-ANCHOR: M-PRIM-P4-REREAD
    expect(
      unknown.filter((i) => sameBytes(landed!, bytesOf(i))).length,
      `${label}: 无 applied 时落盘字节须恰是某个 unknown 写者的`,
    ).toBe(1);
  }
  return unknown.length;
}

/**
 * 分页批量创建(新键)的结局:经 `factOf` 投影后只许 `applied` / `unknown`(新键不可能已存在,前置条件失败也不许),
 * 返回 `unknown` 的下标。
 */
export function pagedUnknowns(results: readonly unknown[]): number[] {
  const facts = results.map(factOf);
  // MUTATION-ANCHOR: M-PRIM-PAGED-FACTS
  expect(
    facts.filter((f) => f !== 'applied' && f !== 'unknown'),
    '新键创建的结局只许 applied / unknown',
  ).toEqual([]);
  return facts.flatMap((f, i) => (f === 'unknown' ? [i] : []));
}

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
      expect(sameBytes(got.bytes, bytes), `${key}: 重读字节逐字节相等`).toBe(true);
      return;
    }
    // 结局不论(applied / precondition_failed / unknown),下一轮重读为准
    await store.createIfAbsent(key, bytes);
  }
  const last = await store.get(key);
  expect(last !== null, `${key}: unknown 后三次重读与重建仍无对象`).toBe(true);
  expect(sameBytes(last!.bytes, bytes), `${key}: 重读字节逐字节相等`).toBe(true);
}

/** 对版本桶只读的角色:读与列举放行,条件写、条件替换与删除都拒,对象不变。 */
async function readOnlyVersionBucket(
  c: Ctx,
  s: Space,
  r: RealViews,
  view: ObjectStore,
  del: (key: string) => Promise<DeleteAnswer>,
): Promise<void> {
  expect(factOf(await s.store.createIfAbsent('mx/v', utf8('orig')))).toBe('applied');
  const orig = await s.store.get('mx/v');
  const seen = await view.get('mx/v');
  expect(bytesAre(seen, 'orig'), 'seen 内容').toBe(true);
  c.checked('get_allowed');
  expect(sameKeys(await view.list('mx/'), ['mx/v']), '列举键集合').toBe(true);
  c.checked('list_allowed');
  const errors: Settled[] = [];
  const deny = answerIs(NO_PERMISSION);
  errors.push(await denied(r, view, () => view.createIfAbsent('mx/new', utf8('evil')), deny));
  c.checked('create_denied');
  errors.push(
    await denied(r, view, () => view.replaceIfMatch('mx/v', orig!.etag, utf8('evil')), deny),
  );
  c.checked('replace_denied');
  expect(await del('mx/v')).toEqual(NO_PERMISSION);
  c.checked('delete_denied');
  const after = await s.store.get('mx/v');
  expect(bytesAre(after, 'orig'), 'after 内容').toBe(true);
  expect(after!.etag === orig!.etag, '标签未变(值不打印)').toBe(true);
  await expectAbsent(s.store.get('mx/new'), 'mx/new');
  c.checked('bytes_unchanged');
  expectNoEcho(errors, r.secrets);
  c.checked('no_echo');
}

/**
 * 对授权桶无权的角色:读、列举、条件写都拒(鉴权失败),授权桶上什么也没写下(由查询端核对)。给了 `del` 时另核
 * 条件替换与删除也拒(Q4,12-24 定):套件里没有能写授权桶的角色,替换只能对不存在的键带伪造标签发出——平台先判
 * 权限,拒绝原因须是 403 `AccessDenied`,不是前置条件失败。
 */
async function noAccessAuthBucket(
  c: Ctx,
  r: RealViews,
  view: ObjectStore,
  del?: (key: string) => Promise<DeleteAnswer>,
): Promise<void> {
  const errors: Settled[] = [];
  const deny = answerIs(NO_PERMISSION);
  errors.push(await denied(r, view, () => view.get('mx/k'), deny));
  c.checked('get_denied');
  errors.push(await denied(r, view, () => view.list(''), deny));
  c.checked('list_denied');
  errors.push(await denied(r, view, () => view.createIfAbsent('mx/k', utf8('evil')), deny));
  c.checked('create_denied');
  if (del !== undefined) {
    errors.push(
      await denied(r, view, () => view.replaceIfMatch('mx/k', '"0"', utf8('evil')), deny),
    );
    c.checked('replace_denied');
    expect(await del('mx/k')).toEqual(NO_PERMISSION);
    c.checked('delete_denied');
  }
  await expectAbsent(r.readerAuth.get('mx/k'), 'auth mx/k');
  await expectEmptyList(r.readerAuth.list(''), 'auth');
  c.checked('nothing_written');
  expectNoEcho(errors, r.secrets);
  c.checked('no_echo');
}

export function describeObjectPrimitives(harness: PrimHarness): void {
  const applicable = Object.entries(PRIM_FROZEN)
    .filter(([, c]) => c.applies.includes(harness.name))
    .map(([id]) => id);
  const ledger = new Map<string, LedgerEntry>();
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
    await runCase(
      body!,
      { space: () => harness.space(), checked: (n) => void e.checks.add(n), signal },
      e,
    );
  };

  describe(`对象原语 P1–P5 与权限矩阵 [${harness.name}]`, { shuffle: false }, () => {
    prim('P1', async (c) => {
      const { store } = await c.space();
      expect(factOf(await store.createIfAbsent('p1/k', utf8('one')))).toBe('applied');
      c.checked('created');
      expect(factOf(await store.createIfAbsent('p1/k', utf8('two')))).toBe('precondition_failed');
      c.checked('second_refused');
      const got = await store.get('p1/k');
      expect(bytesAre(got, 'one'), 'got 内容').toBe(true);
      c.checked('bytes_unchanged');
      expect(factOf(await store.replaceIfMatch('p1/k', got!.etag, utf8('three')))).toBe('applied');
      expect(factOf(await store.createIfAbsent('p1/k', utf8('four')))).toBe('precondition_failed');
      const after = await store.get('p1/k');
      expect(bytesAre(after, 'three'), 'after 内容').toBe(true);
      c.checked('refused_after_replace');
    });

    prim('P2', async (c) => {
      const { store } = await c.space();
      expect(factOf(await store.createIfAbsent('p2/k', utf8('v1')))).toBe('applied');
      const v1 = await store.get('p2/k');
      expect(factOf(await store.replaceIfMatch('p2/k', v1!.etag, utf8('v2')))).toBe('applied');
      c.checked('read_tag_applied');
      // 读到 v1 之后对象已变:旧标签不再成立
      expect(factOf(await store.replaceIfMatch('p2/k', v1!.etag, utf8('v3')))).toBe(
        'precondition_failed',
      );
      c.checked('stale_tag_refused');
      expect(factOf(await store.replaceIfMatch('p2/k', '"0"', utf8('v4')))).toBe(
        'precondition_failed',
      );
      c.checked('forged_tag_refused');
      const v2 = await store.get('p2/k');
      expect(factOf(await store.replaceIfMatch('p2/absent', v2!.etag, utf8('x')))).toBe(
        'precondition_failed',
      );
      await expectAbsent(store.get('p2/absent'), 'p2/absent');
      c.checked('absent_refused');
      expect(bytesAre(v2, 'v2'), 'v2 内容').toBe(true);
      expect(v2!.etag !== v1!.etag, '标签已变(值不打印)').toBe(true);
      c.checked('bytes_after');
    });

    prim('P3', async (c) => {
      const { store } = await c.space();
      expect(factOf(await store.createIfAbsent('p3/a', utf8('a1')))).toBe('applied');
      const a = await store.get('p3/a');
      expect(bytesAre(a, 'a1'), 'a 内容').toBe(true);
      c.checked('get_after_create');
      expect(sameKeys(await store.list('p3/'), ['p3/a']), '列举键集合').toBe(true);
      c.checked('list_after_create');
      expect(factOf(await store.replaceIfMatch('p3/a', a!.etag, utf8('a2')))).toBe('applied');
      const a2 = await store.get('p3/a');
      expect(bytesAre(a2, 'a2'), 'a2 内容').toBe(true);
      c.checked('get_after_replace');
      expect(factOf(await store.createIfAbsent('p3/b', utf8('b1')))).toBe('applied');
      expect(factOf(await store.createIfAbsent('p3x', utf8('x')))).toBe('applied');
      expect(sameKeys(await store.list('p3/'), ['p3/a', 'p3/b']), '列举键集合').toBe(true);
      expect(sameKeys(await store.list('p3'), ['p3/a', 'p3/b', 'p3x']), '列举键集合').toBe(true);
      await expectEmptyList(store.list('p3/none/'), 'p3/none/');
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
      // 新键不可能已存在:前置条件失败一个都不许有;结局只许 applied / unknown(经 factOf 投影,不回显原值)
      const unknown = pagedUnknowns(facts).map((i) => keys[i] as string);
      console.log(
        `PRIM-STAT ${harness.name} P3_PAGED keys=${keys.length} unknown=${unknown.length}`,
      );
      expect(unknown.length, 'unknown 过多:不是偶发').toBeLessThanOrEqual(
        P3_PAGED_MAX_UNKNOWN[harness.name],
      );
      for (const k of unknown) {
        c.signal.throwIfAborted(); // 用例超时后不再发写
        await resolveUnknownCreate(store, k, utf8('x'));
      }
      const listed = await store.list('paged/');
      expect(listed.length).toBe(P3_PAGED_KEYS);
      expect(sameKeys(listed, keys), '跨页列举键集合').toBe(true);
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
        const got = await store.get(key);
        unknown += judgeRace(
          results,
          got === null ? null : got.bytes,
          (i) => utf8(`writer-${i}`),
          `round ${round}`,
        );
        c.checked('create_one_winner');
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
        expect(factOf(await store.createIfAbsent(key, utf8('base')))).toBe('applied');
        const base = await store.get(key);
        const results = await settledAll(
          Array.from({ length: P4_WRITERS }, (_, i) =>
            store.replaceIfMatch(key, base!.etag, utf8(`writer-${i}`)),
          ),
        );
        const got = await store.get(key);
        unknown += judgeRace(
          results,
          got === null ? null : got.bytes,
          (i) => utf8(`writer-${i}`),
          `round ${round}`,
        );
        c.checked('replace_one_winner');
        c.checked('replace_winner_bytes');
      }
      console.log(
        `PRIM-STAT ${harness.name} P4_REPLACE writers=${P4_WRITERS} rounds=${P4_ROUNDS} unknown=${unknown}`,
      );
    });

    prim('P5_AUTH', async (c) => {
      const s = await c.space();
      const r = realOf(s);
      expect(factOf(await s.store.createIfAbsent('p5/k', utf8('good')))).toBe('applied');
      const good = await s.store.get('p5/k');
      const errors: Settled[] = [];
      for (const [view, check, want] of [
        [r.badValue, 'bad_value_auth', answerIs(BAD_SIGNATURE)],
        [r.badId, 'bad_id_auth', unknownIdAnswer],
      ] as const) {
        // 逐个发出:同时发出时先到的拒绝之外,另一个可能成为未处理的拒绝
        // 键已存在、标签正确的写:鉴权失败必须报鉴权,不能看成「前置条件失败」或「已生效」
        for (const op of [
          () => view.get('p5/k'),
          () => view.list('p5/'),
          () => view.createIfAbsent('p5/k', utf8('evil')),
          () => view.replaceIfMatch('p5/k', good!.etag, utf8('evil')),
          () => view.createIfAbsent('p5/new', utf8('evil')),
        ])
          errors.push(await denied(r, view, op, want));
        c.checked(check);
      }
      const after = await s.store.get('p5/k');
      expect(bytesAre(after, 'good'), 'after 内容').toBe(true);
      expect(after!.etag === good!.etag, '标签未变(值不打印)').toBe(true);
      await expectAbsent(s.store.get('p5/new'), 'p5/new');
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
      expect(factOf(await r.tight.createIfAbsent('p5t/k', utf8('x')))).toBe('unknown');
      c.checked('write_unknown');
      expectNoEcho([read], r.secrets);
      c.checked('no_echo');
    });

    prim('PROBE', async (c) => {
      const { store } = await c.space();
      await probeConditionalWrite(store, `prim-${harness.name}`);
      expect(
        sameKeys(await store.list('probe/'), [`probe/prim-${harness.name}`]),
        '列举键集合',
      ).toBe(true);
      c.checked('probe_passes');
    });

    prim('MX_PUBLISHER_AUTH_BUCKET', async (c) => {
      const r = realOf(await c.space());
      await noAccessAuthBucket(c, r, r.publisherAuth);
    });

    prim('MX_READER_VERSION_BUCKET', async (c) => {
      const s = await c.space();
      const r = realOf(s);
      await readOnlyVersionBucket(c, s, r, r.readerVersions, r.readerDelete);
    });

    prim('MX_PULL_VERSION_BUCKET', async (c) => {
      const s = await c.space();
      const r = realOf(s);
      await readOnlyVersionBucket(c, s, r, r.pullVersions, r.pullDelete);
    });

    prim('MX_PULL_AUTH_BUCKET', async (c) => {
      const r = realOf(await c.space());
      await noAccessAuthBucket(c, r, r.pullAuth, r.pullAuthDelete);
    });

    prim('MX_READER_AUTH_BUCKET', async (c) => {
      const s = await c.space();
      const r = realOf(s);
      await expectAbsent(r.readerAuth.get('mx/a'), 'auth mx/a');
      c.checked('get_allowed');
      await expectEmptyList(r.readerAuth.list(''), 'auth');
      c.checked('list_allowed');
      const view = r.readerAuth;
      const got = await denied(
        r,
        view,
        () => view.createIfAbsent('mx/a', utf8('evil')),
        answerIs(NO_PERMISSION),
      );
      c.checked('create_denied');
      await expectAbsent(r.readerAuth.get('mx/a'), 'auth mx/a');
      c.checked('nothing_written');
      expectNoEcho([got], r.secrets);
      c.checked('no_echo');
    });

    const timeout = harness.timeoutMs ?? 120_000;
    for (const id of applicable) it(id, { timeout }, ({ signal }) => run(id, signal));

    it('M-PRIM-NO-SKIP:每个适用 ID 恰完成一次,检查点齐全', () => {
      checkLedger(applicable, ledger);
    });
  });
}
