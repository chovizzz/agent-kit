/**
 * `kw remote-purge --confirm <项目名> [--writers-stopped]`(CONTRACT §20.13 第 8 条)的命令入口。
 * 删除端口(`remote/purge.ts`、`remote/ssh-purge.ts`、`object/purge.ts`)只许本文件导入(依赖闸)。
 * `kw status --remote`(§20.18)的命令入口也在本文件:它只现列举,生产装配只交出删除端口的两个读方法。
 *
 * 次序:旗标(`--confirm` 缺失 -> `E_CONFIG{purge_usage}`,零读写)→ 配置(调用方读;不拒真语料配置,清除不读语料)
 * → `--confirm` 须等于 `project.name`(`E_CONFIG{purge_confirm}`)→ `local` 没有远端(`E_REFUSED`)→ 开门表
 * → 装配清除端口 → `runPurge`。不要求 `storage` 审批,不读审批记录。
 * 生产装配(§20.19,取代 §20.17 第 8 条里 ssh 的 `not_wired`):命令入口(`main.ts`)注入 `purgeAssemblyOf(host)`,
 * ssh 经帧协议的 4 个 `purge_*` 操作清除;cloudflare 在开门表处拒(删除装配随 6b3)。库函数未注入装配时仍报
 * `E_BACKEND_UNAVAILABLE{not_wired}`(fail-closed,不会退回别的实现)。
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
import { canonicalJson } from '../util/hash.js';
import { OPEN_BACKENDS } from './backends.js';
import type { Backend } from './backends.js';
import type { CliHost } from './host.js';
import { sshDestFromCfg, sshPortsOf } from './remote-wiring.js';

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
 * `kw remote-purge` 的生产装配(§20.19):只接 ssh,交出完整删除端口(停写方式 `locked`);其余后端 -> `not_wired`
 * (cloudflare 先在开门表处拒)。只由命令入口注入。
 */
export function purgeAssemblyOf(host: CliHost): PurgeAssembly {
  return (cfg) => {
    const port = sshPurgePortOf(host, cfg);
    // MUTATION-ANCHOR: M-RP-SSH-CLOSE
    return { port, want: sshWantOf(cfg), close: () => port.close() };
  };
}

/** 生产装配:只接 ssh(其余后端由 `sshDestFromCfg` 报 `not_wired`);交出的端口对象上没有任何写与删的方法。 */
export function inspectAssemblyOf(host: CliHost): InspectAssembly {
  return (cfg) => {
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
