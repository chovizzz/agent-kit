/**
 * `kw setup cloudflare`(CONTRACT §20.11 / §20.6 / I9 / §20.15;KW6 6b3-4;第十三步随 6b3-5):十三步,步骤号与 `docs/SETUP-cloudflare.md`
 * 一一对应(M-SETUP-DOC-SYNC)。
 *
 *  - 只读 `kw.yaml`(不写);账号、管理凭证、查询令牌的值只从注入的环境与钥匙串取,不进 argv、输出、错误与文件。
 *  - 平台管理接口经 `setup/cf-api.ts` 的窄端口;两桶的记录经 `object/s3.ts` 的条件写原语(由管理凭证派生的 S3 凭证
 *    签名,`object/cf-credentials.ts`)。只碰配置的版本桶与 `<桶>-auth` 两个桶。
 *  - I9 固定次序:两桶 → 公开性 → 版本桶 `owner`(以「不存在」条件认领)→ 授权桶 `owner` → 分配记录 → `ready`;
 *    其后查询令牌与 Worker;核过请求日志关着之后才打开 Worker 的 workers.dev 路由。每步可在崩溃后续做;写后由框架重读判定(条件写结果不确定时以重读为准)。
 *  - 冲突(零写):同名资源属别的项目或类别、桶公开、命名空间已撤销(§20.13 第 8 条)、Worker 同名而属别的项目、
 *    平台请求日志被打开、令牌摘要已撤销或已过期。
 *  - 查询令牌的来源:配置里有 `serve.remote` 段就只用它指名的环境变量(须为 64 位小写十六进制);没有则用本机钥匙串里由本命令
 *    生成的 32 字节随机值。顺序固定:先存本机并读回 → 再以条件写登记读回值的摘要(M-SETUP-STORE-BEFORE-REGISTER)。
 *    `--rotate` 增发、`--revoke <token_id>` 撤销(不删记录);已撤销或已过期的摘要永不再登记(`setup/tokens.ts`)。
 *  - 真语料类别:登记与增发须有未过期的 `storage` 审批,`expires_at` 取 90 天与审批到期的较早者(§20.13 第 7 条);
 *    撤销不要求审批。
 */
import { parseStrictYaml } from '../config/yaml.js';
import type { Approval } from '../config/types.js';
import { validateApproval } from '../config/validate.js';
import { checkStorageApproval } from '../approval/check.js';
import { readSmallFile } from '../fs/util.js';
import { adminS3Pair, adminValueOf, r2AccountOf, r2OriginOf } from '../object/cf-credentials.js';
import type { S3Pair } from '../object/cf-credentials.js';
import type { AdminHttpSend } from '../object/https-send.js';
import { AUTH_KEYS, KEYS } from '../object/port.js';
import type { ObjectStore, ObjectValue } from '../object/port.js';
import { createS3ObjectStore } from '../object/s3.js';
import type { HttpSend } from '../object/s3.js';
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import { checkOwner } from '../remote/resolve.js';
import { ALLOC_INITIAL, READY_RECORD } from '../remote/server.js';
import { canonicalJson, sha256Hex, utf8 } from '../util/hash.js';
import { WORKER_BINDING_NAMES, WORKER_RATE_LIMIT } from '../util/worker-bindings.js';
import { BUCKET_NAME, WORKER_NAME, createCfAdminApi } from './cf-api.js';
import type { CfAdminApi, WorkerBinding, WorkerSettings } from './cf-api.js';
import { assertTrusted } from './gateway.js';
import { KEYCHAIN_VALUE, KeychainError } from './secret-store.js';
import type { Keychain, KeychainItem } from './secret-store.js';
import { StepError } from './steps.js';
import { WorkerBundleError } from './worker-bundle.js';
import type { WorkerBundle } from './worker-bundle.js';
import type { CheckResult, SetupStep } from './steps.js';
import {
  TOKEN_TTL_MS,
  TokensShapeError,
  MAX_TOKEN_RECORDS,
  parseTokenRows,
  planRegister,
  planRevoke,
  queryTokenDigest,
  standingOf,
  tokenRowsBytes,
} from './tokens.js';
import type { TokenRow, TokenScope } from './tokens.js';

export const CLOUDFLARE_STEP_IDS = [
  'cloudflare.config',
  'cloudflare.admin',
  'cloudflare.bucket',
  'cloudflare.auth_bucket',
  'cloudflare.public',
  'cloudflare.owner',
  'cloudflare.auth_owner',
  'cloudflare.alloc',
  'cloudflare.ready',
  'cloudflare.token',
  'cloudflare.worker',
  'cloudflare.worker_logs',
  'cloudflare.workers_dev',
] as const;

/** `--rotate` / `--revoke` 只跑这三步(其余资源不动)。 */
const NARROW_STEPS: ReadonlySet<string> = new Set([
  'cloudflare.config',
  'cloudflare.admin',
  'cloudflare.token',
]);

const MAX_CONFIG_BYTES = 1_048_576;
const DOC = 'docs/SETUP-cloudflare.md#';
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const PROJECT = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** 版本桶名的上限:加 `-auth` 后仍在 63 位内;版本桶名本身不得以 `-auth` 结尾。 */
const MAX_VERSION_BUCKET = 58;
const READ_ID = /^[0-9a-f]{32}$/;
const READ_VALUE = /^[0-9a-f]{64}$/;
/** 钥匙串里查询令牌那一项的服务名(账户名 = `<项目>:<版本桶>`)。 */
export const KEYCHAIN_SERVICE = 'kw-query-token';
const CAS_TRIES = 5;
/**
 * `--revoke` 可撤销的记录标识:本命令生成的是 `tk-` 加 20 位十六进制。这里只认 `tk-` 前缀的短标识,
 * 误贴的令牌值(64 位十六进制)不拿去读或比远端记录。
 */
const REVOKE_ID = /^tk-[a-z0-9]{1,20}$/;

/** Worker 的绑定名(§20.15 第 7 条)加本块的部署摘要;与 `worker/index.ts` 读的同一来源。 */
export const WORKER_BINDINGS = WORKER_BINDING_NAMES;

/**
 * 平台限速绑定的命名空间号(§20.24 第 7 条):sha256(`kw-rate-namespace:` 加 Worker 名)的前 4 字节按大端读成 u,
 * 取 `100000000 + (u mod 900000000)` 的十进制串。9 位、首位非 0,只由 Worker 名(账户内唯一)决定,重跑不变。
 */
export function rateNamespaceOf(worker: string): string {
  const h = sha256Hex(utf8(`kw-rate-namespace:${worker}`));
  // MUTATION-ANCHOR: M-SETUP-CF-RATE-NAMESPACE
  const u = Number.parseInt(h.slice(0, 8), 16);
  return String(100_000_000 + (u % 900_000_000));
}

/** 本命令上传的限速绑定(§20.24 第 5、7 条)。 */
function rateBinding(l: Loaded): Extract<WorkerBinding, { type: 'ratelimit' }> {
  return {
    type: 'ratelimit',
    name: WORKER_BINDINGS.rateLimit,
    namespace_id: rateNamespaceOf(l.worker),
    simple: { limit: WORKER_RATE_LIMIT.limit, period: WORKER_RATE_LIMIT.period },
  };
}

export type { WorkerBundle };

/** 组合根注入的端口(生产见 `cli/setup.ts`;测试注入假件)。 */
export type CloudflareSetupPorts = {
  readonly apiSend: AdminHttpSend;
  /** 对象记录的发送端(与 `CliHost` 上清除与状态查询用的那个测试缝不是同一个,故意不同名)。 */
  readonly storeSend: HttpSend;
  /** 本平台没有可用的钥匙串 -> null。 */
  readonly keychain: Keychain | null;
  /** 32 字节随机值(查询令牌)。 */
  readonly random32: () => Uint8Array;
  /**
   * Worker 的打包产物(6b3-5):生产从构建产物读(`setup/worker-bundle.ts`);未构建 -> null(`worker_bundle_missing`);
   * 产物不完整或不合 -> 抛 `WorkerBundleError`(`worker_bundle_invalid`)。一次运行至多读一次。
   */
  readonly workerBundle: () => Promise<WorkerBundle | null>;
};

export type CloudflareMode =
  | { readonly kind: 'setup' }
  | { readonly kind: 'rotate' }
  | { readonly kind: 'revoke'; readonly recordId: string };

export type CloudflareSetupDeps = {
  fs: FsPort;
  uid: number;
  configPath: string;
  env: Readonly<Record<string, string | undefined>>;
  now: () => Date;
  mode: CloudflareMode;
  /** Worker 两桶只读凭证所在的环境变量名(`--read-id-env` / `--read-secret-env`);只在部署 Worker 时读值。 */
  readPairEnv?: { readonly id: string; readonly value: string };
  /** 惰性:第一次远端操作才构造。 */
  ports: () => CloudflareSetupPorts;
};

type Loaded = {
  project: string;
  corpus: 'fixture' | 'real';
  bucket: string;
  authBucket: string;
  worker: string;
  account: string;
  adminValue: string;
  tokenEnv: string | null;
  /** 真语料:审批到期(毫秒)或 `refused`;合成语料:null(不要求审批)。 */
  approval: number | 'refused' | null;
};

const obj = (v: unknown): Record<string, unknown> => {
  if (typeof v !== 'object' || v === null || Array.isArray(v))
    throw new StepError('config_invalid');
  return v as Record<string, unknown>;
};
const envName = (v: unknown): string => {
  if (typeof v !== 'string' || !ENV_NAME.test(v)) throw new StepError('config_invalid');
  return v;
};

/** 真语料类别的 `storage` 审批(§20.13 第 7 条、§20.9 的匹配规则)。 */
function approvalOf(
  top: Record<string, unknown>,
  approvalId: string,
  dest: { endpoint: string; account: string },
  now: Date,
): number | 'refused' {
  if (top['egress'] === undefined) return 'refused';
  const eg = obj(top['egress']);
  const cats = eg['allow_categories'];
  if (!Array.isArray(cats) || cats.length === 0 || !cats.every((c) => typeof c === 'string'))
    return 'refused';
  let approvals: Approval[];
  try {
    approvals =
      eg['approvals'] === undefined
        ? []
        : (Array.isArray(eg['approvals']) ? (eg['approvals'] as unknown[]) : [null]).map((a, i) =>
            validateApproval(a, i, now),
          );
  } catch {
    throw new StepError('config_invalid');
  }
  const r = checkStorageApproval(
    approvals,
    approvalId,
    { adapter: 'cloudflare', ...dest },
    cats as string[],
    now,
  );
  // MUTATION-ANCHOR: M-SETUP-CF-TOKEN-APPR
  if (!r.ok) return 'refused';
  return Date.parse((approvals.find((a) => a.id === approvalId) as Approval).expires_at);
}

/** 读配置里本命令需要的字段(只读);任何问题以 `StepError` 结束,不带配置内容与环境变量的值。 */
async function load(d: CloudflareSetupDeps): Promise<Loaded> {
  // MUTATION-ANCHOR: M-SETUP-CF-CONFIG-TRUSTED
  await assertTrusted(d);
  const bytes = await readSmallFile(d.fs, d.configPath, MAX_CONFIG_BYTES).catch(() => {
    throw new StepError('config_unreadable');
  });
  if (bytes === null) throw new StepError('config_not_found');
  let top: Record<string, unknown>;
  try {
    top = parseStrictYaml(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new StepError('config_invalid');
  }
  const project = obj(top['project']);
  const name = project['name'];
  if (typeof name !== 'string' || !PROJECT.test(name)) throw new StepError('config_invalid');
  const corpus = project['corpus'] === undefined ? 'real' : project['corpus'];
  if (corpus !== 'real' && corpus !== 'fixture') throw new StepError('config_invalid');
  const storage = obj(top['storage']);
  if (storage['backend'] !== 'cloudflare') throw new StepError('backend_not_cloudflare');
  const cf = obj(storage['cloudflare']);
  const allowed = new Set([
    'account_id_env',
    'bucket',
    'worker_name',
    'token_env',
    'approval_id',
    'publish_id_env',
    'publish_secret_env',
  ]);
  if (Object.keys(cf).some((k) => !allowed.has(k))) throw new StepError('config_invalid');
  const te = envName(cf['token_env']);
  const view = { account_id_env: envName(cf['account_id_env']), token_env: te };
  const bucket = cf['bucket'];
  // MUTATION-ANCHOR: M-SETUP-CF-BUCKET-NAME
  if (
    typeof bucket !== 'string' ||
    !BUCKET_NAME.test(bucket) ||
    bucket.length > MAX_VERSION_BUCKET ||
    bucket.endsWith('-auth')
  )
    throw new StepError('bucket_name');
  const worker = cf['worker_name'];
  if (typeof worker !== 'string' || !WORKER_NAME.test(worker)) throw new StepError('worker_name');
  const approvalId = cf['approval_id'];
  if (typeof approvalId !== 'string' || approvalId === '') throw new StepError('config_invalid');
  let tokenEnv: string | null = null;
  if (top['serve'] !== undefined) {
    const serve = obj(top['serve']);
    if (serve['remote'] !== undefined) {
      const remote = obj(serve['remote']);
      tokenEnv = envName(remote['token_env']);
      // §20.6:`project_scope` 须等于 `project.name`
      if (remote['project_scope'] !== name) throw new StepError('project_scope');
    }
  }
  let account: string;
  let adminValue: string;
  try {
    account = r2AccountOf(view, d.env);
  } catch (e) {
    throw new StepError(
      e instanceof KwError && e.code === 'E_CONFIG_HALF' ? 'account_missing' : 'account_shape',
    );
  }
  try {
    adminValue = adminValueOf(view, d.env);
  } catch {
    throw new StepError('admin_missing');
  }
  const approval =
    corpus === 'real'
      ? approvalOf(
          top,
          approvalId,
          { endpoint: `${r2OriginOf(account)}/${bucket}`, account },
          d.now(),
        )
      : null;
  return {
    project: name,
    corpus,
    bucket,
    authBucket: `${bucket}-auth`,
    worker,
    account,
    adminValue,
    tokenEnv,
    approval,
  };
}

const manual = (lines: readonly string[]) => (): readonly string[] => lines;

const IO_REASONS: ReadonlySet<string> = new Set([
  'auth',
  'throttled',
  'timeout',
  'network',
  'http',
  'api_shape',
  'verify_shape',
  'no_etag',
  'list_shape',
  'write_unconfirmed',
]);

/** 底层错误 -> 固定 reason(不回显外部输出)。 */
function stepReason(e: unknown): StepError {
  if (e instanceof StepError) return e;
  if (e instanceof KeychainError) return new StepError(e.reason);
  if (e instanceof TokensShapeError) return new StepError('tokens_shape');
  // MUTATION-ANCHOR: M-SETUP-CF-BUNDLE-INVALID
  if (e instanceof WorkerBundleError) return new StepError('worker_bundle_invalid');
  if (e instanceof KwError) {
    if (e.code === 'E_BACKEND_IO') {
      const r = e.detail['reason'];
      return new StepError(typeof r === 'string' && IO_REASONS.has(r) ? `io_${r}` : 'io_failed');
    }
    if (e.code === 'E_BACKEND_CREDENTIAL') return new StepError('admin_missing');
    return new StepError('remote_failed');
  }
  return new StepError('setup_failed');
}

/** cloudflare 形状的 `owner` 记录(I9;两桶同一份字节)。 */
export function cloudflareOwnerRecord(
  project: string,
  corpusClass: 'fixture' | 'real',
  bucket: string,
): Uint8Array {
  return utf8(
    canonicalJson({
      v: 1,
      project,
      proto: 1,
      corpus_class: corpusClass,
      bucket,
      auth_bucket: `${bucket}-auth`,
    }),
  );
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/** 已有 `owner` 与本项目应有的字节比:相同 -> done;否则按公共 `checkOwner` 给冲突原因。 */
function ownerVerdict(have: Uint8Array, l: Loaded): CheckResult {
  const want = cloudflareOwnerRecord(l.project, l.corpus, l.bucket);
  if (sameBytes(have, want)) return { state: 'done' };
  try {
    checkOwner(have, true, {
      project: l.project,
      corpusClass: l.corpus,
      backend: 'cloudflare',
      buckets: { bucket: l.bucket, authBucket: l.authBucket },
    });
  } catch (e) {
    if (e instanceof KwError && e.code === 'E_BACKEND_UNAVAILABLE')
      return { state: 'conflict', reason: 'corpus_class' };
    if (e instanceof KwError && e.detail['reason'] === 'not_owned')
      return { state: 'conflict', reason: 'not_owned' };
  }
  // 语义相符而字节不同(非规范写法):Worker 要求两桶字节相同,不改写既有记录
  return { state: 'conflict', reason: 'owner_shape' };
}

const hex = (b: Uint8Array): string =>
  Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/** 部署摘要:打包产物与非机密绑定(机密绑定的值平台不回读,只核其存在)。 */
function deployDigest(l: Loaded, b: WorkerBundle): string {
  return sha256Hex(
    utf8(
      canonicalJson({
        main: b.main,
        compatibility_date: b.compatibilityDate,
        compatibility_flags: [...b.compatibilityFlags],
        modules: b.modules.map((m) => ({ name: m.name, sha256: sha256Hex(m.bytes) })),
        plain: plainBindings(l),
      }),
    ),
  );
}

function plainBindings(l: Loaded): Record<string, string> {
  return {
    [WORKER_BINDINGS.project]: l.project,
    [WORKER_BINDINGS.corpusClass]: l.corpus,
    [WORKER_BINDINGS.endpoint]: r2OriginOf(l.account),
    [WORKER_BINDINGS.bucket]: l.bucket,
  };
}

export type CloudflareSteps = {
  steps: SetupStep[];
  /** 运行后可报的非密字段(查询令牌的记录标识)。 */
  summary(): Record<string, string>;
};

export function cloudflareSteps(d: CloudflareSetupDeps): CloudflareSteps {
  let loaded: Loaded | null = null;
  let ports: CloudflareSetupPorts | null = null;
  let derive: (() => Promise<S3Pair>) | null = null;
  let api: CfAdminApi | null = null;
  let stores: { versions: ObjectStore; auth: ObjectStore } | null = null;
  /** `--rotate` 已在本次运行里做过:之后的重读按普通判定。 */
  let rotated = false;
  let rid: string | null = null;

  const cfg = async (): Promise<Loaded> => (loaded ??= await load(d));
  const portsOf = (): CloudflareSetupPorts => (ports ??= d.ports());
  let bundleRead: Promise<WorkerBundle | null> | null = null;
  /** 打包产物:一次运行只读一次(检查与上传用同一份字节,部署摘要因此一致)。 */
  const bundleOf = (): Promise<WorkerBundle | null> => (bundleRead ??= portsOf().workerBundle());
  const pair = async (): Promise<S3Pair> => {
    const l = await cfg();
    derive ??= adminS3Pair({
      adminValue: l.adminValue,
      account: l.account,
      send: portsOf().apiSend,
    });
    return derive();
  };
  const adminApi = async (): Promise<CfAdminApi> => {
    const l = await cfg();
    return (api ??= createCfAdminApi({
      account: l.account,
      adminValue: l.adminValue,
      send: portsOf().apiSend,
    }));
  };
  const s3 = async (): Promise<{ versions: ObjectStore; auth: ObjectStore }> => {
    if (stores !== null) return stores;
    const l = await cfg();
    const p = await pair();
    const origin = r2OriginOf(l.account);
    const deps = { send: portsOf().storeSend, clock: { now: d.now } };
    // 只为配置的两个桶建客户端:本命令碰不到别的桶
    // MUTATION-ANCHOR: M-SETUP-CF-TWO-BUCKETS
    stores = {
      versions: createS3ObjectStore({ origin, bucket: l.bucket, region: 'auto', ...p }, deps),
      auth: createS3ObjectStore({ origin, bucket: l.authBucket, region: 'auto', ...p }, deps),
    };
    return stores;
  };

  /** 读一个键;桶不存在 -> 'no_bucket'。 */
  const read = async (
    store: ObjectStore,
    key: string,
  ): Promise<ObjectValue | null | 'no_bucket'> => {
    try {
      return await store.get(key);
    } catch (e) {
      if (e instanceof KwError && e.code === 'E_BACKEND_IO' && e.detail['reason'] === 'no_bucket')
        return 'no_bucket';
      throw e;
    }
  };

  const guarded = async (f: () => Promise<CheckResult>): Promise<CheckResult> => {
    try {
      return await f();
    } catch (e) {
      throw stepReason(e);
    }
  };
  const apply = (f: () => Promise<void>) => async (): Promise<void> => {
    try {
      await f();
    } catch (e) {
      throw stepReason(e);
    }
  };

  /** 写记录之前:版本桶 `owner` 须已是本项目的,且命名空间未撤销(I9 次序与 §20.13 第 8 条)。 */
  const requireOwned = async (): Promise<void> => {
    const l = await cfg();
    const { versions } = await s3();
    const o = await read(versions, KEYS.owner);
    // MUTATION-ANCHOR: M-SETUP-CF-OWNER-FIRST
    if (
      o === null ||
      o === 'no_bucket' ||
      !sameBytes(o.bytes, cloudflareOwnerRecord(l.project, l.corpus, l.bucket))
    )
      throw new StepError('owner_first');
    if ((await read(versions, KEYS.revoked)) !== null) throw new StepError('revoked');
  };

  const bucketStep = (id: string, anchor: string, which: (l: Loaded) => string): SetupStep => ({
    id,
    anchor: `${DOC}${anchor}`,
    manual: manual([
      'the management token needs Workers R2 Storage: Edit on this account',
      'create the bucket in the dashboard (R2 > Create bucket) with the exact name, then rerun',
    ]),
    check: () =>
      guarded(async () =>
        (await (await adminApi()).bucketExists(which(await cfg())))
          ? { state: 'done' }
          : { state: 'missing' },
      ),
    apply: apply(async () => (await adminApi()).createBucket(which(await cfg()))),
  });

  // ---- 查询令牌 ----

  const scopeOf = (l: Loaded): TokenScope => ({ project: l.project, corpusClass: l.corpus });
  const itemOf = (l: Loaded): KeychainItem => ({
    service: KEYCHAIN_SERVICE,
    account: `${l.project}:${l.bucket}`,
  });

  /** 本机的令牌值:环境变量来源(配了 `serve.remote.token_env`)或钥匙串来源(没有 -> null)。 */
  const localValue = async (
    l: Loaded,
  ): Promise<{ kind: 'env' | 'keychain'; value: string | null }> => {
    if (l.tokenEnv !== null) {
      const v = d.env[l.tokenEnv] ?? '';
      if (v === '') throw new StepError('token_env_unset');
      // 不修剪:空白、换行即拒
      if (!KEYCHAIN_VALUE.test(v)) throw new StepError('token_env_shape');
      return { kind: 'env', value: v };
    }
    const kc = portsOf().keychain;
    if (kc === null) throw new StepError('keychain_unavailable');
    return { kind: 'keychain', value: await kc.read(itemOf(l)) };
  };

  /** 授权桶的令牌记录与命名空间状态;owner 尚未就绪 -> 'pending';owner 在而不是本项目的 -> `foreign`。 */
  const tokenState = async (): Promise<
    | 'pending'
    | { foreign: string }
    | { rows: readonly TokenRow[]; cur: ObjectValue | null; revoked: boolean }
  > => {
    const l = await cfg();
    const { versions, auth } = await s3();
    const want = cloudflareOwnerRecord(l.project, l.corpus, l.bucket);
    const vo = await read(versions, KEYS.owner);
    const ao = await read(auth, AUTH_KEYS.owner);
    // 归属冲突先于「尚未就绪」:不把别人的桶报成没做完
    for (const o of [vo, ao]) {
      // MUTATION-ANCHOR: M-SETUP-CF-TOKEN-FOREIGN
      if (o !== null && o !== 'no_bucket' && !sameBytes(o.bytes, want))
        return { foreign: ownerVerdict(o.bytes, l).reason ?? 'not_owned' };
    }
    if (vo === null || vo === 'no_bucket' || ao === null || ao === 'no_bucket') return 'pending';
    const revoked = (await read(versions, KEYS.revoked)) !== null;
    const cur = await read(auth, AUTH_KEYS.tokens);
    if (cur === 'no_bucket') return 'pending';
    return { rows: cur === null ? [] : parseTokenRows(cur.bytes), cur, revoked };
  };

  const expiresAt = (l: Loaded, nowMs: number): number => {
    if (l.approval === 'refused') throw new StepError('token_approval');
    const ttl = nowMs + TOKEN_TTL_MS;
    // MUTATION-ANCHOR: M-SETUP-CF-TOKEN-TTL
    return l.approval === null ? ttl : Math.min(ttl, l.approval);
  };

  /** 以条件写把摘要登记进 `tokens`(只追加;重读至多 5 次)。 */
  const register = async (value: string): Promise<void> => {
    const l = await cfg();
    const { auth } = await s3();
    const digest = queryTokenDigest(value);
    for (let i = 0; i < CAS_TRIES; i++) {
      const cur = await read(auth, AUTH_KEYS.tokens);
      if (cur === 'no_bucket') throw new StepError('not_set_up');
      const rows = cur === null ? [] : parseTokenRows(cur.bytes);
      const nowMs = d.now().getTime();
      const plan = planRegister(rows, digest, scopeOf(l), nowMs, expiresAt(l, nowMs));
      if (plan.kind === 'already') {
        rid = plan.recordId;
        return;
      }
      if (plan.kind === 'refuse') throw new StepError(plan.reason);
      const bytes = tokenRowsBytes(plan.rows);
      // MUTATION-ANCHOR: M-SETUP-CF-TOKENS-COND
      const w =
        cur === null
          ? await auth.createIfAbsent(AUTH_KEYS.tokens, bytes)
          : await auth.replaceIfMatch(AUTH_KEYS.tokens, cur.etag, bytes);
      if (w.fact === 'applied') {
        rid = plan.recordId;
        return;
      }
      // 前置条件失败或不确定:重读再判(不确定而已生效时,重读得 already)
    }
    throw new StepError('tokens_cas');
  };

  const revoke = async (id: string): Promise<void> => {
    const { auth } = await s3();
    for (let i = 0; i < CAS_TRIES; i++) {
      const cur = await read(auth, AUTH_KEYS.tokens);
      if (cur === 'no_bucket') throw new StepError('not_set_up');
      if (cur === null) throw new StepError('token_unknown');
      const plan = planRevoke(parseTokenRows(cur.bytes), id, d.now().getTime());
      if (plan.kind === 'already') return;
      if (plan.kind === 'refuse') throw new StepError(plan.reason);
      const w = await auth.replaceIfMatch(AUTH_KEYS.tokens, cur.etag, tokenRowsBytes(plan.rows));
      if (w.fact === 'applied') return;
    }
    throw new StepError('tokens_cas');
  };

  const tokenCheck = (): Promise<CheckResult> =>
    guarded(async () => {
      const l = await cfg();
      const mode = d.mode;
      if (mode.kind === 'revoke') {
        // MUTATION-ANCHOR: M-SETUP-CF-REVOKE-ID
        if (!REVOKE_ID.test(mode.recordId)) return { state: 'conflict', reason: 'token_unknown' };
        const st = await tokenState();
        if (st === 'pending') return { state: 'conflict', reason: 'not_set_up' };
        if ('foreign' in st) return { state: 'conflict', reason: st.foreign };
        const plan = planRevoke(st.rows, mode.recordId, d.now().getTime());
        // 只有记录里确有的标识才进输出:没找到的那个是使用者的原样输入(可能误贴了令牌值)
        // MUTATION-ANCHOR: M-SETUP-CF-REVOKE-NOECHO
        if (plan.kind === 'refuse') return { state: 'conflict', reason: plan.reason };
        rid = mode.recordId;
        return plan.kind === 'already' ? { state: 'done' } : { state: 'missing' };
      }
      // 本机来源先核(缺工具、未设环境变量在任何写之前就报)
      const local = await localValue(l);
      const st = await tokenState();
      if (st === 'pending') {
        if (mode.kind !== 'setup') return { state: 'conflict', reason: 'not_set_up' };
        // 全新环境也在首轮检查就拒:框架见到冲突即零 apply,不会先建桶、写记录再在登记时失败
        // MUTATION-ANCHOR: M-SETUP-CF-TOKEN-APPR-FIRST
        return l.approval === 'refused'
          ? { state: 'conflict', reason: 'token_approval' }
          : { state: 'missing' };
      }
      if ('foreign' in st) return { state: 'conflict', reason: st.foreign };
      // §20.13 第 8 条:已撤销的命名空间不复用、不续做
      if (st.revoked) return { state: 'conflict', reason: 'revoked' };
      if (l.approval === 'refused') return { state: 'conflict', reason: 'token_approval' };
      const nowMs = d.now().getTime();
      if (mode.kind === 'rotate' && !rotated) {
        if (local.kind === 'env') {
          // 环境变量来源:使用者须先换值;与任一已有记录相同即拒
          // MUTATION-ANCHOR: M-SETUP-NO-ROTATE
          if (st.rows.some((r) => r.sha256 === queryTokenDigest(local.value as string)))
            return { state: 'conflict', reason: 'token_not_changed' };
        }
        if (st.rows.length >= MAX_TOKEN_RECORDS)
          return { state: 'conflict', reason: 'tokens_full' };
        return { state: 'missing' };
      }
      if (local.value === null) return { state: 'missing' };
      const digest = queryTokenDigest(local.value);
      const standing = standingOf(st.rows, digest, scopeOf(l), nowMs);
      if (standing === 'live') {
        rid = (st.rows.find((r) => r.sha256 === digest) as TokenRow).token_id;
        return { state: 'done' };
      }
      // 已撤销 / 已过期 / 不属本项目:永不再登记,须 --rotate
      if (standing !== 'unregistered') return { state: 'conflict', reason: `token_${standing}` };
      if (st.rows.length >= MAX_TOKEN_RECORDS) return { state: 'conflict', reason: 'tokens_full' };
      return { state: 'missing' };
    });

  const tokenApply = apply(async () => {
    const l = await cfg();
    const mode = d.mode;
    if (mode.kind === 'revoke') {
      await revoke(mode.recordId);
      return;
    }
    await requireOwned();
    const local = await localValue(l);
    // check 到 apply 之间授权桶可能改属或记录被写满:动钥匙串与记录之前复核
    const st = await tokenState();
    // MUTATION-ANCHOR: M-SETUP-CF-TOKEN-AUTH-OWNER
    if (st === 'pending' || 'foreign' in st) throw new StepError('owner_first');
    // MUTATION-ANCHOR: M-SETUP-CF-TOKEN-REVOKED-APPLY
    if (st.revoked) throw new StepError('revoked');
    if (local.kind === 'env') {
      await register(local.value as string);
      rotated = true;
      return;
    }
    const kc = portsOf().keychain as Keychain;
    let fresh: string | null = null;
    if (local.value === null || (mode.kind === 'rotate' && !rotated)) {
      // 记录已满时先拒:否则钥匙串里的有效值会被一个登记不上的新值覆盖
      // MUTATION-ANCHOR: M-SETUP-CF-TOKEN-FULL-FIRST
      if (st.rows.length >= MAX_TOKEN_RECORDS) throw new StepError('tokens_full');
      const bytes = portsOf().random32();
      if (bytes.length !== 32) throw new StepError('random_failed');
      fresh = hex(bytes);
      await kc.write(itemOf(l), fresh, local.value === null ? 'create' : 'replace');
    }
    // 先存后登记:只登记从钥匙串读回的值;刚生成的值未读回一致就不登记
    // MUTATION-ANCHOR: M-SETUP-STORE-BEFORE-REGISTER
    const back = await kc.read(itemOf(l));
    if (back === null || (fresh !== null && back !== fresh))
      throw new StepError('keychain_write_unconfirmed');
    await register(back);
    rotated = true;
  });

  // ---- Worker ----

  const workerCheck = (): Promise<CheckResult> =>
    guarded(async () => {
      const l = await cfg();
      const s = await (await adminApi()).workerSettings(l.worker);
      // 同名 Worker 属别的项目、别的桶或别的类别:不覆盖
      // MUTATION-ANCHOR: M-SETUP-CF-WORKER-FOREIGN
      if (s !== null && !ownWorker(s, l)) return { state: 'conflict', reason: 'worker_foreign' };
      if (s === null) return { state: 'missing' };
      const b = await bundleOf();
      if (b === null) return { state: 'missing' };
      const secretNames = [WORKER_BINDINGS.readId, WORKER_BINDINGS.readValue];
      // 绑定集合须恰好是本命令上传的那一组:带外追加的绑定(写权限、别的桶)靠重新部署收回
      // MUTATION-ANCHOR: M-SETUP-CF-WORKER-EXACT-BINDINGS
      const exact =
        s.plain.size === Object.keys(plainBindings(l)).length + 1 &&
        s.others.size === secretNames.length + 1;
      const fresh =
        exact &&
        s.plain.get(WORKER_BINDINGS.deploy) === deployDigest(l, b) &&
        secretNames.every((n) => s.others.get(n) === 'secret_text') &&
        rateFresh(s, l);
      return fresh ? { state: 'done' } : { state: 'missing' };
    });

  /** 限速绑定的类型与三项取值都与本命令要上传的那一条相同(§20.24 第 7 条);任一项不同 -> 重新上传。 */
  const rateFresh = (s: WorkerSettings, l: Loaded): boolean => {
    const want = rateBinding(l);
    const got = s.rates.get(WORKER_BINDINGS.rateLimit);
    // MUTATION-ANCHOR: M-SETUP-CF-RATE-FRESH
    return (
      s.others.get(WORKER_BINDINGS.rateLimit) === 'ratelimit' &&
      got !== undefined &&
      got.namespaceId === want.namespace_id &&
      got.limit === want.simple.limit &&
      got.period === want.simple.period
    );
  };

  const ownWorker = (s: WorkerSettings, l: Loaded): boolean => {
    const want = plainBindings(l);
    return Object.entries(want).every(([k, v]) => s.plain.get(k) === v);
  };

  const workerApply = apply(async () => {
    const l = await cfg();
    const b = await bundleOf();
    if (b === null) throw new StepError('worker_bundle_missing');
    const names = d.readPairEnv;
    if (names === undefined) throw new StepError('read_credential_missing');
    const id = d.env[names.id] ?? '';
    const value = d.env[names.value] ?? '';
    if (id === '' || value === '') throw new StepError('read_credential_missing');
    if (!READ_ID.test(id) || !READ_VALUE.test(value)) throw new StepError('read_credential_shape');
    const bindings: WorkerBinding[] = [
      ...Object.entries(plainBindings(l)).map(([name, text]): WorkerBinding => ({
        type: 'plain_text',
        name,
        text,
      })),
      { type: 'plain_text', name: WORKER_BINDINGS.deploy, text: deployDigest(l, b) },
      { type: 'secret_text', name: WORKER_BINDINGS.readId, text: id },
      { type: 'secret_text', name: WORKER_BINDINGS.readValue, text: value },
      // MUTATION-ANCHOR: M-SETUP-CF-RATE-BINDING
      rateBinding(l),
    ];
    // check 到 apply 之间命名空间可能被撤销或改属:上传前与写记录的各步一样复核
    // MUTATION-ANCHOR: M-SETUP-CF-WORKER-OWNER-FIRST
    await requireOwned();
    await (await adminApi()).uploadWorker(l.worker, { ...b, bindings });
  });

  const steps: SetupStep[] = [
    {
      id: 'cloudflare.config',
      anchor: `${DOC}cloudflare-config`,
      manual: manual([
        'set storage.backend: cloudflare and storage.cloudflare.{account_id_env, bucket, worker_name, token_env, approval_id} in kw.yaml',
        'export the account id and the management token in the variables named there',
      ]),
      check: () =>
        guarded(async () => {
          await cfg();
          return { state: 'done' };
        }),
      apply: async () => undefined,
    },
    {
      id: 'cloudflare.admin',
      anchor: `${DOC}cloudflare-admin`,
      manual: manual([
        'the management token must be active and allowed on this account',
        'create a new API token with the permissions listed in the guide and export it again',
      ]),
      check: () =>
        guarded(async () => {
          await pair();
          return { state: 'done' };
        }),
      apply: async () => undefined,
    },
    bucketStep('cloudflare.bucket', 'cloudflare-bucket', (l) => l.bucket),
    bucketStep('cloudflare.auth_bucket', 'cloudflare-auth-bucket', (l) => l.authBucket),
    {
      id: 'cloudflare.public',
      anchor: `${DOC}cloudflare-public`,
      manual: manual([
        'disable the r2.dev public URL and remove every custom domain on both buckets',
        'then rerun kw setup cloudflare',
      ]),
      check: () =>
        guarded(async () => {
          const l = await cfg();
          const a = await adminApi();
          // 两桶都查完再下结论:缺一个桶不得盖过另一个桶的公开冲突(否则会先建桶再发现)
          let missing = false;
          for (const b of [l.bucket, l.authBucket]) {
            if (!(await a.bucketExists(b))) {
              // MUTATION-ANCHOR: M-SETUP-CF-PUBLIC-BOTH
              missing = true;
              continue;
            }
            // MUTATION-ANCHOR: M-SETUP-CF-PUBLIC-CONFLICT
            if (await a.bucketPublic(b)) return { state: 'conflict', reason: 'bucket_public' };
          }
          return missing ? { state: 'missing' } : { state: 'done' };
        }),
      apply: async () => {
        throw new StepError('bucket_missing');
      },
    },
    {
      id: 'cloudflare.owner',
      anchor: `${DOC}cloudflare-owner`,
      manual: manual([
        'the version bucket belongs to another project or corpus class, is not empty, or was revoked',
        'use a new bucket name for this project and corpus class',
      ]),
      check: () =>
        guarded(async () => {
          const l = await cfg();
          const { versions } = await s3();
          const o = await read(versions, KEYS.owner);
          if (o === 'no_bucket') return { state: 'missing' };
          if (o === null)
            return (await versions.list('')).length > 0
              ? { state: 'conflict', reason: 'not_owned' }
              : { state: 'missing' };
          const verdict = ownerVerdict(o.bytes, l);
          // 次序与 checkInit 相同(§20.17 第 3 条):归属先于撤销记录
          // MUTATION-ANCHOR: M-SETUP-CF-REVOKED
          if (verdict.state === 'done' && (await read(versions, KEYS.revoked)) !== null)
            return { state: 'conflict', reason: 'revoked' };
          return verdict;
        }),
      apply: apply(async () => {
        const l = await cfg();
        const { versions } = await s3();
        await versions.createIfAbsent(
          KEYS.owner,
          cloudflareOwnerRecord(l.project, l.corpus, l.bucket),
        );
      }),
    },
    {
      id: 'cloudflare.auth_owner',
      anchor: `${DOC}cloudflare-auth-owner`,
      manual: manual([
        'the auth bucket belongs to another project or corpus class, or holds records without an owner',
        'use a new bucket name (the auth bucket is always <bucket>-auth)',
      ]),
      check: () =>
        guarded(async () => {
          const l = await cfg();
          const { auth } = await s3();
          const o = await read(auth, AUTH_KEYS.owner);
          if (o === 'no_bucket') return { state: 'missing' };
          if (o === null)
            return (await auth.list('')).length > 0
              ? { state: 'conflict', reason: 'not_owned' }
              : { state: 'missing' };
          return ownerVerdict(o.bytes, l);
        }),
      apply: apply(async () => {
        const l = await cfg();
        await requireOwned();
        const { auth } = await s3();
        await auth.createIfAbsent(
          AUTH_KEYS.owner,
          cloudflareOwnerRecord(l.project, l.corpus, l.bucket),
        );
      }),
    },
    {
      id: 'cloudflare.alloc',
      anchor: `${DOC}cloudflare-alloc`,
      manual: manual([
        'the version bucket has `ready` but no allocation record; it will not be recreated',
        'restore the allocation record from backup or start over with a new bucket',
      ]),
      check: () =>
        guarded(async () => {
          const { versions } = await s3();
          const a = await read(versions, KEYS.alloc);
          if (a === 'no_bucket') return { state: 'missing' };
          if (a !== null) return { state: 'done' };
          // I9:ready 在而分配记录缺失 -> 不补建
          // MUTATION-ANCHOR: M-SETUP-CF-ALLOC-NORESET
          if ((await read(versions, KEYS.ready)) !== null)
            return { state: 'conflict', reason: 'alloc_missing' };
          return { state: 'missing' };
        }),
      apply: apply(async () => {
        await requireOwned();
        const { versions } = await s3();
        // check 到 apply 之间别人可能已写了 ready:次序为先读 ready 再读分配记录
        const ready = await read(versions, KEYS.ready);
        if (ready !== null && ready !== 'no_bucket') {
          const have = await read(versions, KEYS.alloc);
          // 桶在两次读之间没了也不算做完
          // MUTATION-ANCHOR: M-SETUP-CF-ALLOC-APPLY-RECHECK
          if (have === null || have === 'no_bucket') throw new StepError('alloc_missing');
          return;
        }
        await versions.createIfAbsent(KEYS.alloc, utf8(ALLOC_INITIAL));
      }),
    },
    {
      id: 'cloudflare.ready',
      anchor: `${DOC}cloudflare-ready`,
      manual: manual(['rerun kw setup cloudflare; every step resumes where it stopped']),
      check: () =>
        guarded(async () => {
          const { versions } = await s3();
          const r = await read(versions, KEYS.ready);
          return r === null || r === 'no_bucket' ? { state: 'missing' } : { state: 'done' };
        }),
      apply: apply(async () => {
        await requireOwned();
        const { versions } = await s3();
        if ((await read(versions, KEYS.alloc)) === null) throw new StepError('alloc_missing');
        await versions.createIfAbsent(KEYS.ready, utf8(READY_RECORD));
      }),
    },
    {
      id: 'cloudflare.token',
      anchor: `${DOC}cloudflare-token`,
      manual: manual([
        'revoked or expired query tokens are never registered again: run kw setup cloudflare --rotate',
        'without a usable keychain, set serve.remote.token_env and export a 64-character lowercase hex value',
      ]),
      check: tokenCheck,
      apply: tokenApply,
    },
    {
      id: 'cloudflare.worker',
      anchor: `${DOC}cloudflare-worker`,
      manual: manual([
        'a Worker with this name belongs to another project, or the read-only bucket credential is missing',
        'pass --read-id-env and --read-secret-env naming the variables that hold the read-only credential',
      ]),
      check: workerCheck,
      apply: workerApply,
    },
    {
      id: 'cloudflare.worker_logs',
      anchor: `${DOC}cloudflare-worker-logs`,
      manual: manual([
        'turn off Logpush and Workers Logs for this Worker in the dashboard, then rerun',
      ]),
      check: () =>
        guarded(async () => {
          const l = await cfg();
          const s = await (await adminApi()).workerSettings(l.worker);
          if (s === null) return { state: 'missing' };
          // MUTATION-ANCHOR: M-SETUP-CF-LOGS-OFF
          if (s.logpush === true || s.observability === true)
            return { state: 'conflict', reason: 'worker_logs_on' };
          return { state: 'done' };
        }),
      apply: async () => {
        throw new StepError('worker_missing');
      },
    },
    {
      // 排在请求日志核对之后:日志开着是首轮冲突,路由不会被打开
      id: 'cloudflare.workers_dev',
      anchor: `${DOC}cloudflare-workers-dev`,
      manual: manual([
        'the account needs a workers.dev subdomain, and the management token needs Workers Scripts: Edit',
        'turn on the workers.dev route for this Worker in the dashboard, then rerun',
      ]),
      // MUTATION-ANCHOR: M-SETUP-CF-WORKERS-DEV
      check: () =>
        guarded(async () => {
          const l = await cfg();
          const a = await adminApi();
          if ((await a.workerSettings(l.worker)) === null) return { state: 'missing' };
          return (await a.workerRoute(l.worker)) ? { state: 'done' } : { state: 'missing' };
        }),
      apply: apply(async () => (await adminApi()).enableWorkerRoute((await cfg()).worker)),
    },
  ];

  return {
    steps: d.mode.kind === 'setup' ? steps : steps.filter((s) => NARROW_STEPS.has(s.id)),
    summary: () => {
      const fields: Record<string, string> = {};
      if (rid !== null) fields['token_id'] = rid;
      return fields;
    },
  };
}
