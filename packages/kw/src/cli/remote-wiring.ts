/**
 * KW6 6a4 远端后端的生产装配(组合根的一部分,§14.2):配置为 `ssh` 时构造真 ssh 传输、远端发布者、远端分配器、
 * 构建前后的镜像同步钩子与镜像核对。具体实现只在这里 new;发布编排与管线只见端口。
 *
 * 不变量(失败时的行为):
 *  - 认 `ssh` 与 `cloudflare`(6b3-3);其余非 local 后端 `E_BACKEND_UNAVAILABLE{reason:'not_wired'}`,零子进程零请求。
 *  - ssh 目的地只来自 `storage.ssh`,构造传输之前经 `sshDestOf` 校验(缺 `user` -> `E_CONFIG_HALF`,形状不合 -> `E_CONFIG`)。
 *  - cloudflare:S3 端点只由账号(`account_id_env` 的值)推出;账号缺 -> `E_CONFIG_HALF`,形状不合 -> `E_CONFIG`;
 *    发布者对象凭证未就绪时不在这里抛,由公共闸在凭证一步报 `E_BACKEND_CREDENTIAL`(§20.8 次序)。装配不连接。
 *    开门表(§20.0)自 6b3 开门起含 cloudflare;表外的后端在 `remoteGates` 的第一步就被拒,零请求。
 *  - 远端闸用生产常量表(`OPEN_BACKENDS` / `REAL_CORPUS_OPEN_BACKENDS`),调用方不能传表。
 *  - 真语料远端构建须暂存(§20.13 第 2 条),本块不接:先过真语料开门表(当前为空 -> `real_corpus`),表里有也停在 `not_wired`。
 *  - 构造出的传输由调用方在结束时(含失败)`close()`;本模块不建会话(会话在第一次远端调用时才起)。
 */
import { createRemoteAllocators } from '../alloc/remote.js';
import type { GenerationAllocator } from '../alloc/generation.js';
import type { RevisionAllocator } from '../alloc/revision.js';
import type { ValidatedConfig } from '../config/types.js';
import { KwError } from '../ports/errors.js';
import type { PublishBudget, StoreEnv } from '../publish/types.js';
import {
  createRemoteBuildHooks,
  createRemotePublisher,
  remoteGates,
  remotePull,
} from '../remote/orchestrate.js';
import type { RemoteBuildHooks, RemoteDeps, RemotePullDeps } from '../remote/orchestrate.js';
import type { MirrorCheck, PullResult } from '../remote/pull.js';
import {
  createSshBackend,
  nodeSpawnPort,
  sshDestOf,
  sshEndpointOf,
} from '../remote/ssh-transport.js';
import type { SpawnPort, SshDest, SshDiag, SshTrustFiles } from '../remote/ssh-transport.js';
import {
  EMPTY_S3_PAIR,
  publisherPairOf,
  r2AccountOf,
  r2OriginOf,
} from '../object/cf-credentials.js';
import { createHttpsSend } from '../object/https-send.js';
import { cloudflareBinding, createObjectBackend } from '../object/publish-target.js';
import type { ObjectDiag } from '../object/publish-target.js';
import type { HttpSend } from '../object/s3.js';
import { cloudflareTargetId } from '../util/endpoint.js';
import { OPEN_BACKENDS, REAL_CORPUS_OPEN_BACKENDS, assertRealCorpusOpen } from './backends.js';
import type { CliHost } from './host.js';

type Cfg = Pick<ValidatedConfig, 'project' | 'egress' | 'storage' | 'paths'>;

const notWired = (backend: string): KwError =>
  new KwError('E_BACKEND_UNAVAILABLE', { backend, reason: 'not_wired' });

/**
 * ssh 子进程端口。生产 = 真 `ssh`(参数数组,不经 shell)、使用者自己的 known_hosts 与密钥;
 * 测试经 `host.sshPorts` 注入回环子进程或一次性容器(`cli/bin.ts` 不装配它,依赖闸钉住;读它的只有本函数)。
 */
export function sshPortsOf(host: CliHost): { spawn: SpawnPort; trust?: SshTrustFiles } {
  return host.sshPorts?.() ?? { spawn: nodeSpawnPort() };
}

/** 配置的 ssh 目的地(经 `sshDestOf` 校验);非 ssh -> `not_wired`。只读 `storage`(撤销清除的装配也用它,§20.19)。 */
export function sshDestFromCfg(cfg: Pick<ValidatedConfig, 'storage'>): SshDest {
  const s = cfg.storage.ssh;
  if (cfg.storage.backend !== 'ssh') throw notWired(cfg.storage.backend);
  if (s === undefined) throw new KwError('E_CONFIG_HALF', { keys: 'storage.ssh' });
  return sshDestOf({ host: s.host, port: s.port, user: s.user, dir: s.dir });
}

/**
 * cloudflare 后端的发送端(对象存储接口)。生产 = `createHttpsSend`(方法只有 GET / PUT);测试经 `host.objectSend` 注入
 * (bin.ts 不装配它,依赖闸钉住)。
 */
export function objectSendOf(host: CliHost): HttpSend {
  return host.objectSend?.() ?? createHttpsSend();
}

type CloudflareCfg = NonNullable<ValidatedConfig['storage']['cloudflare']>;

/** 配置的 cloudflare 段;后端不是 cloudflare 或缺段 -> `not_wired` / `E_CONFIG_HALF`。 */
export function cloudflareCfgOf(cfg: Pick<ValidatedConfig, 'storage'>): CloudflareCfg {
  if (cfg.storage.backend !== 'cloudflare') throw notWired(cfg.storage.backend);
  const cf = cfg.storage.cloudflare;
  if (cf === undefined) throw new KwError('E_CONFIG_HALF', { keys: 'storage.cloudflare' });
  return cf;
}

/** cloudflare 的目标身份(不连接):账号推出的端点加版本桶名,与 `cloudflareBinding` 的 `targetId` 同一推导。 */
function cloudflareTargetIdOf(cf: CloudflareCfg, env: CliHost['env']): string {
  const id = cloudflareTargetId(r2OriginOf(r2AccountOf(cf, env)), cf.bucket);
  if (id === null) throw new KwError('E_CONFIG', { key: 'storage.cloudflare', reason: 'endpoint' });
  return id;
}

/** 远端目标身份(不连接):ssh 与 `createSshBackend` 的 `targetId` 同一推导(`sshEndpointOf`);cloudflare 见上。 */
export function remoteTargetIdOf(cfg: Cfg, env: CliHost['env']): string {
  if (cfg.storage.backend === 'cloudflare') return cloudflareTargetIdOf(cloudflareCfgOf(cfg), env);
  return sshEndpointOf(sshDestFromCfg(cfg));
}

/** `storage.local.root` 是远端后端的镜像(§20.4);来源记录与 build.lock 在 `data_dir/state`。 */
function mirrorOf(
  cfg: Cfg,
  host: CliHost,
  env: StoreEnv,
): RemotePullDeps<SshDiag>['pull'] & { stateDir: string } {
  return {
    mirror: { ...env, fs: host.fs, root: cfg.storage.local.root },
    stateDir: `${cfg.paths.data_dir}/state`,
    lock: {
      host: env.host,
      pid: env.pid,
      isPidAlive: env.isPidAlive,
      sleep: env.sleep,
      newNonce: env.newNonce,
    },
  };
}

/**
 * 本机读者的镜像核对(§20.4,M-RS-MIRROR-ORIGIN):`local` -> null(不核);`ssh` / `cloudflare` -> 来源记录须属本目标
 * (目标身份同 `remoteTargetIdOf`);其余 -> `not_wired`。
 * 只计算目标身份,不构造传输。
 */
export function mirrorCheckOf(cfg: Cfg, host: CliHost, env: StoreEnv): MirrorCheck | null {
  if (cfg.storage.backend === 'local') return null;
  const targetId = remoteTargetIdOf(cfg, host.env);
  const m = mirrorOf(cfg, host, env);
  return { fs: host.fs, stateDir: m.stateDir, mirror: m.mirror, targetId };
}

export type RemoteWiring = {
  readonly deps: RemoteDeps<SshDiag | ObjectDiag>;
  readonly pull: RemotePullDeps<SshDiag | ObjectDiag>['pull'];
  /** 结束本进程的 ssh 会话(远端助手随 stdin 关闭退出);可重复调用。cloudflare 没有会话,空操作。 */
  close(): void;
};

/** 闸参数(两种后端同一份;远端闸用生产常量表,调用方不能传表)。 */
function remoteDepsOf<D>(
  cfg: Cfg,
  host: CliHost,
  backend: RemoteDeps<D>['backend'],
  approvalId: string,
): RemoteDeps<D> {
  return {
    backend,
    openBackends: OPEN_BACKENDS,
    // MUTATION-ANCHOR: M-WIRE-REMOTE-PROD-REAL-TABLE(换成别的表 -> 真语料配置的 pull / 发布越过 real_corpus)
    realOpenBackends: REAL_CORPUS_OPEN_BACKENDS,
    cfg: {
      project: { name: cfg.project.name, corpus: cfg.project.corpus },
      allowCategories: cfg.egress.allow_categories,
      approvals: cfg.egress.approvals,
      approvalId,
    },
    clock: host.clock,
  };
}

/**
 * cloudflare 的远端端口(6b3-3):`cloudflareBinding`(账号推出的端点、版本桶、发布者对象凭证)加对象后端。
 * 凭证未就绪时传空串,`credentialsPresent()` 为 false,由公共闸在零请求处拒。
 */
function cloudflareWiringOf(cfg: Cfg, host: CliHost, env: StoreEnv): RemoteWiring {
  const cf = cloudflareCfgOf(cfg);
  const account = r2AccountOf(cf, host.env);
  const binding = cloudflareBinding(
    {
      endpoint: r2OriginOf(account),
      bucket: cf.bucket,
      accountId: account,
      // MUTATION-ANCHOR: M-WIRE-CF-PUBLISHER-PAIR(换成管理凭证或别的变量 -> 发布用错凭证)
      ...(publisherPairOf(cf, host.env) ?? EMPTY_S3_PAIR),
    },
    { send: objectSendOf(host), clock: host.clock },
  );
  const backend = createObjectBackend({ ...binding, newNonce: env.newNonce });
  const m = mirrorOf(cfg, host, env);
  return {
    deps: remoteDepsOf<ObjectDiag>(cfg, host, backend, cf.approval_id),
    pull: { mirror: m.mirror, stateDir: m.stateDir, lock: m.lock },
    close: () => undefined,
  };
}

/** 远端后端的端口与闸参数(构造传输,但不连接)。 */
export function remoteWiringOf(cfg: Cfg, host: CliHost, env: StoreEnv): RemoteWiring {
  if (cfg.storage.backend === 'cloudflare') return cloudflareWiringOf(cfg, host, env);
  const dest = sshDestFromCfg(cfg);
  const ssh = cfg.storage.ssh as NonNullable<Cfg['storage']['ssh']>;
  const ports = sshPortsOf(host);
  const backend = createSshBackend({
    dest,
    spawn: ports.spawn,
    env: host.env,
    after: (ms, fn) => host.scheduler.after(ms, fn),
    ...(ports.trust === undefined ? {} : { trust: ports.trust }),
  });
  const deps = remoteDepsOf<SshDiag>(cfg, host, backend, ssh.approval_id);
  const m = mirrorOf(cfg, host, env);
  return {
    deps,
    pull: { mirror: m.mirror, stateDir: m.stateDir, lock: m.lock },
    close: () => backend.close(),
  };
}

export type RemoteBuild = {
  generations: GenerationAllocator;
  revisions: RevisionAllocator;
  publisher: { publish: ReturnType<typeof createRemotePublisher>['publish'] };
  remote: RemoteBuildHooks;
  close(): void;
};

/**
 * 远端构建的装配(§20.3 / §20.4 / §20.1):远端分配器、远端发布者(准入 + `base_bound`)、构建前后的镜像同步。
 * 上一版读者由调用方给(须已套镜像核对,见 `compose.ts` 的 `localReaderOf`)。
 */
export function remoteBuildOf(
  cfg: Cfg,
  host: CliHost,
  env: StoreEnv,
  budget: PublishBudget,
): RemoteBuild {
  // 真语料远端构建须暂存(§20.13 第 2 条,暂存装配不在本块):先按真语料开门表拒,表里有也不退回直接上传
  // MUTATION-ANCHOR: M-WIRE-REMOTE-REAL-REFUSED(去掉 -> 真语料远端构建装配出直接上传的发布者)
  if (cfg.project.corpus !== 'fixture') {
    assertRealCorpusOpen(cfg.storage.backend);
    throw notWired(cfg.storage.backend);
  }
  const w = remoteWiringOf(cfg, host, env);
  const backend = w.deps.backend;
  const allocs = createRemoteAllocators({
    store: backend.alloc,
    readHead: () => backend.source.readHead(),
    fs: host.fs,
    stateDir: w.pull.stateDir,
    newNonce: env.newNonce,
  });
  const pub = createRemotePublisher({ ...w.deps, fs: host.fs, budget });
  return {
    generations: allocs.generations,
    revisions: allocs.revisions,
    publisher: { publish: (req) => pub.publish(req) },
    remote: createRemoteBuildHooks({ ...w.deps, pull: w.pull }),
    close: w.close,
  };
}

/**
 * `kw pull` 的一次拉取:连接前的闸(开门表、真语料、审批、凭证)先于任何本机写;之后由调用方建好镜像目录,再持 build.lock 拉取。
 */
export async function pullOnce(
  w: RemoteWiring,
  prepareLocal: () => Promise<void>,
): Promise<PullResult> {
  // MUTATION-ANCHOR: M-WIRE-PULL-GATE-FIRST(去掉 -> 审批缺失时仍先建本机镜像目录)
  remoteGates(w.deps).beforeConnect();
  await prepareLocal();
  return remotePull({ ...w.deps, pull: w.pull });
}
