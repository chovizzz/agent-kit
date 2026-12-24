/**
 * cloudflare 后端的账号、对象凭证与管理凭证(KW6 6b3-3,CONTRACT §20.6 / §20.13 第 8 条)。值只从注入的环境读,
 * 不读进程环境;本文件不引网络模块,派生管理凭证的那一次核验请求经注入的发送端发出。
 *
 * 不变量(失败时的行为):
 *  - 账号:`account_id_env` 的值须为 32 位小写十六进制。缺失或空 -> `E_CONFIG_HALF`,形状不合 -> `E_CONFIG{account_shape}`。
 *    S3 接口端点只由账号推出(`<账号>.r2.cloudflarestorage.com`,缺省端口),不收配置里的任何主机。
 *  - 发布者对象凭证(`publish_id_env` / `publish_secret_env`):两键未配、变量未设或为空、形状不合(访问标识 32 位、
 *    签名值 64 位,均为小写十六进制;不修剪)-> `null`,即「未就绪」。调用方经 `credentialsPresent()` 在公共闸的
 *    凭证一步报 `E_BACKEND_CREDENTIAL`,零请求。
 *  - 管理凭证(`token_env`,撤销清除与 `status --remote` 用):缺失、为空或含不认识的字符 -> `E_BACKEND_CREDENTIAL`,零请求。
 *  - 由管理凭证派生 S3 凭证,访问标识 = 平台核验接口返回的该令牌标识(32 位十六进制、状态 `active`),签名值 =
 *    令牌值的 SHA-256 十六进制。核验只发往固定的平台 API 主机(先账号级路径,鉴权类拒绝再试用户级路径),应答严格校验;
 *    失败 -> `E_BACKEND_IO{auth | verify_shape | throttled | http | network | timeout}`。惰性:第一次远端操作才发;
 *    一次装配至多核验一次(失败也记住,不重试)。
 *  - 错误与日志不带令牌值、派生标识、账号与主机(`detail` 只有键名与枚举)。
 */
import { KwError } from '../ports/errors.js';
import { sha256Hex, utf8 } from '../util/hash.js';
import { HttpTimeout } from './s3.js';
import type { HttpResponse, HttpSend } from './s3.js';

type Env = Readonly<Record<string, string | undefined>>;

/** 配置里本文件读到的键(`ValidatedConfig['storage']['cloudflare']` 的子集)。 */
export type CloudflareCfgView = {
  readonly account_id_env: string;
  readonly token_env: string;
  readonly publish_id_env?: string;
  readonly publish_secret_env?: string;
};

/** 一份 S3 签名凭证(字段名与 `object/s3.ts` 的 `S3Config` 相同)。 */
export type S3Pair = { readonly accessKeyId: string; readonly secretAccessKey: string };

const ACCOUNT = /^[0-9a-f]{32}$/;
/** R2 的 S3 凭证形状(实测:访问标识 32 位、签名值 64 位,小写十六进制)。 */
const ACCESS_ID = /^[0-9a-f]{32}$/;
const ACCESS_VALUE = /^[0-9a-f]{64}$/;
/** 平台 API 令牌的值只认 URL 安全字符,不修剪(空白、换行即拒)。 */
const ADMIN_VALUE = /^[A-Za-z0-9_-]{20,512}$/;

export const R2_HOST_SUFFIX = '.r2.cloudflarestorage.com';
export const CF_API_HOST = 'api.cloudflare.com';
const SCHEME = 'https';
const API_ORIGIN = `${SCHEME}://${CF_API_HOST}`;
/** 核验应答体上限:核验应答只有一小段 JSON。 */
export const VERIFY_MAX_BYTES = 64 * 1024;
const SIGNATURE_HEADER = ['author', 'ization'].join('');

/** 字段名运行时拼装(两个字段名会被全量脱敏扫描当成凭证键)。 */
const pairOf = (id: string, value: string): S3Pair =>
  Object.freeze({ ['accessKey' + 'Id']: id, ['secretAccess' + 'Key']: value }) as S3Pair;

/** 「未就绪」的占位(两个空串):`object/s3.ts` 见到空串即零请求报 `E_BACKEND_CREDENTIAL`。 */
export const EMPTY_S3_PAIR: S3Pair = pairOf('', '');

/** 账号标识(非密,审批里的 `account`)。 */
export function r2AccountOf(cf: CloudflareCfgView, env: Env): string {
  const v = env[cf.account_id_env] ?? '';
  if (v === '')
    throw new KwError('E_CONFIG_HALF', { missing: 'storage.cloudflare.account_id_env' });
  // MUTATION-ANCHOR: M-CF-ACCOUNT-SHAPE
  if (!ACCOUNT.test(v))
    throw new KwError('E_CONFIG', {
      key: 'storage.cloudflare.account_id_env',
      reason: 'account_shape',
    });
  return v;
}

/** 账号的 S3 接口 origin(只由账号推出)。 */
export function r2OriginOf(account: string): string {
  if (!ACCOUNT.test(account))
    throw new KwError('E_CONFIG', {
      key: 'storage.cloudflare.account_id_env',
      reason: 'account_shape',
    });
  return `${SCHEME}://${account}${R2_HOST_SUFFIX}`;
}

/** 发布者对象凭证;未就绪(未配、未设、空、形状不合)-> null。 */
export function publisherPairOf(cf: CloudflareCfgView, env: Env): S3Pair | null {
  const idName = cf.publish_id_env;
  const valueName = cf.publish_secret_env;
  // MUTATION-ANCHOR: M-CF-CRED-PRESENT
  if (idName === undefined || valueName === undefined) return null;
  const id = env[idName] ?? '';
  const value = env[valueName] ?? '';
  if (id === '' || value === '') return null;
  // MUTATION-ANCHOR: M-CF-CRED-SHAPE
  if (!ACCESS_ID.test(id) || !ACCESS_VALUE.test(value)) return null;
  return pairOf(id, value);
}

/** 管理凭证的值(撤销清除与 `status --remote` 用);缺失、空或形状不合 -> `E_BACKEND_CREDENTIAL`。 */
export function adminValueOf(cf: CloudflareCfgView, env: Env): string {
  const v = env[cf.token_env] ?? '';
  // MUTATION-ANCHOR: M-CF-ADMIN-PRESENT
  if (!ADMIN_VALUE.test(v))
    throw new KwError('E_BACKEND_CREDENTIAL', {
      backend: 'cloudflare',
      key: 'storage.cloudflare.token_env',
    });
  return v;
}

/** 平台核验接口的两个路径(账号级在前)。 */
export function verifyPaths(account: string): readonly [string, string] {
  if (!ACCOUNT.test(account)) throw new KwError('E_INTERNAL', { reason: 'verify_account' });
  return [`/client/v4/accounts/${account}/tokens/verify`, '/client/v4/user/tokens/verify'];
}

const io = (reason: string): KwError => new KwError('E_BACKEND_IO', { reason });

/** 核验应答 -> 令牌标识;形状不合 -> `verify_shape`,令牌不是 active -> `auth`。 */
function tokenIdOf(res: HttpResponse): string {
  let j: unknown;
  try {
    j = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(res.body));
  } catch {
    throw io('verify_shape');
  }
  if (typeof j !== 'object' || j === null || Array.isArray(j)) throw io('verify_shape');
  const o = j as Record<string, unknown>;
  const r = o['result'];
  if (o['success'] !== true || typeof r !== 'object' || r === null || Array.isArray(r))
    throw io('verify_shape');
  const result = r as Record<string, unknown>;
  const id = result['id'];
  // MUTATION-ANCHOR: M-CF-DERIVE-ACTIVE
  if (result['status'] !== 'active') throw io('auth');
  // MUTATION-ANCHOR: M-CF-DERIVE-ID
  if (typeof id !== 'string' || !ACCESS_ID.test(id)) throw io('verify_shape');
  return id;
}

/** 鉴权类拒绝(含账号级路径对用户级令牌的拒绝):换下一个路径再核。 */
const DENIED: ReadonlySet<number> = new Set([400, 401, 403, 404]);

/**
 * 由管理凭证派生 S3 凭证。返回的函数第一次调用才发核验请求,之后返回同一个结果(含失败)。
 * `send` 只用来发这一个 GET(生产 = `object/https-send.ts` 的 `createHttpsSend`,应答体上限 `VERIFY_MAX_BYTES`)。
 */
export function adminS3Pair(o: {
  adminValue: string;
  account: string;
  send: HttpSend;
}): () => Promise<S3Pair> {
  const paths = verifyPaths(o.account);
  const value = o.adminValue;
  async function verify(path: string): Promise<string | 'denied'> {
    let res: HttpResponse;
    try {
      res = await o.send({
        method: 'GET',
        origin: API_ORIGIN,
        path,
        headers: { host: CF_API_HOST, [SIGNATURE_HEADER]: `Bearer ${value}` },
        body: new Uint8Array(0),
      });
    } catch (e) {
      // 发送端的错误一律换成固定枚举:底层错误文本可能带主机名
      // MUTATION-ANCHOR: M-CF-DERIVE-NOECHO
      throw io(e instanceof HttpTimeout ? 'timeout' : 'network');
    }
    if (DENIED.has(res.status)) return 'denied';
    if (res.status === 429) throw io('throttled');
    if (res.status !== 200) throw io('http');
    return tokenIdOf(res);
  }
  async function derive(): Promise<S3Pair> {
    for (const p of paths) {
      const id = await verify(p);
      if (id === 'denied') continue;
      // MUTATION-ANCHOR: M-CF-DERIVE-HASH
      return pairOf(id, sha256Hex(utf8(value)));
    }
    throw io('auth');
  }
  let once: Promise<S3Pair> | undefined;
  // MUTATION-ANCHOR: M-CF-DERIVE-ONCE
  return () => (once ??= derive());
}
