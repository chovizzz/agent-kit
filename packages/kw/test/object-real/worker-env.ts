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

const ADMIN_METHODS: ReadonlySet<string> = new Set(['GET', 'PUT', 'POST']);

/** 平台 API 闸(管理接口发送端:只放 GET / PUT / POST;类型之外的方法在运行时拒)。 */
export function apiGuardAdmin(
  send: (r: AdminHttpRequest) => Promise<HttpResponse>,
  account: string,
): (r: AdminHttpRequest) => Promise<HttpResponse> {
  // MUTATION-ANCHOR: M-OREAL-WK-API-GUARD
  return (req) =>
    // MUTATION-ANCHOR: M-OREAL-WK-API-ADMIN-METHODS
    ADMIN_METHODS.has(req.method) && apiAllowed(account, req)
      ? send(req)
      : Promise.reject(guardError());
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
    const at = req.path.indexOf('?');
    const p = at < 0 ? req.path : req.path.slice(0, at);
    const qs = at < 0 ? undefined : req.path.slice(at + 1);
    // MUTATION-ANCHOR: M-OREAL-WK-S3-QUERY
    if (qs?.includes('?') === true) return Promise.reject(guardError());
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

/** 是不是本测试闸的拒绝(`E_INTERNAL{object_real_guard}`)。 */
export const isGuardRefusal = (e: unknown): boolean =>
  e instanceof KwError && e.code === 'E_INTERNAL' && e.detail['reason'] === 'object_real_guard';

/** 发送结局是不是传输故障(网络错 / 超时 / 5xx):「判无结论并限次重做」只看它。只有闸的拒绝不算。 */
export function isFault(r: { status: number } | { error: unknown }): boolean {
  // MUTATION-ANCHOR: M-OREAL-WK-FAULT-GUARD-ONLY
  if ('error' in r) return !isGuardRefusal(r.error);
  return r.status >= 500;
}

/**
 * 有上限的轮询(不睡眠):反复调 `probe` 直到它返回 true 或用完 `maxTries` / 到 `deadlineMs`;返回观测值
 * (首次成立时距开始的毫秒数、尝试次数、期间探测抛错的次数)。不成立 -> `ms` 为 null。闸的拒绝立即上抛,不重试。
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
    } catch (e) {
      // MUTATION-ANCHOR: M-OREAL-WK-POLL-GUARD-THROWS
      if (isGuardRefusal(e)) throw e;
      errors++;
    }
    if (hit) return { ms: o.now() - t0, tries, errors };
  }
  return { ms: null, tries, errors };
}

/**
 * 等平台状态收敛的轮询(路由就绪、撤销生效)。期间的网络错与 5xx 是预期的瞬态,`call` 须走不计故障的发送端;只有
 * 「到上限仍未收敛、且期间有传输错」才经 `onFault` 记一次故障。
 */
export async function pollSettling<R extends { status: number }>(o: {
  call(): Promise<R>;
  hit(r: R): boolean;
  maxTries: number;
  deadlineMs: number;
  now: () => number;
  onFault(): void;
}): Promise<{ ms: number | null; tries: number; errors: number }> {
  const r = await pollUntil({
    maxTries: o.maxTries,
    deadlineMs: o.deadlineMs,
    now: o.now,
    probe: async () => {
      const res = await o.call();
      if (isFault(res)) throw new Error('WK_PROBE_FAULT');
      return o.hit(res);
    },
  });
  // MUTATION-ANCHOR: M-OREAL-WK-POLL-NOT-FAULT
  if (r.ms === null && r.errors > 0) o.onFault();
  return r;
}

/**
 * 测试里一次 `kw setup cloudflare` 的参数。`--revoke` / `--rotate` 不部署 Worker,带只读凭证旗标即被命令拒绝
 * (`flag_conflict`),所以这两种不带。
 */
export function setupArgs(config: string, extra: readonly string[]): string[] {
  const narrowing = extra.includes('--revoke') || extra.includes('--rotate');
  return [
    'setup',
    'cloudflare',
    '--config',
    config,
    '--json',
    // MUTATION-ANCHOR: M-OREAL-WK-REVOKE-ARGS
    ...(narrowing ? [] : ['--read-id-env', 'KW_RID', '--read-secret-env', 'KW_RVAL']),
    ...extra,
  ];
}

/** setup 失败时的诊断行:只取 stderr 里固定文法的 `step` 与 `reason`,不带原文。 */
export function setupFailureLine(code: number, err: string): string {
  const pick = (name: string): string =>
    new RegExp(`"${name}":"([a-z][a-z0-9_.]{0,63})"`).exec(err)?.[1] ?? '-';
  return `WK-SETUP-FAIL code=${code} step=${pick('step')} reason=${pick('reason')}`;
}

const WRITE_METHODS: ReadonlySet<string> = new Set(['PUT', 'POST', 'DELETE', 'PATCH']);

/** 记写请求(发出即记,成败不论)的外包层。 */
export function countWrites<R extends { method: string }>(
  send: (r: R) => Promise<HttpResponse>,
  onWrite: () => void,
): (r: R) => Promise<HttpResponse> {
  return (req) => {
    // MUTATION-ANCHOR: M-OREAL-WK-WRITE-COUNT
    if (WRITE_METHODS.has(req.method)) onWrite();
    return send(req);
  };
}

/**
 * 跑一步自带有限次重试与复核的动作(现场清理):成功返回说明期间的瞬态错已经恢复,不得让之后的断言失败被当成
 * 「无结论」重做,故障计数退回原值;抛错时照记。
 */
export async function recoveredOk(
  counter: { get(): number; set(n: number): void },
  step: () => Promise<void>,
): Promise<void> {
  const before = counter.get();
  await step();
  // MUTATION-ANCHOR: M-OREAL-WK-CLEANUP-NOT-FAULT
  counter.set(before);
}

/** 现场清理的上限:每项至多 `tries` 次;删除阶段总时间超过 `budgetMs` 后不再删,复核仍各查一次。 */
export const CLEANUP_LIMITS = Object.freeze({
  tries: 3,
  budgetMs: 240_000,
  /** 清理与复核用的发送端超时:比生产缺省短,保证钩子时限内能打出残留报告。 */
  sendTimeoutMs: 20_000,
});

/** 清理用到的动作(测试侧接线见 `worker.test.ts`;每个都经上面的闸)。 */
export type ScenePorts = {
  deleteWorker(): Promise<number>;
  /** 读本 Worker 设置的状态码:200 在、404 不在,别的一律算查不到。 */
  workerStatus(): Promise<number>;
  listKeys(bucket: string): Promise<readonly string[]>;
  deleteKey(bucket: string, key: string): Promise<number>;
  listProbeBuckets(): Promise<readonly string[]>;
  deleteProbeBucket(name: string): Promise<number>;
};

/** 复核结果;null = 查不到。 */
export type SceneReport = {
  readonly keysLeft: number | null;
  readonly workerPresent: boolean | null;
  readonly probesLeft: number | null;
  /** 查不到的项。 */
  readonly unknown: readonly string[];
  /** 查到仍有对象的桶(另一个桶查不到时也照记)。 */
  readonly keyResidue: readonly string[];
};

const GONE: ReadonlySet<number> = new Set([200, 204, 404]);

/**
 * 清掉本用例建的全部东西:Worker、两个 Worker 桶里的全部对象(这两个桶专供本用例,`setup` 写在桶根的键也在内)、
 * 探测桶;然后复核。单项失败不挡后面的项;本函数不抛,结论交给 `assertSceneClean`。
 */
export async function cleanupScene(ports: ScenePorts, now: () => number): Promise<SceneReport> {
  const t0 = now();
  const spent = (): boolean => now() - t0 >= CLEANUP_LIMITS.budgetMs;
  const remove = async (f: () => Promise<number>): Promise<void> => {
    for (let n = 0; n < CLEANUP_LIMITS.tries && !spent(); n++) {
      try {
        if (GONE.has(await f())) return;
      } catch {
        // 删没删掉由复核判定
      }
    }
  };
  /** 查询至少做一次,时间用完也查。 */
  const ask = async <T>(f: () => Promise<T>): Promise<{ v: T } | null> => {
    for (let n = 0; n < CLEANUP_LIMITS.tries && (n === 0 || !spent()); n++) {
      try {
        return { v: await f() };
      } catch {
        // 用完次数仍失败 -> 查不到
      }
    }
    return null;
  };
  const buckets = [WK.bucket, WK.authBucket];

  // MUTATION-ANCHOR: M-OREAL-WK-CLEANUP-ALL
  await remove(() => ports.deleteWorker());
  for (const b of buckets) {
    const keys = await ask(() => ports.listKeys(b));
    for (const k of keys?.v ?? []) await remove(() => ports.deleteKey(b, k));
  }
  const probes = await ask(() => ports.listProbeBuckets());
  for (const p of probes?.v ?? []) await remove(() => ports.deleteProbeBucket(p));

  const unknown: string[] = [];
  const keyResidue: string[] = [];
  let keysLeft: number | null = 0;
  for (const b of buckets) {
    const left = await ask(() => ports.listKeys(b));
    if (left === null) {
      unknown.push(`keys:${b}`);
      keysLeft = null;
      continue;
    }
    // MUTATION-ANCHOR: M-OREAL-WK-CLEANUP-BOTH-BUCKETS
    if (left.v.length > 0) keyResidue.push(b);
    if (keysLeft !== null) keysLeft += left.v.length;
  }
  const worker = await ask(async () => {
    const s = await ports.workerStatus();
    if (s !== 200 && s !== 404) throw new Error('WK_WORKER_STATUS');
    return s === 200;
  });
  if (worker === null) unknown.push('worker');
  const after = await ask(() => ports.listProbeBuckets());
  if (after === null) unknown.push('mk_buckets');
  return {
    keysLeft,
    workerPresent: worker === null ? null : worker.v,
    probesLeft: after === null ? null : after.v.length,
    unknown,
    keyResidue,
  };
}

/** 报告的单行(查不到打 -1 / null)。 */
export const sceneLine = (r: SceneReport): string =>
  `keys_left=${r.keysLeft ?? -1} worker_present=${String(r.workerPresent)} mk_buckets_left=${r.probesLeft ?? -1}`;

/** 有残留或任何一项查不到即抛,消息里列出是哪几项。 */
export function assertSceneClean(r: SceneReport): void {
  const residue = [
    ...(r.keyResidue.length > 0 ? ['keys'] : []),
    ...(r.workerPresent === true ? ['worker'] : []),
    ...(r.probesLeft !== null && r.probesLeft > 0 ? ['mk_buckets'] : []),
  ];
  // MUTATION-ANCHOR: M-OREAL-WK-CLEANUP-UNKNOWN-FAILS
  if (residue.length > 0 || r.unknown.length > 0)
    throw new Error(
      `WK-CLEANUP residue=[${residue.join(',')}] unknown=[${r.unknown.join(',')}] ${sceneLine(r)} key_buckets=[${r.keyResidue.join(',')}]`,
    );
}

/**
 * 开门块(6b3 开门)真账号核实 b:Worker 设置应答里 `observability` 的形状,只取键名与布尔(不取任何别的值)。
 * 输出是一行固定文法:`obs=<absent|null|bad|keys:a,b> enabled=<true|false|absent|bad> logs=<…> traces=<…> logpush=<…>`;
 * 分项写作 `absent | null | bad | keys:<键名>/enabled=<true|false|absent|bad>`。键名只收 `[a-z_]{1,32}`,别的键记作 `?`。
 * 应答不是 `{success:true, result:{…}}` 的信封 -> `obs=unreadable`(只记这一个词)。
 */
export function observabilityShape(json: unknown): string {
  const isObj = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  const keysOf = (o: Record<string, unknown>): string =>
    Object.keys(o)
      .map((k) => (/^[a-z_]{1,32}$/.test(k) ? k : '?'))
      .sort()
      .join(',');
  const flag = (o: Record<string, unknown>, k: string): string => {
    if (!Object.hasOwn(o, k)) return 'absent';
    const v = o[k];
    return typeof v === 'boolean' ? String(v) : 'bad';
  };
  const part = (v: unknown): string => {
    if (v === undefined) return 'absent';
    if (v === null) return 'null';
    if (!isObj(v)) return 'bad';
    return `keys:${keysOf(v)}/enabled=${flag(v, 'enabled')}`;
  };
  // MUTATION-ANCHOR: M-OREAL-WK-OBS-ENVELOPE
  if (!isObj(json) || json['success'] !== true || !isObj(json['result'])) return 'obs=unreadable';
  const r = json['result'];
  const ob = r['observability'];
  const lp = flag(r, 'logpush');
  if (ob === undefined || ob === null || !isObj(ob))
    return `obs=${ob === undefined ? 'absent' : ob === null ? 'null' : 'bad'} enabled=absent logs=absent traces=absent logpush=${lp}`;
  return `obs=keys:${keysOf(ob)} enabled=${flag(ob, 'enabled')} logs=${part(ob['logs'])} traces=${part(ob['traces'])} logpush=${lp}`;
}

/** 开门块真账号核实 a:一批并发请求的结局(状态码、应答体、`cache-control`;传输失败记 `error`)。 */
export type RateHit =
  | { readonly status: number; readonly text: string; readonly cacheControl: string | undefined }
  | { readonly error: true };

/** 限速探测的累计计数与判定(纯函数;§20.24 第 10 条按探测开始以来的全部应答累计)。 */
export type RateRound = {
  readonly ok: number;
  /** 固定 429 应答(体 = 固定字节,带 `no-store`)。 */
  readonly limited: number;
  /** 其余一切(别的状态、429 而体或头不对、传输失败)= 下面三项之和。 */
  readonly other: number;
  /** `other` 的分类(只是计数,不含应答内容):传输失败、429 而体或头不对、别的状态码。 */
  readonly errors: number;
  readonly bad429: number;
  readonly otherStatus: number;
};

/**
 * 累计计数:200 记 `ok`;429 且应答体等于固定字节、`cache-control` 恰为 `no-store` 记 `limited`;其余记 `other`。
 * 成立条件(`rateSeen`):`limited > 0`、`ok > 0`、`other = 0`。`ok > 0` 防「阈值被改成 0 / 一律 429」也算成立。
 */
export function rateRound(hits: readonly RateHit[], fixedBody: string): RateRound {
  let ok = 0;
  let limited = 0;
  let errors = 0;
  let bad429 = 0;
  let otherStatus = 0;
  for (const h of hits) {
    if ('error' in h) errors++;
    else if (h.status === 200) ok++;
    // MUTATION-ANCHOR: M-OREAL-WK-RATE-FIXED
    else if (h.status === 429 && h.text === fixedBody && h.cacheControl === 'no-store') limited++;
    else if (h.status === 429) bad429++;
    else otherStatus++;
  }
  return { ok, limited, other: errors + bad429 + otherStatus, errors, bad429, otherStatus };
}

// MUTATION-ANCHOR: M-OREAL-WK-RATE-SEEN
export const rateSeen = (r: RateRound): boolean => r.limited > 0 && r.ok > 0 && r.other === 0;

/**
 * 限速核实的发送方式(§20.24 第 10 条;阈值不在这里,用生产的 `WORKER_RATE_LIMIT`):同一令牌每批 `batch` 个并发
 * `ping`,批与批顺序发(不睡眠)。见到固定 429 即停;否则至少发满 `minBatches` 批且持续 `minMs` 才判失败,至多
 * `maxBatches` 批。平台按机房近似计数、后台同步,突发会越过上限:分批顺序发并持续两个窗口,让同步有时间生效。
 */
export type RateProbe = {
  readonly batch: number;
  readonly minBatches: number;
  readonly maxBatches: number;
  readonly minMs: number;
};
export const RATE_PROBE: RateProbe = Object.freeze({
  batch: 20,
  minBatches: 15,
  maxBatches: 60,
  minMs: 20_000,
});

/**
 * 发送方式够不够判「必须出现 429」(纯函数;探测开头断言,常量被调小即红):每批少于 limit(逐批推进,不是一次
 * 突发);至少发 10 × limit 个;至少持续两个窗口;上限不小于下限。
 */
export function rateProbeSound(p: RateProbe, rate: { limit: number; period: number }): boolean {
  // MUTATION-ANCHOR: M-OREAL-WK-RATE-VOLUME
  return (
    p.batch > 0 &&
    p.batch < rate.limit &&
    p.batch * p.minBatches >= 10 * rate.limit &&
    p.minMs >= 2 * rate.period * 1000 &&
    p.maxBatches >= p.minBatches
  );
}

/** 一批发完之后:见到固定 429 -> `seen`;发够下限(批数与时长都够)或到上限仍没见到 -> `exhausted`;否则继续。 */
export function rateProbeNext(
  p: RateProbe,
  s: { batches: number; elapsedMs: number; seen: boolean },
): 'seen' | 'exhausted' | 'continue' {
  if (s.seen) return 'seen';
  // MUTATION-ANCHOR: M-OREAL-WK-RATE-STOP
  if (s.batches >= p.maxBatches || (s.batches >= p.minBatches && s.elapsedMs >= p.minMs))
    return 'exhausted';
  return 'continue';
}
