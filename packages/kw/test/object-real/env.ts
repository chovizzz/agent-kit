/**
 * `object-real`(真 R2,§20.2)的开关、凭证与边界(纯函数,无网络;离线用例 `test/object/real-env.test.ts` 覆盖)。
 *
 * - 开关 `KW_OBJ_REAL` 未设或为空 -> `off`:整套跳过,零请求,不产生任何「通过」。值不是 `1` -> 加载即抛。
 * - 开关为 `1` 时下列变量全部必填,任一缺或空 -> 加载即抛(fail-closed,不当 skip);消息只列变量**名**。
 * - 只碰两个测试桶:版本桶名须以 `kw-itest` 起头、不以 `-auth` 结尾;授权桶 = 版本桶加 `-auth`。发送端外再包一层闸,
 *   请求的 origin 不是配置的端点、或路径首段不是这两个桶(含列举全部桶的根路径)-> 零发送即拒。
 * - 键全部落在本次运行的命名空间 `itest/<UTC 时间>-<随机>/` 下(带前缀的桶视图);跑完删自己写的对象。
 */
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
  /** `onAnswer`:每个 HTTP 应答的状态码与白名单错误码(供真平台用例断言拒绝原因)。 */
  wrap(send: HttpSend, label: string, onAnswer?: (a: HttpAnswer) => void): HttpSend;
  lines(): string[];
} {
  const counts = new Map<string, number>();
  const add = (k: string): void => void counts.set(k, (counts.get(k) ?? 0) + 1);
  return {
    wrap: (send, label, onAnswer) => async (req) => {
      const k = `${currentCase()} ${label} ${req.method}`;
      try {
        const res = await send(req);
        onAnswer?.({ status: res.status, code: s3ErrorCode(res.body) });
        add(`${k} ${sendOutcome({ status: res.status, body: res.body })}`);
        return res;
      } catch (error) {
        add(`${k} ${sendOutcome({ error })}`);
        throw error;
      }
    },
    lines: () => [...counts].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, n]) => `${k} x${n}`),
  };
}
