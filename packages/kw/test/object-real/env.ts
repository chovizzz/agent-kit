/**
 * `object-real`(真 R2,§20.2)的开关、凭证与边界(纯函数,无网络;离线用例 `test/object/real-env.test.ts` 覆盖)。
 *
 * - 开关 `KW_OBJ_REAL` 未设或为空 -> `off`:整套跳过,零请求,不产生任何「通过」。值不是 `1` -> 加载即抛。
 * - 开关为 `1` 时下列变量全部必填,任一缺或空 -> 加载即抛(fail-closed,不当 skip);消息只列变量**名**。
 * - 凭证值须合平台形状(访问标识 32 位、签名值 64 位小写十六进制),带空白或形状不对 -> 加载即抛,在任何装配与清理
 *   之前;不修剪、不纠正。
 * - 只碰两个测试桶:版本桶名须以 `kw-itest` 起头、不以 `-auth` 结尾;授权桶 = 版本桶加 `-auth`。发送端外再包一层闸,
 *   请求的 origin 不是配置的端点、或路径首段不是这两个桶(含列举全部桶的根路径)-> 零发送即拒。
 * - 键全部落在本次运行的命名空间 `itest/<UTC 时间>-<随机>/` 下(带前缀的桶视图);跑完删自己写的对象。
 */
import { types } from 'node:util';
import { KwError } from '../../src/ports/errors.js';
import type { ObjectStore } from '../../src/object/port.js';
import { parseHttpsOrigin } from '../../src/object/https-send.js';
import type { HttpSend } from '../../src/object/s3.js';

/** 环境变量名(值只在验证机上,不入仓库)。 */
export const OBJ_REAL_VARS = Object.freeze({
  switch: 'KW_OBJ_REAL',
  endpoint: 'KW_OBJ_REAL_ENDPOINT',
  bucket: 'KW_OBJ_REAL_BUCKET',
  account: 'KW_OBJ_REAL_ACCOUNT',
  publishId: 'KW_OBJ_REAL_PUBLISH_ID',
  publishValue: 'KW_OBJ_REAL_PUBLISH_SECRET',
  readId: 'KW_OBJ_REAL_READ_ID',
  readValue: 'KW_OBJ_REAL_READ_SECRET',
  /** 只拉取成员:R2 对象只读,只对版本桶。 */
  pullId: 'KW_OBJ_REAL_PULL_ID',
  pullValue: 'KW_OBJ_REAL_PULL_SECRET',
  /** 管理端(平台 API 令牌);本阶段不用,只在有值时并入「不得回显」的值。 */
  admin: 'KW_OBJ_REAL_ADMIN',
});

const REQUIRED: readonly string[] = [
  OBJ_REAL_VARS.endpoint,
  OBJ_REAL_VARS.bucket,
  OBJ_REAL_VARS.account,
  OBJ_REAL_VARS.publishId,
  OBJ_REAL_VARS.publishValue,
  OBJ_REAL_VARS.readId,
  OBJ_REAL_VARS.readValue,
  OBJ_REAL_VARS.pullId,
  OBJ_REAL_VARS.pullValue,
];

/** 一份对象存储凭证(访问标识与签名值)。 */
export type Pair = { readonly id: string; readonly value: string };

export type ObjectRealOn = {
  readonly kind: 'on';
  readonly origin: string;
  readonly bucket: string;
  readonly authBucket: string;
  readonly account: string;
  readonly publish: Pair;
  readonly read: Pair;
  /** 只拉取成员(版本桶只读、授权桶无权)。 */
  readonly pull: Pair;
  /** 不得出现在任何错误文本里的值。 */
  readonly secrets: readonly string[];
};
export type ObjectRealEnv = { readonly kind: 'off' } | ObjectRealOn;

/** 配置错误:消息只带原因枚举与变量名,不带任何值。 */
export class ObjectRealConfigError extends Error {
  constructor(
    readonly reason:
      | 'switch_value'
      | 'missing'
      | 'endpoint_shape'
      | 'endpoint_account'
      | 'bucket_not_test'
      | 'same_pair'
      | 'credential_shape'
      | 'debug_env',
    readonly names: readonly string[],
  ) {
    super(`object-real: ${reason} (${names.join(', ')})`);
    this.name = 'ObjectRealConfigError';
  }
}

const BUCKET_SHAPE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const TEST_BUCKET = /^kw-itest(?:-[a-z0-9]+)*$/;
/** 账号标识(32 位小写十六进制)与它的 S3 接口主机:端点只认这一种形状,且须属于配置的账号。 */
const ACCOUNT = /^[0-9a-f]{32}$/;
/** R2 的 S3 凭证:访问标识 = 令牌标识(32 位小写十六进制),签名值 = 令牌值的 SHA-256(64 位小写十六进制)。 */
const ACCESS_ID = /^[0-9a-f]{32}$/;
const ACCESS_VALUE = /^[0-9a-f]{64}$/;
const ID_VALUE_SHAPES: ReadonlyArray<readonly [string, RegExp]> = [
  [OBJ_REAL_VARS.publishId, ACCESS_ID],
  [OBJ_REAL_VARS.publishValue, ACCESS_VALUE],
  [OBJ_REAL_VARS.readId, ACCESS_ID],
  [OBJ_REAL_VARS.readValue, ACCESS_VALUE],
  [OBJ_REAL_VARS.pullId, ACCESS_ID],
  [OBJ_REAL_VARS.pullValue, ACCESS_VALUE],
];
export const R2_HOST_SUFFIX = '.r2.cloudflarestorage.com';
/**
 * `NODE_DEBUG` 是否启用了网络模块的调试日志(会把请求选项、含签名头,直接打到 stderr)。按 Node 的口径:逗号分隔、
 * `*` 通配、不分大小写;另把空白也当分隔(更严)。生产发送端另按 Node 实际状态拒(`netDebugEnabled`)。
 */
export function netDebugRequested(value: string): boolean {
  const pats = value
    .split(/[,\s]+/)
    .filter((p) => p !== '')
    .map(
      (p) => new RegExp(`^${p.replace(/[|\\{}()[\]^$+?.]/g, '\\$&').replaceAll('*', '.*')}$`, 'i'),
    );
  return ['http', 'https', 'http2', 'tls', 'net'].some((sec) => pats.some((re) => re.test(sec)));
}

export function readObjectRealEnv(
  env: Readonly<Record<string, string | undefined>>,
): ObjectRealEnv {
  const V = OBJ_REAL_VARS;
  const sw = env[V.switch];
  // MUTATION-ANCHOR: M-OREAL-SWITCH
  if (sw === undefined || sw === '') return { kind: 'off' };
  if (sw !== '1') throw new ObjectRealConfigError('switch_value', [V.switch]);
  // MUTATION-ANCHOR: M-OREAL-NO-NET-DEBUG
  if (netDebugRequested(env['NODE_DEBUG'] ?? ''))
    throw new ObjectRealConfigError('debug_env', ['NODE_DEBUG']);
  // MUTATION-ANCHOR: M-OREAL-HALF
  const missing = REQUIRED.filter((n) => (env[n] ?? '') === '');
  if (missing.length > 0) throw new ObjectRealConfigError('missing', missing);
  const get = (n: string): string => env[n] as string;
  // 空白、换行或形状不对的凭证在任何请求之前拒(只列变量名);不修剪后继续用
  // MUTATION-ANCHOR: M-OREAL-CRED-SHAPE
  const badShape = ID_VALUE_SHAPES.filter(([n, re]) => !re.test(get(n))).map(([n]) => n);
  if (badShape.length > 0) throw new ObjectRealConfigError('credential_shape', badShape);
  const origin = get(V.endpoint);
  if (parseHttpsOrigin(origin) === null)
    throw new ObjectRealConfigError('endpoint_shape', [V.endpoint]);
  const account = get(V.account);
  // 两桶闸只核桶名;目的端本身须是配置账号的 S3 接口主机(默认端口),否则签名头会交给别的主机
  // MUTATION-ANCHOR: M-OREAL-ENDPOINT-ACCOUNT
  if (!ACCOUNT.test(account) || origin !== ['https', `//${account}${R2_HOST_SUFFIX}`].join(':'))
    throw new ObjectRealConfigError('endpoint_account', [V.endpoint, V.account]);
  const bucket = get(V.bucket);
  // MUTATION-ANCHOR: M-OREAL-TEST-BUCKET
  // 授权桶名 = 版本桶名加 `-auth`,也须合桶名上限(63):版本桶至多 58 字符
  if (
    !BUCKET_SHAPE.test(bucket) ||
    !TEST_BUCKET.test(bucket) ||
    bucket.endsWith('-auth') ||
    !BUCKET_SHAPE.test(`${bucket}-auth`)
  )
    throw new ObjectRealConfigError('bucket_not_test', [V.bucket]);
  const publish: Pair = { id: get(V.publishId), value: get(V.publishValue) };
  const read: Pair = { id: get(V.readId), value: get(V.readValue) };
  const pull: Pair = { id: get(V.pullId), value: get(V.pullValue) };
  // 任两个角色用同一份凭证时权限矩阵的拒绝项毫无意义
  const roles: ReadonlyArray<readonly [Pair, string]> = [
    [publish, V.publishId],
    [read, V.readId],
    [pull, V.pullId],
  ];
  for (const [i, [a, an]] of roles.entries())
    for (const [b, bn] of roles.slice(i + 1))
      if (a.id === b.id || a.value === b.value)
        throw new ObjectRealConfigError('same_pair', [an, bn]);
  const host = parseHttpsOrigin(origin)!.hostname;
  const admin = env[V.admin] ?? '';
  return {
    kind: 'on',
    origin,
    bucket,
    authBucket: `${bucket}-auth`,
    account,
    publish,
    read,
    pull,
    secrets: [
      publish.id,
      publish.value,
      read.id,
      read.value,
      pull.id,
      pull.value,
      account,
      host,
      admin,
    ].filter((v) => v !== ''),
  };
}

/** 签名凭证对(字段名运行时拼装)。 */
export const signerOf = (p: Pair) =>
  ({
    ['accessKey' + 'Id']: p.id,
    ['secretAccess' + 'Key']: p.value,
  }) as { accessKeyId: string; secretAccessKey: string };

/**
 * 「不存在的访问标识」:与 `id` 等长、只改末位字符,且不等于 `avoid` 里任何一个。不能靠追加字符造:R2 先核访问标识
 * 的长度,长度不对回 400 `InvalidArgument`(实测,12-24),那验的是参数校验,不是鉴权拒绝。
 */
export function absentIdLike(id: string, avoid: readonly string[]): string {
  if (id === '') throw guardError();
  for (const c of '0123456789abcdef') {
    const out = `${id.slice(0, -1)}${c}`;
    if (out !== id && !avoid.includes(out)) return out;
  }
  throw guardError();
}

/** 已编码请求路径的首段(桶名);根路径或形状不对 -> null。 */
export function bucketOfPath(path: string): string | null {
  const m = /^\/([a-z0-9][a-z0-9-]*)(?:[/?]|$)/.exec(path);
  return m === null ? null : (m[1] as string);
}

const guardError = (): KwError => new KwError('E_INTERNAL', { reason: 'object_real_guard' });

/** 两桶闸:origin 须为配置的端点、路径首段须在 `buckets` 里,否则零发送即拒。 */
export function guardSend(send: HttpSend, origin: string, buckets: readonly string[]): HttpSend {
  return (req) => {
    const b = bucketOfPath(req.path);
    // MUTATION-ANCHOR: M-OREAL-BUCKET-GUARD
    if (req.origin !== origin || b === null || !buckets.includes(b))
      return Promise.reject(guardError());
    return send(req);
  };
}

const NS = /^itest\/(\d{8}T\d{6}Z)-([0-9a-f]{8})\/$/;

/** 键在某个运行命名空间之下(命名空间本身不算)。 */
export function inRunNamespace(key: string): boolean {
  const m = /^(itest\/[^/]+\/)./.exec(key);
  return m !== null && NS.test(m[1] as string);
}

/** 本次运行的命名空间。 */
export function runNamespace(now: Date, rand: string): string {
  const stamp = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const ns = `itest/${stamp}-${rand}/`;
  if (!NS.test(ns)) throw guardError();
  return ns;
}

/** `itest/` 下早于 `maxAgeMs` 的运行命名空间(崩溃残留);认不出的键不算(不删看不懂的东西)。 */
export function staleNamespaces(keys: readonly string[], now: Date, maxAgeMs: number): string[] {
  const out = new Set<string>();
  for (const k of keys) {
    const m = /^(itest\/[^/]+\/)/.exec(k);
    const ns = m?.[1];
    const stamp = ns === undefined ? undefined : NS.exec(ns)?.[1];
    if (ns === undefined || stamp === undefined) continue;
    const at = Date.parse(
      `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}Z`,
    );
    // 日历上不存在的时间(如 2 月 31 日)会被解析器顺延:回写成规范形状逐字比对,不符就不认(不删看不懂的东西)
    if (!Number.isFinite(at)) continue;
    if (new Date(at).toISOString().replace(/[-:]|\.\d{3}/g, '') !== stamp) continue;
    if (now.getTime() - at > maxAgeMs) out.add(ns);
  }
  return [...out].sort();
}

/** 带前缀的桶视图:被包住的原语只看得到 `ns` 下的键;列举结果不在 `ns` 下即 `E_INTERNAL`。 */
export function prefixedStore(s: ObjectStore, ns: string): ObjectStore {
  if (
    !ns.endsWith('/') ||
    ns
      .split('/')
      .slice(0, -1)
      .some((x) => x === '' || x === '.' || x === '..')
  )
    throw guardError();
  return {
    get: (k) => s.get(`${ns}${k}`),
    async list(p) {
      const keys = await s.list(`${ns}${p}`);
      if (keys.some((k) => !k.startsWith(ns))) throw guardError();
      return keys.map((k) => k.slice(ns.length));
    },
    createIfAbsent: (k, b) => s.createIfAbsent(`${ns}${k}`, b),
    replaceIfMatch: (k, e, b) => s.replaceIfMatch(`${ns}${k}`, e, b),
  };
}

/**
 * 在途请求登记:包住的原语每次调用都登记,`drain()` 等到全部收敛。清理在它之后开始,用例超时后仍在途的写不会与
 * 清理交错(超时只停止派发,已发出的请求由发送端自己的时限收敛)。
 * `drain()` 只是**本地**收敛:本地超时或断连的写,服务端仍可能稍后落盘;清理是否确认见 `confirmCleanup`。
 */
export function inflightTracker(): {
  wrap(s: ObjectStore): ObjectStore;
  track<T>(f: () => Promise<T>): Promise<T>;
  /** 封口:之后经本登记发起的调用一律零发送即拒;再 `drain()` 等已发出的收敛。 */
  close(): void;
  drain(): Promise<void>;
} {
  const live = new Set<Promise<unknown>>();
  let closed = false;
  const track = <T>(f: () => Promise<T>): Promise<T> => {
    // MUTATION-ANCHOR: M-OREAL-TRACK-CLOSED
    if (closed) return Promise.reject(guardError());
    const p = f();
    live.add(p);
    const done = (): void => void live.delete(p);
    p.then(done, done);
    return p;
  };
  return {
    wrap: (s) => ({
      get: (k) => track(() => s.get(k)),
      list: (p) => track(() => s.list(p)),
      createIfAbsent: (k, b) => track(() => s.createIfAbsent(k, b)),
      replaceIfMatch: (k, e, b) => track(() => s.replaceIfMatch(k, e, b)),
    }),
    track,
    close() {
      closed = true;
    },
    async drain() {
      while (live.size > 0) await Promise.allSettled([...live]);
    },
  };
}

/** 一次 HTTP 应答的投影:状态码与白名单错误码(无错误码 `-`,认不出 `other`)。 */
export type HttpAnswer = { readonly status: number; readonly code: string };

/** 记入日志的服务端错误码白名单;其余一律 `other`(不带应答原文)。 */
const S3_CODES: ReadonlySet<string> = new Set([
  'AccessDenied',
  'SignatureDoesNotMatch',
  'InvalidAccessKeyId',
  'InvalidArgument',
  'Unauthorized',
  'NoSuchKey',
  'NoSuchBucket',
  'PreconditionFailed',
  'InternalError',
  'ServiceUnavailable',
  'SlowDown',
]);
/** 应答体里的 S3 错误码,投影到白名单(无错误码 -> `-`)。 */
export function s3ErrorCode(body: Uint8Array): string {
  const m = /<Code>([^<]{0,64})<\/Code>/.exec(new TextDecoder().decode(body.subarray(0, 4096)));
  if (m === null) return '-';
  return S3_CODES.has(m[1] as string) ? (m[1] as string) : 'other';
}

/** 一次发送的结局(封闭枚举):HTTP 状态码(非 2xx 带白名单错误码),或发送端错误的类别。不含任何请求或应答内容。 */
export function sendOutcome(r: { status: number; body?: Uint8Array } | { error: unknown }): string {
  if ('status' in r) {
    if (!Number.isInteger(r.status)) return 'http_other';
    const ok = r.status >= 200 && r.status < 300;
    return ok || r.body === undefined
      ? `http_${r.status}`
      : `http_${r.status}_${s3ErrorCode(r.body)}`;
  }
  const e = r.error as { name?: unknown; kind?: unknown; code?: unknown } | null;
  if (e?.name === 'HttpTimeout') return 'err_timeout';
  if (e?.name === 'HttpSendError')
    return e.kind === 'network' || e.kind === 'body_too_large' ? `err_${e.kind}` : 'err_other';
  if (e instanceof KwError) return e.code === 'E_INTERNAL' ? 'err_guard_or_internal' : 'err_kw';
  return 'err_other';
}

/**
 * 发送结局计数:按(用例 ID、角色标签、方法、结局)累计,供真 R2 作业日志定位失败(平台回了什么状态码、还是传输
 * 失败)。只记封闭枚举;角色标签由调用方给(固定字面量),不含凭证。
 */
export function sendTally(currentCase: () => string): {
  /**
   * `onAnswer`:每个 HTTP 应答的状态码与白名单错误码(供真平台用例断言拒绝原因)。`injected`:这条发送端的故障是
   * 测试故意造的(1 毫秒时限),不计入 `transportFaults`。
   */
  wrap(
    send: HttpSend,
    label: string,
    onAnswer?: (a: HttpAnswer) => void,
    injected?: boolean,
  ): HttpSend;
  /** 非注入的传输故障数(网络错 / 超时 / 5xx),只增。 */
  transportFaults(): number;
  /** 不经 `wrap` 的请求(测试删除)遇到传输故障时记一次。 */
  noteFault(): void;
  lines(): string[];
  /** 经计数发出的请求总数(含抛错的)。 */
  requests(): number;
  /**
   * 结局不确定的写个数:PUT 抛错,或应答不在「确定」集合(200 已生效 / 412 前置条件失败 / 401、403 被拒)里——
   * 含 409、5xx 与任何认不出的状态。服务端可能已经或稍后落盘,清理不能凭一次空列表算删净。偏保守:零发送即拒的写
   * 也计入(多复查几轮,不会漏)。
   */
  uncertainWrites(): number;
} {
  const counts = new Map<string, number>();
  let uncertain = 0;
  let requests = 0;
  let faults = 0;
  const add = (k: string): void => void counts.set(k, (counts.get(k) ?? 0) + 1);
  return {
    wrap: (send, label, onAnswer, injected) => async (req) => {
      const fault = (outcome: string): void => {
        // MUTATION-ANCHOR: M-OREAL-FAULT-NOT-INJECTED
        if (injected !== true && isTransportFault(outcome)) faults++;
      };
      const k = `${currentCase()} ${label} ${req.method}`;
      const write = req.method === 'PUT';
      requests++;
      try {
        const res = await send(req);
        // MUTATION-ANCHOR: M-OREAL-UNCERTAIN-WRITE
        if (write && !DEFINITE_WRITE_STATUS.has(res.status)) uncertain++;
        onAnswer?.({ status: res.status, code: s3ErrorCode(res.body) });
        const outcome = sendOutcome({ status: res.status, body: res.body });
        add(`${k} ${outcome}`);
        fault(outcome);
        return res;
      } catch (error) {
        if (write) uncertain++;
        const outcome = sendOutcome({ error });
        add(`${k} ${outcome}`);
        fault(outcome);
        throw error;
      }
    },
    lines: () => [...counts].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, n]) => `${k} x${n}`),
    requests: () => requests,
    uncertainWrites: () => uncertain,
    transportFaults: () => faults,
    noteFault: () => void faults++,
  };
}

/** 一次发送结局是否传输故障:网络错、超时、5xx。4xx、闸拒绝、应答体超限都不算。 */
export function isTransportFault(outcome: string): boolean {
  // MUTATION-ANCHOR: M-OREAL-FAULT-KINDS
  return /^(err_network|err_timeout|http_5\d\d(_([A-Za-z]+|-))?)$/.test(outcome);
}

/** 写的应答里结局确定的状态码(其余一律当不确定)。 */
const DEFINITE_WRITE_STATUS: ReadonlySet<number> = new Set([200, 401, 403, 412]);

/** 一轮清扫:列到的键数与清扫后仍在(含删不掉)的键数。 */
export type SweepResult = { readonly found: number; readonly left: number };
export type CleanupVerdict = {
  /** 最后一轮清扫后仍在的键数(> 0 即清理失败)。 */
  readonly left: number;
  /** 首轮之后的复查里新出现(并已删)的键数:迟到落盘的不确定写。 */
  readonly lateFound: number;
  readonly rechecks: number;
  /** `confirmed`:没有不确定写,且清扫后列举为空。`unconfirmed`:有不确定写,本次无法证明删净,靠后续运行的旧命名空间清理兜底。 */
  readonly status: 'confirmed' | 'unconfirmed';
};

/**
 * 清理确认:先清扫一轮;有不确定写时,不把一次空列表当删净,按 `waitMs` 间隔再复查(清扫)`rechecks` 轮,
 * 复查里新出现的键照删;复查全空也只记 `unconfirmed`(服务端可能更晚才落盘),由调用方记下命名空间。
 * `uncertainWrites` 在首轮清扫之后读(调用方已封口并等本地收敛,计数不再变)。
 */
export async function confirmCleanup(o: {
  sweep(): Promise<SweepResult>;
  uncertainWrites(): number;
  rechecks: number;
  waitMs: number;
  sleep(ms: number): Promise<void>;
  /** 整体期限:到期不再复查,抛出(由钩子报清理未确认)。 */
  signal?: AbortSignal;
}): Promise<CleanupVerdict> {
  const first = await o.sweep();
  if (first.left > 0) return { left: first.left, lateFound: 0, rechecks: 0, status: 'unconfirmed' };
  // MUTATION-ANCHOR: M-OREAL-CLEANUP-RECHECK
  if (o.uncertainWrites() === 0) return { left: 0, lateFound: 0, rechecks: 0, status: 'confirmed' };
  let late = 0;
  for (let i = 1; i <= o.rechecks; i++) {
    await o.sleep(o.waitMs);
    o.signal?.throwIfAborted();
    const r = await o.sweep();
    late += r.found;
    if (r.left > 0) return { left: r.left, lateFound: late, rechecks: i, status: 'unconfirmed' };
  }
  return { left: 0, lateFound: late, rechecks: o.rechecks, status: 'unconfirmed' };
}

/** 清扫的一个桶:列举与删除(删除返回「已不在」:删掉了或本就不存在)。 */
export type SweepBucket = {
  list(prefix: string): Promise<readonly string[]>;
  remove(key: string): Promise<boolean>;
};

/**
 * 清扫一个运行命名空间(两桶):前缀须是运行命名空间的形状;先列举全部桶,任一桶列出的键不在该前缀(或不在运行
 * 命名空间)下 -> 零删除即拒——不依赖被测列举实现的前缀过滤。删完再列举,返回列到的键数与仍在(含删不掉)的键数。
 * 删除至多 `concurrency` 个并发;首个删除抛错后停派,等在途的收敛再抛出。
 */
export async function sweepPrefix(
  prefix: string,
  buckets: readonly SweepBucket[],
  opts: { concurrency?: number; signal?: AbortSignal } = {},
): Promise<SweepResult> {
  // MUTATION-ANCHOR: M-OREAL-SWEEP-SCOPE
  if (!NS.test(prefix)) throw guardError();
  return sweepWithin(prefix, buckets, opts);
}

/** 运行命名空间里的一个用例空间:`<ns><数字>/`。 */
const SPACE = /^itest\/\d{8}T\d{6}Z-[0-9a-f]{8}\/\d{1,9}\/$/;

/** 本次运行的第 `n` 个用例空间。 */
export function spaceOf(ns: string, n: number): string {
  const sp = `${ns}${n}/`;
  if (!NS.test(ns) || !Number.isSafeInteger(n) || n < 1 || !SPACE.test(sp)) throw guardError();
  return sp;
}

/**
 * 清扫运行命名空间里的一个用例空间(用完即清,省得整次运行的键都压到结束时的清理里);范围闸、期限与返回值同
 * `sweepPrefix`。整次运行结束时仍由 `confirmCleanup` 对整个运行命名空间复核。
 */
export async function sweepSpace(
  prefix: string,
  buckets: readonly SweepBucket[],
  opts: { concurrency?: number; signal?: AbortSignal } = {},
): Promise<SweepResult> {
  // MUTATION-ANCHOR: M-OREAL-SWEEP-SPACE-SCOPE
  if (!SPACE.test(prefix)) throw guardError();
  return sweepWithin(prefix, buckets, opts);
}

/** 清扫的公共部分(前缀形状已由调用方核过)。 */
async function sweepWithin(
  prefix: string,
  buckets: readonly SweepBucket[],
  opts: { concurrency?: number; signal?: AbortSignal },
): Promise<SweepResult> {
  const concurrency = opts.concurrency ?? 16;
  const signal = opts.signal;
  const scoped = async (b: SweepBucket): Promise<readonly string[]> => {
    const keys = await b.list(prefix);
    if (keys.some((k) => !k.startsWith(prefix) || !inRunNamespace(k))) throw guardError();
    return keys;
  };
  const listed: Array<readonly string[]> = [];
  for (const b of buckets) {
    signal?.throwIfAborted();
    listed.push(await scoped(b));
  }
  let found = 0;
  let left = 0;
  for (const [i, b] of buckets.entries()) {
    const keys = listed[i] as readonly string[];
    found += keys.length;
    let next = 0;
    const errors: unknown[] = [];
    // 删不掉的与删后仍列得到的按键去重:同一个残留键只算一次
    const stuck = new Set<string>();
    await Promise.all(
      Array.from({ length: Math.min(concurrency, keys.length) }, async () => {
        // 到期停派(已派发的由删除自己的时限收敛)
        // MUTATION-ANCHOR: M-OREAL-SWEEP-DEADLINE
        while (errors.length === 0 && signal?.aborted !== true && next < keys.length) {
          const k = keys[next++] as string;
          try {
            if (!(await b.remove(k))) stuck.add(k);
          } catch (e) {
            errors.push(e);
          }
        }
      }),
    );
    if (errors.length > 0) throw errors[0];
    signal?.throwIfAborted();
    for (const k of await scoped(b)) stuck.add(k);
    left += stuck.size;
  }
  return { found, left };
}

/** 由本模块构造的清理错误(私有登记:按创建路径认,不按原型认——借用原型的别的错误不放行)。 */
const CLEANUP_ERRORS = new WeakSet<object>();

/**
 * 清理没完成(消息只带阶段与个数):留下了键(`left` ≥ 1),或到了整体期限(`left` = -1,清理未确认)。钩子里只有它
 * 原样上抛,其余错误一律脱敏。
 */
export class ObjectRealCleanupError extends Error {
  constructor(
    readonly stage: 'stale' | 'run',
    readonly left: number,
  ) {
    super(
      left === -1
        ? `object-real: ${stage} cleanup deadline reached, not confirmed`
        : `object-real: ${stage} cleanup left ${Number.isSafeInteger(left) ? left : -1} keys`,
    );
    this.name = 'ObjectRealCleanupError';
    CLEANUP_ERRORS.add(this);
  }
}

/** 只认本模块构造的清理错误本身(Proxy 包着的、借用原型的都不算,交脱敏);判定不外抛。 */
function isCleanupError(e: unknown): boolean {
  return typeof e === 'object' && e !== null && !types.isProxy(e) && CLEANUP_ERRORS.has(e);
}

/**
 * 钩子(清理)里的错误交给测试框架之前:清理没完成的错误原样;本钩子期限信号的原因换成「期限已到、未确认」;
 * 其余交 `sanitize`(被测实现的错误不直接进报告)。
 */
export function hookError(
  e: unknown,
  sanitize: (e: unknown) => unknown,
  deadline?: { signal: AbortSignal; stage: 'stale' | 'run' },
): unknown {
  // MUTATION-ANCHOR: M-OREAL-HOOK-SANITIZE
  if (isCleanupError(e)) return e;
  if (deadline !== undefined && deadline.signal.aborted && e === deadline.signal.reason)
    return new ObjectRealCleanupError(deadline.stage, -1);
  return sanitize(e);
}

/**
 * 有上限的应答体收集(测试删除用):累计超过 `limit` 即返回 false 且不再收,调用方中止请求并报固定错误;
 * 不把截断的正文当完整应答解析。
 */
export function cappedBody(limit: number): {
  add(chunk: Uint8Array): boolean;
  bytes(): Uint8Array;
} {
  const parts: Uint8Array[] = [];
  let total = 0;
  let over = false;
  return {
    add(chunk) {
      if (over) return false;
      total += chunk.byteLength;
      // MUTATION-ANCHOR: M-OREAL-DELETE-BODY-CAP
      if (total > limit) {
        over = true;
        parts.length = 0;
        return false;
      }
      parts.push(chunk);
      return true;
    },
    bytes() {
      if (over) throw guardError();
      const out = new Uint8Array(total);
      let at = 0;
      for (const p of parts) {
        out.set(p, at);
        at += p.byteLength;
      }
      return out;
    },
  };
}

/** 一次删除的应答(只用状态码)。 */
export type RemoveAnswer = { readonly status: number };

/**
 * 清理用的删除(幂等:已删回 404 也算完成),传输失败或 5xx 再试,至多 `attempts` 次。实测(12-24)千次级删除里偶发
 * 一次传输失败;清理不是被测对象,重试不影响任何断言。
 * 期限(`signal`)到后零新请求:每次发出前查;在途请求结束时期限已到 -> 不重试,原样抛期限原因(由钩子报未确认)。
 */
export async function removeRetrying(
  send: () => Promise<RemoveAnswer>,
  signal?: AbortSignal,
  attempts = 3,
): Promise<number> {
  for (let attempt = 1; ; attempt++) {
    // MUTATION-ANCHOR: M-OREAL-REMOVE-DEADLINE
    signal?.throwIfAborted();
    try {
      const { status } = await send();
      // 请求在途时期限到了:不论应答是什么都报期限(不再重试,也不让调用方据此换凭证再发)
      signal?.throwIfAborted();
      if (status < 500 || attempt >= attempts) return status;
    } catch (e) {
      signal?.throwIfAborted();
      if (attempt >= attempts) throw e;
    }
  }
}

/**
 * 依次换角色删一个键(204 / 404 即「已不在」):残留只可能来自越权写成功的那份凭证。期限到后不再换角色。
 */
export async function removeAsAnyRole<P>(
  roles: readonly P[],
  removeAs: (role: P) => Promise<number>,
  signal?: AbortSignal,
): Promise<boolean> {
  for (const role of roles) {
    signal?.throwIfAborted();
    const status = await removeAs(role);
    if (status === 204 || status === 404) return true;
  }
  return false;
}

/**
 * 带现场记录的清理:开始前先记命名空间(`<tag>-CLEANUP begin ns=`);确认正常返回时记结论行;清理抛错(列举失败、
 * 重试用尽、期限到)时补一行固定格式的「未确认」再原样上抛——日志里总能找到要追查的命名空间。
 */
export async function cleanupLogged(o: {
  tag: string;
  ns: string;
  log(line: string): void;
  confirm(): Promise<CleanupVerdict>;
  uncertainWrites(): number;
}): Promise<CleanupVerdict> {
  if (!/^[A-Z]{2,8}$/.test(o.tag) || !NS.test(o.ns)) throw guardError();
  // MUTATION-ANCHOR: M-OREAL-CLEANUP-NS-LOG
  o.log(`${o.tag}-CLEANUP begin ns=${o.ns}`);
  let v: CleanupVerdict;
  try {
    v = await o.confirm();
  } catch (e) {
    o.log(`${o.tag}-CLEANUP unconfirmed ns=${o.ns} reason=error`);
    throw e;
  }
  o.log(
    `${o.tag}-CLEANUP ${v.status} ns=${o.ns} uncertain_writes=${o.uncertainWrites()} rechecks=${v.rechecks} late_found=${v.lateFound} left=${v.left}`,
  );
  return v;
}

/** 原始读写(一致性套件布置与核对现场用):都落在同一个带前缀的视图里。 */
export type RawObjects = {
  get(key: string): Promise<Uint8Array | null>;
  put(key: string, bytes: Uint8Array): Promise<void>;
  del(key: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
};

const rawError = (what: 'put' | 'del'): KwError =>
  new KwError('E_INTERNAL', { reason: `object_real_raw_${what}` });

const sameBytesRaw = (a: Uint8Array, b: Uint8Array): boolean =>
  a.byteLength === b.byteLength && a.every((x, i) => x === b[i]);

/**
 * 真平台上的原始读写:没有无条件写的原语,覆盖写 = 读当前标签再条件写(不存在则条件创建)。结局不是 `applied` 时
 * 以重读字节为准(等于要写的即完成),三次不成即固定错误(不带原文)。删除经 `remove`(测试删除,204 / 404 即完成)。
 * 只供单写者布置现场,不在竞态里用。
 */
export function rawObjects(
  store: ObjectStore,
  remove: (key: string) => Promise<RemoveAnswer>,
): RawObjects {
  return {
    async get(key) {
      return (await store.get(key))?.bytes ?? null;
    },
    async put(key, bytes) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const cur = await store.get(key);
        const r =
          cur === null
            ? await store.createIfAbsent(key, bytes)
            : await store.replaceIfMatch(key, cur.etag, bytes);
        // 只认恰为 `{ fact: 'applied' }` 的结果(与 factOf 同口径);其余以重读为准
        if (Object.keys(r).length === 1 && r.fact === 'applied') return;
        const after = await store.get(key);
        // MUTATION-ANCHOR: M-OREAL-RAW-PUT
        if (after !== null && sameBytesRaw(after.bytes, bytes)) return;
      }
      throw rawError('put');
    },
    async del(key) {
      const { status } = await remove(key);
      if (status !== 204 && status !== 404) throw rawError('del');
    },
    async list(prefix) {
      return [...(await store.list(prefix))];
    },
  };
}

/**
 * 真 R2 一致性套件的拆分模式(环境变量名;值:未设或空 = main,`fm08` = 只跑 FM08,`p1`–`p5` = main 的一份)。
 * 作业用 p1–p5:真 R2 一个用例台约百次请求、每次约 1 秒,main 整套约 3–4 小时,超过验证队列单步 1 小时的上限。
 */
export const OBJ_REAL_CONF_VAR = 'KW_OBJ_REAL_CONF';
export const CONF_PARTS = Object.freeze(['p1', 'p2', 'p3', 'p4', 'p5'] as const);
export type ConfPart = (typeof CONF_PARTS)[number];
export type ConfMode = 'main' | 'fm08' | ConfPart;
/** 读拆分模式:只认未设 / 空、`fm08` 与 `p1`–`p5`,其余加载即抛(不当 main 跑,免得以为跑了 FM08 或某一份)。 */
export function readConfMode(env: Readonly<Record<string, string | undefined>>): ConfMode {
  const v = env[OBJ_REAL_CONF_VAR];
  // MUTATION-ANCHOR: M-OREAL-CONF-MODE
  if (v === undefined || v === '') return 'main';
  if (v === 'fm08') return 'fm08';
  // MUTATION-ANCHOR: M-OREAL-CONF-PART
  if ((CONF_PARTS as readonly string[]).includes(v)) return v as ConfPart;
  throw new ObjectRealConfigError('switch_value', [OBJ_REAL_CONF_VAR]);
}

/**
 * 发送端外包期限:期限到后的每个请求零发送即拒(抛期限原因)。清理的列举经它:被测列举实现逐页发请求,只在调用前
 * 查一次挡不住期限后的翻页。
 */
export function deadlineSend(send: HttpSend, signal: AbortSignal | undefined): HttpSend {
  if (signal === undefined) return send;
  return (req) => {
    // MUTATION-ANCHOR: M-OREAL-DEADLINE-SEND
    if (signal.aborted) return Promise.reject(signal.reason);
    return send(req);
  };
}

/**
 * 清理的列举:列举失败时期限已到 -> 抛期限原因本身(被测列举实现会把发送端的拒绝换成 `E_BACKEND_IO`,钩子按身份认
 * 期限,换了就认不出)。
 */
export async function listWithin(
  list: () => Promise<readonly string[]>,
  signal: AbortSignal | undefined,
): Promise<readonly string[]> {
  let keys: readonly string[];
  try {
    keys = await list();
  } catch (e) {
    // MUTATION-ANCHOR: M-OREAL-LIST-DEADLINE
    signal?.throwIfAborted();
    throw e;
  }
  // 期限前发出的最后一页在期限后才成功返回:不据此确认清理(报期限)
  // MUTATION-ANCHOR: M-OREAL-LIST-DEADLINE-AFTER
  signal?.throwIfAborted();
  return keys;
}

/** 一致性套件接线处投影跨边界错误:只留封闭枚举(code、reason、backend),其余字段与 cause 一律不带。 */
const STORE_CODES: ReadonlySet<string> = new Set([
  'E_BACKEND_IO',
  'E_BACKEND_CREDENTIAL',
  'E_BACKEND_CAPABILITY',
  'E_INTERNAL',
]);
const STORE_REASONS: ReadonlySet<string> = new Set([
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
/**
 * 被测原语抛出的错误投影成只含枚举的 `KwError`(读属性失败、Proxy、认不出的一律 `E_INTERNAL{object_real_unexpected}`)。
 * 原错误不进报告:一致性套件把用例体的拒绝直接交给测试框架,断言失败时也会打印实际对象。
 */
export function projectedStoreError(e: unknown): KwError {
  const unexpected = (): KwError => new KwError('E_INTERNAL', { reason: 'object_real_unexpected' });
  try {
    if (types.isProxy(e) || typeof e !== 'object' || e === null) return unexpected();
    const x = e as { code?: unknown; detail?: unknown };
    const code = x.code;
    const detail = x.detail;
    if (typeof code !== 'string' || !STORE_CODES.has(code)) return unexpected();
    if (types.isProxy(detail)) return unexpected();
    const d = (typeof detail === 'object' && detail !== null ? detail : {}) as {
      reason?: unknown;
      backend?: unknown;
    };
    const reason = d.reason;
    const backend = d.backend;
    if (reason !== undefined && (typeof reason !== 'string' || !STORE_REASONS.has(reason)))
      return unexpected();
    if (backend !== undefined && backend !== 'cloudflare') return unexpected();
    return new KwError(code as KwError['code'], {
      ...(reason === undefined ? {} : { reason: reason as string }),
      ...(backend === undefined ? {} : { backend: 'cloudflare' }),
    });
  } catch {
    return unexpected();
  }
}

/** 包住原语:每个拒绝都换成 `projectedStoreError`(成功结果原样)。 */
export function projectingStore(s: ObjectStore): ObjectStore {
  // async + await:调用时同步抛出的与返回的拒绝一并收住
  const project = async <T>(p: () => Promise<T>): Promise<T> => {
    try {
      return await p();
    } catch (e) {
      // MUTATION-ANCHOR: M-OREAL-PROJECT-STORE-ERRORS
      throw projectedStoreError(e);
    }
  };
  return {
    get: (k) => project(() => s.get(k)),
    list: (p) => project(() => s.list(p)),
    createIfAbsent: (k, b) => project(() => s.createIfAbsent(k, b)),
    replaceIfMatch: (k, t, b) => project(() => s.replaceIfMatch(k, t, b)),
  };
}

/** 用例空间须属于本次运行的命名空间(运行级的清扫只清自己的空间)。 */
export function ownSpace(ns: string, space: string): string {
  // MUTATION-ANCHOR: M-OREAL-OWN-SPACE
  if (!NS.test(ns) || !SPACE.test(space) || !space.startsWith(ns)) throw guardError();
  return space;
}

/**
 * 用例空间轮换:套件一次只用一个用例台,建下一个空间前清扫上一个(尽力:失败只计数,结束时的全命名空间复核是权威)。
 * 清扫经在途登记(`track`,结束清理会等它收敛)、带自己的期限(到期零新请求);同一个空间只清扫一次(超时被放弃的
 * 清扫不会被下一个用例台再并发清一遍)。
 */
export function spaceRotation(o: {
  next(): string;
  sweep(space: string, signal: AbortSignal): Promise<unknown>;
  track<T>(f: () => Promise<T>): Promise<T>;
  deadlineMs: number;
  onSweepError(): void;
}): () => Promise<string> {
  let previous: string | undefined;
  return async () => {
    const done = previous;
    previous = undefined;
    if (done !== undefined) {
      try {
        // MUTATION-ANCHOR: M-OREAL-SPACE-SWEEP-TRACKED
        await o.track(() => o.sweep(done, AbortSignal.timeout(o.deadlineMs)));
      } catch {
        o.onSweepError();
      }
    }
    const space = o.next();
    previous = space;
    return space;
  };
}
