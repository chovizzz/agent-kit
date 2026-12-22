/** KW6 6a2 远端公共编排的小装配(单元用例用):内存目标 + 发布环境 + 一个镜像 data_dir。 */
import type { Approval } from '../../src/config/types.js';
import type { FsPort } from '../../src/ports/fs.js';
import type { Anchor } from '../../src/ports/release.js';
import type { RemoteBackend } from '../../src/ports/remote.js';
import type { PublishRequest } from '../../src/publish/types.js';
import { createReleaseReader } from '../../src/publish/reader.js';
import {
  createRemoteBuildHooks,
  createRemotePublisher,
  remotePull,
} from '../../src/remote/orchestrate.js';
import type { RemoteDeps, RemoteGateCfg } from '../../src/remote/orchestrate.js';
import { createMirrorReader } from '../../src/remote/pull.js';
import { MemFs } from './mem-fs.js';
import { makePubEnv } from './pub-env.js';
import type { PubEnv } from './pub-env.js';
import { RemoteMem, storageApproval } from './remote-mem.js';
import type { MemDiag, MemProcOpts } from './remote-mem.js';

export type RemoteEnvOpts = {
  mem?: RemoteMem;
  open?: readonly string[];
  corpus?: 'fixture' | 'real';
  approvals?: Approval[];
  approvalId?: string;
  allowCategories?: string[];
  proc?: MemProcOpts;
};

export function remoteEnv(o: RemoteEnvOpts = {}) {
  const e: PubEnv = makePubEnv();
  const mem = o.mem ?? new RemoteMem();
  let nowMs = Date.parse('2026-06-01T08:00:00Z');
  const clock = { now: () => new Date(nowMs) };
  const cfg: RemoteGateCfg = {
    project: { name: 'demo', corpus: o.corpus ?? 'fixture' },
    allowCategories: o.allowCategories ?? ['docs'],
    approvals: o.approvals ?? [storageApproval()],
    approvalId: o.approvalId ?? 'st-1',
  };
  const deps = (backend: RemoteBackend<MemDiag> = mem.backend(o.proc)): RemoteDeps<MemDiag> => ({
    backend,
    openBackends: o.open ?? ['local', 'ssh'],
    cfg,
    clock,
  });
  const fs = new MemFs();
  const root = '/m/store';
  const stateDir = '/m/data/state';
  let n = 0;
  const env = {
    clock,
    host: 'h',
    pid: 700,
    isPidAlive: () => true,
    sleep: async () => undefined,
    newNonce: () => `m${n++}`,
    lockTimeoutMs: 50,
  };
  const mirror = { ...env, fs: fs as FsPort, root };
  const pullDeps = (backend?: RemoteBackend<MemDiag>) => ({
    ...deps(backend),
    pull: { mirror, stateDir, lock: env },
  });
  return {
    e,
    mem,
    cfg,
    fs,
    root,
    stateDir,
    mirror,
    advance: (ms: number) => void (nowMs += ms),
    setNow: (iso: string) => void (nowMs = Date.parse(iso)),
    deps,
    publisher: (backend?: RemoteBackend<MemDiag>) =>
      createRemotePublisher({ ...deps(backend), fs: e.mem, budget: e.budget }),
    async req(
      gen: number,
      rev: number,
      base: Anchor | null | undefined,
      extra: { salt?: string; id?: string; extra?: Record<string, string> } = {},
    ): Promise<PublishRequest> {
      const r = await e.req(gen, rev, extra);
      return { ...r, backend: 'ssh', ...(base === undefined ? {} : { base }) };
    },
    pull: (backend?: RemoteBackend<MemDiag>) => remotePull(pullDeps(backend)),
    hooks: (backend?: RemoteBackend<MemDiag>) => createRemoteBuildHooks(pullDeps(backend)),
    mirrorReader: () =>
      createMirrorReader({
        inner: createReleaseReader({ ...env, fs, root, timer: { every: () => () => undefined } }),
        fs,
        stateDir,
        mirror,
        targetId: mem.targetId,
      }),
    localPointer(): string | null {
      const p = `${root}/current`;
      return fs.exists(p)
        ? (JSON.parse(fs.readText(p)) as { release_id: string }).release_id
        : null;
    },
  };
}

/** 当前远端指针的元组(作为下一次发布的基版)。 */
export function baseOf(mem: RemoteMem): Anchor | null {
  const p = mem.view().pointer;
  return p === null
    ? null
    : {
        release_id: p.release_id,
        generation: p.generation,
        revision: p.revision,
        release_sha256: p.release_sha256,
      };
}
