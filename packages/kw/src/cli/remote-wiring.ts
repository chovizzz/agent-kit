/**
 * KW6 6a4 远端后端的生产装配(组合根的一部分,§14.2):配置为 `ssh` 时构造真 ssh 传输、远端发布者、远端分配器、
 * 构建前后的镜像同步钩子与镜像核对。具体实现只在这里 new;发布编排与管线只见端口。
 *
 * 不变量(失败时的行为):
 *  - 只认 `ssh`;其余非 local 后端(cloudflare 的生产发送端属 6b3)一律 `E_BACKEND_UNAVAILABLE{reason:'not_wired'}`,零子进程。
 *  - 目的地只来自 `storage.ssh`,构造传输之前经 `sshDestOf` 校验(缺 `user` -> `E_CONFIG_HALF`,形状不合 -> `E_CONFIG`)。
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

/** 远端目标身份(不连接):与 `createSshBackend` 的 `targetId` 同一推导(`sshEndpointOf`)。 */
export function remoteTargetIdOf(cfg: Cfg): string {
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
 * 本机读者的镜像核对(§20.4,M-RS-MIRROR-ORIGIN):`local` -> null(不核);`ssh` -> 来源记录须属本目标;其余 -> `not_wired`。
 * 只计算目标身份,不构造传输。
 */
export function mirrorCheckOf(cfg: Cfg, host: CliHost, env: StoreEnv): MirrorCheck | null {
  if (cfg.storage.backend === 'local') return null;
  const targetId = remoteTargetIdOf(cfg);
  const m = mirrorOf(cfg, host, env);
  return { fs: host.fs, stateDir: m.stateDir, mirror: m.mirror, targetId };
}

export type RemoteWiring = {
  readonly deps: RemoteDeps<SshDiag>;
  readonly pull: RemotePullDeps<SshDiag>['pull'];
  /** 结束本进程的 ssh 会话(远端助手随 stdin 关闭退出);可重复调用。 */
  close(): void;
};

/** 远端后端的端口与闸参数(构造传输,但不连接)。 */
export function remoteWiringOf(cfg: Cfg, host: CliHost, env: StoreEnv): RemoteWiring {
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
  const deps: RemoteDeps<SshDiag> = {
    backend,
    openBackends: OPEN_BACKENDS,
    // MUTATION-ANCHOR: M-WIRE-REMOTE-PROD-REAL-TABLE(换成别的表 -> 真语料配置的 pull / 发布越过 real_corpus)
    realOpenBackends: REAL_CORPUS_OPEN_BACKENDS,
    cfg: {
      project: { name: cfg.project.name, corpus: cfg.project.corpus },
      allowCategories: cfg.egress.allow_categories,
      approvals: cfg.egress.approvals,
      approvalId: ssh.approval_id,
    },
    clock: host.clock,
  };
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
