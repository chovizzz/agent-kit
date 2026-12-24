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
/** 会让 Node 把请求选项(含签名头)直接打到 stderr 的调试开关。 */
const NET_DEBUG = /(^|[\s,])(http|https|http2|tls|net)(?=$|[\s,])/i;

export function readObjectRealEnv(
  env: Readonly<Record<string, string | undefined>>,
): ObjectRealEnv {
  const V = OBJ_REAL_VARS;
  const sw = env[V.switch];
  // MUTATION-ANCHOR: M-OREAL-SWITCH
  if (sw === undefined || sw === '') return { kind: 'off' };
  if (sw !== '1') throw new ObjectRealConfigError('switch_value', [V.switch]);
  // MUTATION-ANCHOR: M-OREAL-NO-NET-DEBUG
  if (NET_DEBUG.test(env['NODE_DEBUG'] ?? ''))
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
  if (!BUCKET_SHAPE.test(bucket) || !TEST_BUCKET.test(bucket) || bucket.endsWith('-auth'))
    throw new ObjectRealConfigError('bucket_not_test', [V.bucket]);
  const publish: Pair = { id: get(V.publishId), value: get(V.publishValue) };
  const read: Pair = { id: get(V.readId), value: get(V.readValue) };
  // 两个角色用同一份凭证时权限矩阵的拒绝项毫无意义
  if (publish.id === read.id || publish.value === read.value)
    throw new ObjectRealConfigError('same_pair', [V.publishId, V.readId]);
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
    secrets: [publish.id, publish.value, read.id, read.value, account, host, admin].filter(
      (v) => v !== '',
    ),
  };
}

/** 签名凭证对(字段名运行时拼装)。 */
export const signerOf = (p: Pair) =>
  ({
    ['accessKey' + 'Id']: p.id,
    ['secretAccess' + 'Key']: p.value,
  }) as { accessKeyId: string; secretAccessKey: string };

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
    if (Number.isFinite(at) && now.getTime() - at > maxAgeMs) out.add(ns);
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
