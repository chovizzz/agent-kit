/**
 * `kw remote-purge --confirm <项目名> [--writers-stopped]`(CONTRACT §20.13 第 8 条)的命令入口。
 * 删除端口(`remote/purge.ts`、`remote/ssh-purge.ts`、`object/purge.ts`)只许本文件导入(依赖闸)。
 * `kw status --remote`(§20.18)的命令入口也在本文件:它只现列举,生产装配只交出删除端口的两个读方法。
 *
 * 次序:旗标(`--confirm` 缺失 -> `E_CONFIG{purge_usage}`,零读写)→ 配置(调用方读;不拒真语料配置,清除不读语料)
 * → `--confirm` 须等于 `project.name`(`E_CONFIG{purge_confirm}`)→ `local` 没有远端(`E_REFUSED`)→ 开门表
 * → 装配清除端口 → `runPurge`。不要求 `storage` 审批,不读审批记录。
 * 生产装配(§20.19,取代 §20.17 第 8 条里 ssh 的 `not_wired`):命令入口(`main.ts`)注入 `purgeAssemblyOf(host)`,
 * ssh 经帧协议的 4 个 `purge_*` 操作清除;cloudflare(6b3-3)由管理凭证派生 S3 凭证,经 `object/s3-purge.ts` 与
 * `object/purge.ts` 清除(6b3 开门起生产开门表含 cloudflare;表外后端在开门表处拒、装配不被调用)。库函数未注入装配时仍报
 * `E_BACKEND_UNAVAILABLE{not_wired}`(fail-closed,不会退回别的实现)。
 * cloudflare 装配的不变量:账号缺 -> `E_CONFIG_HALF`、形状不合 -> `E_CONFIG`;管理凭证缺 / 空 / 形状不合 ->
 * `E_BACKEND_CREDENTIAL`;都在构造时抛,零请求。派生凭证的核验请求在第一次远端操作时才发。
 *
 * 退出码:清净 0;`purge_pending`(对象存储未声明停写)3;`purge_incomplete` / `purge_overdue` 7;端口错误按其码。
 */
import type { ValidatedConfig } from '../config/types.js';
import { KwError } from '../ports/errors.js';
import type { Clock } from '../ports/fs.js';
import { inspectPurge, runPurge } from '../remote/purge.js';
import type { PurgeInspectPort, PurgeInspection, PurgePort, PurgeState } from '../remote/purge.js';
import type { InitWant } from '../remote/resolve.js';
import { createSshPurgePort } from '../remote/ssh-purge.js';
import {
  VERIFY_MAX_BYTES,
  adminS3Pair,
  adminValueOf,
  r2AccountOf,
  r2OriginOf,
} from '../object/cf-credentials.js';
import {
  HTTPS_SEND_DEFAULTS,
  createHttpsPurgeSend,
  createHttpsSend,
} from '../object/https-send.js';
import type { PurgeHttpSend } from '../object/https-send.js';
import { createObjectPurgePort } from '../object/purge.js';
import { createS3PurgeStores } from '../object/s3-purge.js';
import type { HttpSend } from '../object/s3.js';
import { canonicalJson } from '../util/hash.js';
import { OPEN_BACKENDS } from './backends.js';
import type { Backend } from './backends.js';
import type { CliHost } from './host.js';
import { cloudflareCfgOf, sshDestFromCfg, sshPortsOf } from './remote-wiring.js';

export type RemotePurgeFlags = { readonly confirm: string; readonly writersStopped: boolean };

const usage = (): KwError => new KwError('E_CONFIG', { path: 'argv', reason: 'purge_usage' });

/** 旗标(读配置之前):`--confirm` 必带且是项目名文法。 */
export function remotePurgeFlagsOf(c: {
  confirm: string | undefined;
  writersStopped: boolean;
}): RemotePurgeFlags {
  if (c.confirm === undefined || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(c.confirm)) throw usage();
  return Object.freeze({ confirm: c.confirm, writersStopped: c.writersStopped });
}

/** 由配置装配远端清除端口与目标期望(生产 = `purgeAssemblyOf`,由命令入口注入;测试可换端口)。 */
export type PurgeAssembly = (cfg: Pick<ValidatedConfig, 'storage' | 'project'>) => {
  port: PurgePort;
  want: InitWant;
  close(): void;
};

/** 未注入装配时的缺省:拒(库层 fail-closed;生产装配只由命令入口注入)。 */
const notWired: PurgeAssembly = (cfg) => {
  throw new KwError('E_BACKEND_UNAVAILABLE', { backend: cfg.storage.backend, reason: 'not_wired' });
};

const EXIT_OF: Readonly<Record<PurgeState, number>> = {
  purged: 0,
  purge_pending: 3,
  purge_incomplete: 7,
  purge_overdue: 7,
};

export async function cmdRemotePurge(
  cfg: Pick<ValidatedConfig, 'storage' | 'project'>,
  flags: RemotePurgeFlags,
  o: {
    clock: Clock;
    emit: (fields: Record<string, unknown>) => void;
    /** 测试装配可开门;缺省 = 生产开门表。 */
    openBackends?: readonly Backend[];
    assemble?: PurgeAssembly;
  },
): Promise<number> {
  // MUTATION-ANCHOR: M-RC-PURGE-CONFIRM
  if (flags.confirm !== cfg.project.name)
    throw new KwError('E_CONFIG', { path: 'argv', reason: 'purge_confirm' });
  const backend = cfg.storage.backend;
  if (backend === 'local') throw new KwError('E_REFUSED', { reason: 'purge_local_backend' });
  if (!(o.openBackends ?? OPEN_BACKENDS).includes(backend))
    throw new KwError('E_BACKEND_UNAVAILABLE', { backend });
  const a = (o.assemble ?? notWired)(cfg);
  try {
    const r = await runPurge({
      port: a.port,
      want: a.want,
      clock: o.clock,
      writersStopped: flags.writersStopped,
    });
    o.emit({
      purge: r.state,
      revoked_at: r.revoked_at,
      tokens_revoked: r.tokens_revoked,
      deleted: r.deleted,
      residue: r.residue,
      live_tokens: r.live_tokens,
      writers: r.writers,
    });
    return EXIT_OF[r.state];
  } finally {
    a.close();
  }
}

type InspectCfg = Pick<ValidatedConfig, 'project' | 'egress' | 'storage' | 'paths'>;

/** 由配置装配只读的现列举端口与目标期望。 */
export type InspectAssembly = (cfg: InspectCfg) => {
  port: PurgeInspectPort;
  want: InitWant;
  close(): void;
};

/**
 * ssh 清除端口(清除与现列举共用):目的地只取 `storage.ssh`,经 `sshDestFromCfg` 校验,失败在起子进程之前;
 * 非 ssh 后端 -> `not_wired`。构造不连接,会话在第一次调用时才起。
 */
function sshPurgePortOf(
  host: CliHost,
  cfg: Pick<ValidatedConfig, 'storage'>,
): ReturnType<typeof createSshPurgePort> {
  const dest = sshDestFromCfg(cfg);
  const ports = sshPortsOf(host);
  return createSshPurgePort({
    dest,
    spawn: ports.spawn,
    env: host.env,
    after: (ms, fn) => host.scheduler.after(ms, fn),
    ...(ports.trust === undefined ? {} : { trust: ports.trust }),
  });
}

/** ssh 目标的期望归属:配置的项目名与语料类别(与 `setup ssh` 写进 `owner` 的同一对值)。 */
const sshWantOf = (cfg: Pick<ValidatedConfig, 'project'>): InitWant => ({
  project: cfg.project.name,
  corpusClass: cfg.project.corpus,
  backend: 'ssh',
  buckets: null,
});

/**
 * cloudflare 的发送端:对象存储接口用清除发送端(GET / PUT / DELETE),平台核验接口用普通发送端(GET,应答体上限小)。
 * 测试经 `host.objectSend` 注入同一个假发送端(bin.ts 不装配它)。
 */
function cloudflareSendsOf(host: CliHost): { r2: PurgeHttpSend; api: HttpSend } {
  const seam = host.objectSend?.();
  if (seam !== undefined) return { r2: seam, api: seam };
  return {
    r2: createHttpsPurgeSend(),
    api: createHttpsSend({ ...HTTPS_SEND_DEFAULTS, maxResponseBytes: VERIFY_MAX_BYTES }),
  };
}

/** 只放行 GET(现列举的读接口只发 GET);其余方法零发送即拒。 */
function getOnly(send: HttpSend): PurgeHttpSend {
  return (req) => {
    // MUTATION-ANCHOR: M-ST-CF-GET-ONLY
    if (req.method !== 'GET')
      return Promise.reject(new KwError('E_INTERNAL', { reason: 'https_request' }));
    return send({ ...req, method: 'GET' });
  };
}

/**
 * `status --remote` 的 cloudflare 发送端(纵深防御):对象存储与核验两路都只认 GET,发不出 PUT / POST / DELETE。
 * 生产底层用普通发送端(本就不认 DELETE),不构造清除发送端。
 */
export function cloudflareInspectSendsOf(host: CliHost): { r2: PurgeHttpSend; api: HttpSend } {
  const seam = host.objectSend?.();
  return {
    r2: getOnly(seam ?? createHttpsSend()),
    api: getOnly(
      seam ?? createHttpsSend({ ...HTTPS_SEND_DEFAULTS, maxResponseBytes: VERIFY_MAX_BYTES }),
    ),
  };
}

/** cloudflare 目标的期望归属:项目、类别与配置的两个桶名(授权桶 = 版本桶名加 `-auth`)。 */
function cloudflareWantOf(cfg: Pick<ValidatedConfig, 'storage' | 'project'>): InitWant {
  const cf = cloudflareCfgOf(cfg);
  return {
    project: cfg.project.name,
    corpusClass: cfg.project.corpus,
    backend: 'cloudflare',
    // MUTATION-ANCHOR: M-RP-CF-BUCKETS
    buckets: { bucket: cf.bucket, authBucket: `${cf.bucket}-auth` },
  };
}

/**
 * cloudflare 的删除端口(6b3-3):账号推出端点,管理凭证派生 S3 凭证(惰性),两桶的清除原语(`object/s3-purge.ts`)
 * 交给 `object/purge.ts`。构造零请求;账号与管理凭证的缺失在这里抛。
 */
function cloudflarePurgePortOf(
  host: CliHost,
  cfg: Pick<ValidatedConfig, 'storage' | 'project'>,
  sends: { r2: PurgeHttpSend; api: HttpSend },
): PurgePort {
  const cf = cloudflareCfgOf(cfg);
  const account = r2AccountOf(cf, host.env);
  const adminValue = adminValueOf(cf, host.env);
  const derive = adminS3Pair({ adminValue, account, send: sends.api });
  const { versions, auth } = createS3PurgeStores(
    { origin: r2OriginOf(account), bucket: cf.bucket, credential: derive },
    { send: sends.r2, clock: host.clock },
  );
  return createObjectPurgePort({ versions, auth });
}

/**
 * `kw remote-purge` 的生产装配(§20.19;cloudflare 随 6b3-3):ssh 交出完整删除端口(停写方式 `locked`),cloudflare
 * 交出对象存储删除端口(停写方式 `declared`);其余后端 -> `not_wired`。命令先过开门表(6b3 开门起含 cloudflare)。
 * 只由命令入口注入。
 */
export function purgeAssemblyOf(host: CliHost): PurgeAssembly {
  return (cfg) => {
    if (cfg.storage.backend === 'cloudflare')
      return {
        port: cloudflarePurgePortOf(host, cfg, cloudflareSendsOf(host)),
        want: cloudflareWantOf(cfg),
        close: () => undefined,
      };
    const port = sshPurgePortOf(host, cfg);
    // MUTATION-ANCHOR: M-RP-SSH-CLOSE
    return { port, want: sshWantOf(cfg), close: () => port.close() };
  };
}

/** 生产装配:ssh 与 cloudflare,交出的端口对象上没有任何写与删的方法;其余后端 -> `not_wired`。 */
export function inspectAssemblyOf(host: CliHost): InspectAssembly {
  return (cfg) => {
    if (cfg.storage.backend === 'cloudflare') {
      // MUTATION-ANCHOR: M-ST-CF-GET-WIRE
      const cfFull = cloudflarePurgePortOf(host, cfg, cloudflareInspectSendsOf(host));
      return {
        // MUTATION-ANCHOR: M-ST-CF-READONLY
        port: {
          readRecords: () => cfFull.readRecords(),
          countResidue: () => cfFull.countResidue(),
        },
        want: cloudflareWantOf(cfg),
        close: () => undefined,
      };
    }
    const full = sshPurgePortOf(host, cfg);
    return {
      // MUTATION-ANCHOR: M-ST-REMOTE-READONLY
      port: { readRecords: () => full.readRecords(), countResidue: () => full.countResidue() },
      want: sshWantOf(cfg),
      close: () => full.close(),
    };
  };
}

const EXIT_OF_INSPECT: Readonly<Record<PurgeInspection['state'], number>> = {
  not_revoked: 0,
  purged: 0,
  purge_incomplete: 7,
  purge_overdue: 7,
  // MUTATION-ANCHOR: M-ST-REMOTE-UNREACHABLE-EXIT
  unreachable: 7,
};

/**
 * `kw status --remote`(§20.18):`local` 拒 → §20.0 开门表 → 装配只读端口 → `inspectPurge`(每次现列举,不缓存)。
 * stdout 恒为一行规范 JSON。不要求 `storage` 审批,不读审批记录,不读版本内容,不读本机存放目录。
 */
export async function cmdRemoteStatus(
  cfg: InspectCfg,
  o: {
    host: CliHost;
    /** 测试装配可开门 / 换端口;缺省 = 生产开门表与生产装配。 */
    openBackends?: readonly Backend[];
    assemble?: InspectAssembly;
  },
): Promise<number> {
  const backend = cfg.storage.backend;
  // MUTATION-ANCHOR: M-ST-REMOTE-LOCAL
  if (backend === 'local') throw new KwError('E_REFUSED', { reason: 'status_local_backend' });
  // MUTATION-ANCHOR: M-ST-REMOTE-OPEN
  if (!(o.openBackends ?? OPEN_BACKENDS).includes(backend))
    throw new KwError('E_BACKEND_UNAVAILABLE', { backend });
  const a = (o.assemble ?? inspectAssemblyOf(o.host))(cfg);
  try {
    const { state, ...rest } = await inspectPurge(a.port, a.want, o.host.clock);
    o.host.stdout(canonicalJson({ purge: state, ...rest }) + '\n');
    return EXIT_OF_INSPECT[state];
  } finally {
    // MUTATION-ANCHOR: M-ST-REMOTE-CLOSE
    a.close();
  }
}
