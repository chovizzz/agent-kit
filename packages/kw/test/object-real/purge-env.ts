/**
 * `object-real` 撤销清除用例(`purge.test.ts`,KW6 6b3-3)的边界(纯函数,无网络;离线用例
 * `test/object/real-purge-env.test.ts` 覆盖)。
 *
 * 管理凭证(平台 API 令牌)派生出的 S3 凭证是**整账户** R2 读写(测试账号与别的桶同一账户),所以本用例的发送端在
 * `env.ts` 的两桶闸之外再包一层命名空间闸:
 *  - 对象请求(GET / PUT / DELETE)的键须在本次运行命名空间 `ns` 之下,且能原样删除(没有空段与 `.` / `..` 段);
 *  - 列举只许 GET `list-type=2`,前缀在 `ns` 之下,查询参数只认列举客户端生成的三个(解码失败同样拒);
 *  - 清扫用的那一份闸(`scope: 'any-run'`)放宽到「任一运行命名空间之下」,列举前缀另认 `itest/` 与运行命名空间本身;
 *  - 平台 API 只许 GET 两个令牌核验路径。
 * 不合即零发送拒(`E_INTERNAL{object_real_guard}`)。开关为 1 时管理凭证必填,缺失或形状不合 -> 加载即抛,只列变量名。
 */
import { KwError } from '../../src/ports/errors.js';
import { CF_API_HOST, verifyPaths } from '../../src/object/cf-credentials.js';
import type { PurgeHttpSend } from '../../src/object/https-send.js';
import type { ObjectAuthPurgeStore, ObjectPurgeStore } from '../../src/object/port.js';
import { deletableKey } from '../../src/object/s3-purge.js';
import type { HttpSend } from '../../src/object/s3.js';
import { OBJ_REAL_VARS, ObjectRealConfigError, bucketOfPath, inRunNamespace } from './env.js';

const guardError = (): KwError => new KwError('E_INTERNAL', { reason: 'object_real_guard' });
const NS = /^itest\/\d{8}T\d{6}Z-[0-9a-f]{8}\/$/;
const ADMIN_SHAPE = /^[A-Za-z0-9_-]{20,512}$/;

/** 管理凭证的值(开关为 1 时调用):缺失或空 -> `missing`,形状不合 -> `credential_shape`;只列变量名。 */
export function readAdminValue(env: Readonly<Record<string, string | undefined>>): string {
  const v = env[OBJ_REAL_VARS.admin] ?? '';
  if (v === '') throw new ObjectRealConfigError('missing', [OBJ_REAL_VARS.admin]);
  if (!ADMIN_SHAPE.test(v))
    throw new ObjectRealConfigError('credential_shape', [OBJ_REAL_VARS.admin]);
  return v;
}

/** 列举客户端(`object/s3.ts`)实际生成的查询参数;别的参数一律不放行。 */
const LIST_PARAMS: ReadonlySet<string> = new Set(['list-type', 'prefix', 'continuation-token']);

/** 列举请求的查询参数(解码后);不是列举、有别的参数、重复或解码失败 -> null。 */
function listQuery(qs: string): Map<string, string> | null {
  if (qs === '') return null;
  const q = new Map<string, string>();
  try {
    for (const kv of qs.split('&')) {
      const i = kv.indexOf('=');
      const k = decodeURIComponent(i < 0 ? kv : kv.slice(0, i));
      // MUTATION-ANCHOR: M-OREAL-PURGE-LIST-PARAMS
      if (q.has(k) || !LIST_PARAMS.has(k)) return null;
      q.set(k, decodeURIComponent(i < 0 ? '' : kv.slice(i + 1)));
    }
  } catch {
    return null;
  }
  return q;
}

/** 键或列举前缀是否在允许的范围里。 */
function inScope(
  s: string,
  scope: { kind: 'run'; ns: string } | { kind: 'any-run' },
  list: boolean,
): boolean {
  if (scope.kind === 'run') return s.startsWith(scope.ns);
  // 清扫:列举前缀可以是 `itest/` 或某个运行命名空间本身;键须在某个运行命名空间之下
  if (list && (s === 'itest/' || NS.test(s))) return true;
  return inRunNamespace(s);
}

/**
 * 命名空间闸(包在清除发送端外):origin 须为配置端点,桶须为两测试桶之一,键 / 列举前缀须在范围里。
 * `scope.kind === 'run'` 时 `ns` 须是运行命名空间的形状。
 */
export function nsGuard(
  send: PurgeHttpSend,
  o: {
    origin: string;
    buckets: readonly string[];
    scope: { kind: 'run'; ns: string } | { kind: 'any-run' };
  },
): PurgeHttpSend {
  if (o.scope.kind === 'run' && !NS.test(o.scope.ns)) throw guardError();
  const scope = o.scope;
  return (req) => {
    const at = req.path.indexOf('?');
    const p = at < 0 ? req.path : req.path.slice(0, at);
    const qs = at < 0 ? '' : req.path.slice(at + 1);
    const bucket = bucketOfPath(p);
    if (req.origin !== o.origin || bucket === null || !o.buckets.includes(bucket))
      return Promise.reject(guardError());
    if (p === `/${bucket}`) {
      const q = listQuery(qs);
      const prefix = q?.get('prefix');
      const ok =
        req.method === 'GET' &&
        q !== null &&
        q.get('list-type') === '2' &&
        prefix !== undefined &&
        inScope(prefix, scope, true);
      return ok ? send(req) : Promise.reject(guardError());
    }
    if (qs !== '' || !p.startsWith(`/${bucket}/`)) return Promise.reject(guardError());
    let key: string;
    try {
      key = decodeURIComponent(p.slice(bucket.length + 2));
    } catch {
      return Promise.reject(guardError());
    }
    // MUTATION-ANCHOR: M-OREAL-PURGE-NS-GUARD
    if (!deletableKey(key) || !inScope(key, scope, false)) return Promise.reject(guardError());
    return send(req);
  };
}

/** 平台 API 闸:只许 GET 两个令牌核验路径(本账号)。 */
export function apiGuard(send: HttpSend, account: string): HttpSend {
  const paths = verifyPaths(account);
  const origin = `${['https', ''].join(':')}//${CF_API_HOST}`;
  return (req) =>
    req.method === 'GET' && req.origin === origin && paths.includes(req.path)
      ? send(req)
      : Promise.reject(guardError());
}

/** 带前缀的清除视图:版本端在 `<ns>v/`,授权桶在 `<ns>a/`;列举结果不在前缀下即拒。 */
export function prefixedPurgeStores(
  s: { versions: ObjectPurgeStore; auth: ObjectAuthPurgeStore },
  ns: string,
): { versions: ObjectPurgeStore; auth: ObjectAuthPurgeStore } {
  if (!NS.test(ns)) throw guardError();
  const vp = `${ns}v/`;
  const ap = `${ns}a/`;
  const strip = async (keys: Promise<readonly string[]>, p: string): Promise<string[]> => {
    const ks = await keys;
    if (ks.some((k) => !k.startsWith(p))) throw guardError();
    return ks.map((k) => k.slice(p.length));
  };
  return {
    versions: {
      get: (k) => s.versions.get(`${vp}${k}`),
      list: (p) => strip(s.versions.list(`${vp}${p}`), vp),
      createIfAbsent: (k, b) => s.versions.createIfAbsent(`${vp}${k}`, b),
      remove: (k) => s.versions.remove(`${vp}${k}`),
    },
    auth: {
      get: (k) => s.auth.get(`${ap}${k}`),
      list: (p) => strip(s.auth.list(`${ap}${p}`), ap),
      replaceIfMatch: (k, e, b) => s.auth.replaceIfMatch(`${ap}${k}`, e, b),
      remove: (k) => s.auth.remove(`${ap}${k}`),
    },
  };
}
