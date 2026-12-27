/**
 * `object-real` 的 Worker 真账号用例(`worker.test.ts`,KW6 6b3-5)的开关、资源名与边界(纯函数,无网络;离线用例
 * `test/object/real-worker-env.test.ts` 覆盖)。
 *
 * - 开关:`KW_OBJ_REAL=1`(基础开关,见 `env.ts`)之外另要 `KW_OBJ_REAL_WORKER=1`;未设或为空 -> 整套跳过、零请求;
 *   不是 `1` -> 加载即抛。开着时管理凭证与 Worker 的两桶只读凭证必填,缺或形状不合 -> 加载即抛,只列变量名。
 * - 资源名全部固定、带 `kw-itest` 前缀:版本桶 `kw-itest-wk`、授权桶 `kw-itest-wk-auth`、Worker `kw-itest-wk`;
 *   建桶接口的探测桶 `kw-itest-mk-<8 位十六进制>`(每次运行新名,用完即删)。不碰别的任何资源。
 * - 管理凭证与派生出的 S3 凭证是整账户的,发送端一律外包闸,不合即零发送拒(`E_INTERNAL{object_real_guard}`):
 *   平台 API 只许本用例用到的方法与路径(资源名只认上面几个);S3 只许两个 Worker 桶;Worker 调用只许
 *   `<Worker 名>.<子域>.workers.dev` 这一个主机的 `/mcp`。
 */
import { CF_API_HOST, verifyPaths } from '../../src/object/cf-credentials.js';
import type { AdminHttpRequest, PurgeHttpRequest } from '../../src/object/https-send.js';
import type { HttpResponse } from '../../src/object/s3.js';
import { KwError } from '../../src/ports/errors.js';
import { ObjectRealConfigError, bucketOfPath } from './env.js';
import type { ObjectRealEnv, Pair } from './env.js';
import { readAdminValue } from './purge-env.js';

export const WK_VARS = Object.freeze({
  switch: 'KW_OBJ_REAL_WORKER',
  /** Worker 的两桶只读凭证(R2 对象只读,限两个 Worker 桶)。 */
  readId: 'KW_OBJ_REAL_WK_READ_ID',
  readValue: 'KW_OBJ_REAL_WK_READ_SECRET',
});

/** 固定资源名。 */
export const WK = Object.freeze({
  bucket: 'kw-itest-wk',
  authBucket: 'kw-itest-wk-auth',
  worker: 'kw-itest-wk',
  /** 配置里的项目名(合成)。 */
  project: 'demo',
});
const MK_BUCKET = /^kw-itest-mk-[0-9a-f]{8}$/;
/** 建桶接口探测桶的名字(每次运行新名)。 */
export const mkBucketName = (rand8: string): string => {
  const n = `kw-itest-mk-${rand8}`;
  if (!MK_BUCKET.test(n)) throw guardError();
  return n;
};

const ACCESS_ID = /^[0-9a-f]{32}$/;
const ACCESS_VALUE = /^[0-9a-f]{64}$/;

export type WorkerRealOn = {
  readonly kind: 'on';
  readonly admin: string;
  /** Worker 的两桶只读凭证。 */
  readonly read: Pair;
  /** 不得出现在任何输出里的值(基础开关的那组加上本用例的两份)。 */
  readonly secrets: readonly string[];
};
export type WorkerRealEnv = { readonly kind: 'off' } | WorkerRealOn;

export function readWorkerRealEnv(
  env: Readonly<Record<string, string | undefined>>,
  base: ObjectRealEnv,
): WorkerRealEnv {
  const sw = env[WK_VARS.switch];
  // MUTATION-ANCHOR: M-OREAL-WK-SWITCH
  if (base.kind === 'off' || sw === undefined || sw === '') return { kind: 'off' };
  if (sw !== '1') throw new ObjectRealConfigError('switch_value', [WK_VARS.switch]);
  const admin = readAdminValue(env);
  const missing = [WK_VARS.readId, WK_VARS.readValue].filter((n) => (env[n] ?? '') === '');
  if (missing.length > 0) throw new ObjectRealConfigError('missing', missing);
  const read: Pair = { id: env[WK_VARS.readId] as string, value: env[WK_VARS.readValue] as string };
  // MUTATION-ANCHOR: M-OREAL-WK-CRED-SHAPE
  const bad = [
    ...(ACCESS_ID.test(read.id) ? [] : [WK_VARS.readId]),
    ...(ACCESS_VALUE.test(read.value) ? [] : [WK_VARS.readValue]),
  ];
  if (bad.length > 0) throw new ObjectRealConfigError('credential_shape', bad);
  return {
    kind: 'on',
    admin,
    read,
    secrets: [...base.secrets, admin, read.id, read.value],
  };
}

const guardError = (): KwError => new KwError('E_INTERNAL', { reason: 'object_real_guard' });
const API_ORIGIN = `${['https', ''].join(':')}//${CF_API_HOST}`;

/** 平台 API 上本用例允许的请求(方法 + 路径;建桶另核请求体)。 */
export function apiAllowed(
  account: string,
  req: {
    method: string;
    origin: string;
    path: string;
    headers: Record<string, string>;
    body: Uint8Array;
  },
): boolean {
  if (req.origin !== API_ORIGIN || req.headers['host'] !== CF_API_HOST) return false;
  const base = `/client/v4/accounts/${account}`;
  const bucketOk = (b: string): boolean =>
    b === WK.bucket || b === WK.authBucket || MK_BUCKET.test(b);
  const { method, path } = req;
  if (method === 'GET' && (verifyPaths(account) as readonly string[]).includes(path)) return true;
  if (method === 'GET' && path === `${base}/workers/subdomain`) return true;
  if (method === 'GET' && path === `${base}/r2/buckets?name_contains=kw-itest-mk-&per_page=100`)
    return true;
  const bucket = new RegExp(`^${base}/r2/buckets/([a-z0-9-]+)(/domains/(managed|custom))?$`).exec(
    path,
  );
  if (bucket !== null && bucketOk(bucket[1] as string)) {
    if (method === 'GET') return true;
    // 只有探测桶可删(两个 Worker 桶留着:只读凭证限定在它们上)
    return method === 'DELETE' && bucket[2] === undefined && MK_BUCKET.test(bucket[1] as string);
  }
  if (method === 'POST' && path === `${base}/r2/buckets`) {
    try {
      const j = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(req.body)) as unknown;
      return (
        typeof j === 'object' &&
        j !== null &&
        Object.keys(j).join(',') === 'name' &&
        typeof (j as { name: unknown }).name === 'string' &&
        bucketOk((j as { name: string }).name)
      );
    } catch {
      return false;
    }
  }
  const script = `${base}/workers/scripts/${WK.worker}`;
  if (method === 'GET' && path === `${script}/settings`) return true;
  if (method === 'PUT' && path === script) return true;
  if (method === 'DELETE' && path === script) return true;
  if ((method === 'GET' || method === 'POST') && path === `${script}/subdomain`) return true;
  return false;
}

/** 平台 API 闸(管理接口发送端:GET / PUT / POST)。 */
export function apiGuardAdmin(
  send: (r: AdminHttpRequest) => Promise<HttpResponse>,
  account: string,
): (r: AdminHttpRequest) => Promise<HttpResponse> {
  // MUTATION-ANCHOR: M-OREAL-WK-API-GUARD
  return (req) => (apiAllowed(account, req) ? send(req) : Promise.reject(guardError()));
}

/** 平台 API 闸(测试清理用的删除发送端:只许删 Worker 与探测桶,外加只读的列举)。 */
export function apiGuardDelete(
  send: (r: PurgeHttpRequest) => Promise<HttpResponse>,
  account: string,
): (r: PurgeHttpRequest) => Promise<HttpResponse> {
  return (req) =>
    (req.method === 'DELETE' || req.method === 'GET') && apiAllowed(account, req)
      ? send(req)
      : Promise.reject(guardError());
}

/** S3 闸(清理用删除发送端):origin 是配置端点,桶只许两个 Worker 桶;列举只认列举客户端的三个参数。 */
export function s3GuardWk(
  send: (r: PurgeHttpRequest) => Promise<HttpResponse>,
  origin: string,
): (r: PurgeHttpRequest) => Promise<HttpResponse> {
  const allowed: readonly string[] = [WK.bucket, WK.authBucket];
  return (req) => {
    const b = bucketOfPath(req.path);
    // MUTATION-ANCHOR: M-OREAL-WK-S3-GUARD
    if (req.origin !== origin || b === null || !allowed.includes(b))
      return Promise.reject(guardError());
    const [p = '', qs] = req.path.split('?');
    if (qs !== undefined) {
      const keys = qs.split('&').map((kv) => kv.split('=')[0]);
      const ok =
        req.method === 'GET' &&
        p === `/${b}` &&
        keys.every((k) => k === 'list-type' || k === 'prefix' || k === 'continuation-token');
      return ok ? send(req) : Promise.reject(guardError());
    }
    if (!p.startsWith(`/${b}/`)) return Promise.reject(guardError());
    return send(req);
  };
}

/** workers.dev 上本 Worker 的 origin;子域须合 DNS 标签文法。 */
export function workerOrigin(subdomain: string): string {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(subdomain)) throw guardError();
  return `${['https', ''].join(':')}//${WK.worker}.${subdomain}.workers.dev`;
}

/** Worker 调用闸:只许这一个 origin 的 `/mcp`(查询串只在故意测 400 的那一例里出现)。 */
export function workerGuard(
  send: (r: AdminHttpRequest) => Promise<HttpResponse>,
  origin: string,
): (r: AdminHttpRequest) => Promise<HttpResponse> {
  return (req) =>
    req.origin === origin && (req.path === '/mcp' || req.path === '/mcp?probe=1')
      ? send(req)
      : Promise.reject(guardError());
}

/** 发送结局是不是传输故障(网络错 / 超时 / 5xx):「判无结论并限次重做」只看它。闸的拒绝不算。 */
export function isFault(r: { status: number } | { error: unknown }): boolean {
  if ('error' in r) return !(r.error instanceof KwError);
  return r.status >= 500;
}

/**
 * 有上限的轮询(不睡眠):反复调 `probe` 直到它返回 true 或用完 `maxTries` / 到 `deadlineMs`;返回观测值
 * (首次成立时距开始的毫秒数、尝试次数、期间探测抛错的次数)。不成立 -> `ms` 为 null。
 */
export async function pollUntil(o: {
  probe(): Promise<boolean>;
  maxTries: number;
  deadlineMs: number;
  now: () => number;
}): Promise<{ ms: number | null; tries: number; errors: number }> {
  const t0 = o.now();
  let tries = 0;
  let errors = 0;
  // MUTATION-ANCHOR: M-OREAL-WK-POLL-BOUND
  while (tries < o.maxTries && o.now() - t0 < o.deadlineMs) {
    tries++;
    let hit = false;
    try {
      hit = await o.probe();
    } catch {
      errors++;
    }
    if (hit) return { ms: o.now() - t0, tries, errors };
  }
  return { ms: null, tries, errors };
}
