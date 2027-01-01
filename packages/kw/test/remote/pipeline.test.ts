/**
 * KW6 6a2 管线接线(测试装配开门,生产开门表仍只有 local):
 *  - 从空存储到首次 build 的全链路,第二台机器带基版继续发布;
 *  - M-RS-MIRROR-BEFORE-BUILD:闸与镜像同步先于分配,失败零模型调用;rebuild 时旧快照清单交给闸;
 *  - M-RS-BASE-SAME-HANDLE:基版取自 loadPrevious 的句柄;基版移动 -> E_STALE_REJECTED{base_moved},退出码 7;
 *  - M-RS-LOST-NO-NEWS-WIRE:第二台机器上一版快照不可用 -> 停用「新证据」解除。
 */
import { describe, expect, it } from 'vitest';
import { createRemoteAllocators } from '../../src/alloc/remote.js';
import {
  approveAndConstruct,
  guardOf,
  sourceReaderOf,
  storeEnv,
  wirePipeline,
} from '../../src/cli/compose.js';
import { mkdirs } from '../../src/fs/util.js';
import { runBuild } from '../../src/pipeline/pipeline.js';
import type { PipelineDeps } from '../../src/pipeline/pipeline.js';
import { KwError } from '../../src/ports/errors.js';
import type { ReleaseJson } from '../../src/ports/release.js';
import type { PublishRequest } from '../../src/publish/types.js';
import { createReleaseReader } from '../../src/publish/reader.js';
import { createRemoteBuildHooks, createRemotePublisher } from '../../src/remote/orchestrate.js';
import type { RemoteBuildHooks } from '../../src/remote/orchestrate.js';
import { createMirrorReader } from '../../src/remote/pull.js';
import { canonicalJson, sha256Hex, utf8 } from '../../src/util/hash.js';
import { cliEnv } from '../helpers/cli-env.js';
import { RemoteMem, storageApproval } from '../helpers/remote-mem.js';

type Spy = { order: string[]; requests: PublishRequest[]; extracts: number };

async function machine(
  mem: RemoteMem,
  o: {
    approvals?: unknown[];
    hooks?: (h: RemoteBuildHooks) => RemoteBuildHooks;
    onPut?: () => Promise<void>;
  } = {},
) {
  const e = cliEnv();
  expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
  const cfg0 = await e.cfg();
  const approved = await approveAndConstruct(cfg0, e.host);
  const guard = guardOf(cfg0, e.host);
  await guard.createPrivateDir(cfg0.paths.data_dir);
  await guard.createPrivateDir(cfg0.storage.local.root);
  await mkdirs(e.host.fs, `${cfg0.paths.data_dir}/ledger`);
  const stamp = e.host.clock.now().toISOString().replace(/\D/g, '').slice(0, 14);
  const { deps, budget } = wirePipeline(
    cfg0,
    e.host,
    approved,
    `b${stamp}-${e.host.proc.newNonce()}`,
  );
  const env = storeEnv(e.host);
  const stateDir = `${cfg0.paths.data_dir}/state`;
  const mirror = { ...env, fs: e.host.fs, root: cfg0.storage.local.root };
  const backend = mem.backend(o.onPut === undefined ? {} : { onPut: o.onPut });
  const rd = {
    backend,
    openBackends: ['local', 'ssh'],
    cfg: {
      project: { name: cfg0.project.name, corpus: 'fixture' as const },
      allowCategories: cfg0.egress.allow_categories,
      approvals: (o.approvals ?? [
        storageApproval({ categories: [...cfg0.egress.allow_categories] }),
      ]) as never,
      approvalId: 'st-1',
    },
    clock: e.host.clock,
  };
  const spy: Spy = { order: [], requests: [], extracts: 0 };
  const lock = {
    host: env.host,
    pid: env.pid,
    isPidAlive: env.isPidAlive,
    sleep: env.sleep,
    newNonce: env.newNonce,
  };
  const real = createRemoteBuildHooks({ ...rd, pull: { mirror, stateDir, lock } });
  const hooks0: RemoteBuildHooks = {
    async prepare(m) {
      spy.order.push(m === null ? 'prepare' : `prepare:${m.snapshot_id}`);
      await real.prepare(m);
    },
    afterPublish: () => real.afterPublish(),
  };
  const allocs = createRemoteAllocators({
    store: backend.alloc,
    readHead: () => backend.source.readHead(),
    fs: e.host.fs,
    stateDir,
    newNonce: env.newNonce,
  });
  const pub = createRemotePublisher({ ...rd, fs: e.host.fs, budget });
  const rdeps: PipelineDeps = {
    ...deps,
    cfg: { ...cfg0, storage: { ...cfg0.storage, backend: 'ssh' } },
    generations: {
      allocate: async () => {
        spy.order.push('generation');
        return allocs.generations.allocate();
      },
    },
    revisions: {
      allocate: async (g) => {
        spy.order.push('revision');
        return allocs.revisions.allocate(g);
      },
    },
    publisher: {
      publish: async (req) => {
        spy.requests.push(req);
        return pub.publish(req);
      },
    },
    previous: createMirrorReader({
      inner: createReleaseReader({
        ...env,
        fs: e.host.fs,
        root: cfg0.storage.local.root,
        timer: { every: () => () => undefined },
      }),
      fs: e.host.fs,
      stateDir,
      mirror,
      targetId: backend.source.targetId,
    }),
    extractor: {
      extract: async (c) => {
        spy.extracts++;
        return deps.extractor.extract(c);
      },
    },
    remote: o.hooks ? o.hooks(hooks0) : hooks0,
  };
  return { e, cfg: cfg0, deps: rdeps, spy, stateDir };
}

const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => (e instanceof KwError ? e : null),
  );

describe('远端构建全链路(测试装配开门)', () => {
  it('从空存储到首次 build;第二台机器同步镜像后带基版发布', async () => {
    const mem = new RemoteMem();
    const a = await machine(mem);
    const s1 = await runBuild(a.deps);
    expect(s1.mirror).toBe('fresh');
    expect(a.spy.order.slice(0, 2)).toEqual(['prepare', 'generation']);
    expect(a.spy.requests[0]?.base).toBeNull();
    expect(mem.view().history.map((x) => x.release_id)).toEqual([s1.release_id]);

    const b = await machine(mem);
    const s2 = await runBuild(b.deps);
    // M-RS-BASE-SAME-HANDLE:基版就是丢源比较读到的上一版(镜像里的 v1)
    expect(b.spy.requests[0]?.base).toEqual(mem.view().history[0]);
    expect(mem.view().history.map((x) => x.release_id)).toEqual([s1.release_id, s2.release_id]);
    expect(s2.release_id.startsWith('g00000002-')).toBe(true);
  });

  it('M-RS-MIRROR-BEFORE-BUILD:闸失败(审批缺失)-> 构建失败,零分配、零模型调用、零远端调用', async () => {
    const mem = new RemoteMem();
    const a = await machine(mem, { approvals: [] });
    const err = await codeOf(runBuild(a.deps));
    expect(err?.code).toBe('E_APPROVAL_MISSING');
    expect(a.spy.order).toEqual(['prepare']);
    expect(a.spy.extracts).toBe(0);
    expect(mem.calls).toEqual([]);
  });

  it('M-RS-MIRROR-BEFORE-BUILD:镜像同步失败(远端回退)-> 零分配、零模型调用', async () => {
    const mem = new RemoteMem();
    const a = await machine(mem);
    await runBuild(a.deps);
    const extracts = a.spy.extracts;
    a.spy.order.length = 0;
    mem.doc = null;
    mem.initialized = false;
    const err = await codeOf(runBuild(a.deps));
    expect(err?.code).toBe('E_STORE_CORRUPT');
    expect(err?.detail).toMatchObject({ reason: 'remote_regressed' });
    expect(a.spy.order).toEqual(['prepare']);
    expect(a.spy.extracts).toBe(extracts);
  });

  it('rebuild:旧快照清单在分配修订号之前交给闸(真语料旧快照由闸拒,见 gates.test.ts)', async () => {
    const mem = new RemoteMem();
    const a = await machine(mem);
    const snap = await sourceReaderOf(a.e.host, false).freeze(a.cfg, 1);
    const stop = new KwError('E_INTERNAL', { reason: 'test_stop' });
    const deps: PipelineDeps = {
      ...a.deps,
      revisions: {
        allocate: async () => {
          a.spy.order.push('revision');
          throw stop;
        },
      },
    };
    const err = await codeOf(runBuild(deps, { rebuildSnapshotId: snap.manifest.snapshot_id }));
    expect(err).toBe(stop);
    expect(a.spy.order).toEqual([`prepare:${snap.manifest.snapshot_id}`, 'revision']);
  });

  it('基版在构建期间被另一台机器推进 -> E_STALE_REJECTED{base_moved},退出码 7', async () => {
    const mem = new RemoteMem();
    const a = await machine(mem);
    await runBuild(a.deps);
    const b = await machine(mem);
    const c = await machine(mem);
    let once = false;
    const deps: PipelineDeps = {
      ...b.deps,
      extractor: {
        extract: async (ch) => {
          if (!once) {
            once = true;
            await runBuild(c.deps);
          }
          return b.deps.extractor.extract(ch);
        },
      },
    };
    const err = await codeOf(runBuild(deps));
    expect(err?.code).toBe('E_STALE_REJECTED');
    expect(err?.detail).toMatchObject({ reason: 'base_moved' });
    expect(err?.exitCode).toBe(7);
    expect(mem.view().history).toHaveLength(2);
  });
});

describe('发布阶段的 E_BACKEND_IO', () => {
  it('管线错误带 release_id 与封闭枚举的 reason', async () => {
    const mem = new RemoteMem();
    const a = await machine(mem, {
      onPut: () => Promise.reject(new KwError('E_BACKEND_IO', { reason: 'throttled' })),
    });
    const err = await codeOf(runBuild(a.deps));
    expect(err?.code).toBe('E_BACKEND_IO');
    expect(err?.detail).toEqual({
      release_id: a.spy.requests[0]?.rendered.release.release_id,
      reason: 'throttled',
    });
  });
});

/** 把存放端某版本的 contrib.json 换掉并重算清单与历史元组(持发布凭证者的一致改写;测试夹具)。 */
function rewriteContrib(
  mem: RemoteMem,
  id: string,
  f: (c: { keys: Record<string, { blocks: unknown[]; tombstones: unknown[] }> }) => void,
): void {
  const dec = (b: Uint8Array): string => new TextDecoder().decode(b);
  const contrib = JSON.parse(dec(mem.objects.get(`${id}/contrib.json`) as Uint8Array));
  f(contrib);
  const bytes = utf8(canonicalJson(contrib));
  mem.objects.set(`${id}/contrib.json`, bytes);
  const rel = JSON.parse(dec(mem.objects.get(`${id}/RELEASE.json`) as Uint8Array)) as ReleaseJson;
  const files = rel.files.map((e) =>
    e.path === 'contrib.json' ? { ...e, sha256: sha256Hex(bytes), bytes: bytes.length } : e,
  );
  const { release_sha256: _d, ...body } = { ...rel, files };
  void _d;
  const next = { ...body, release_sha256: sha256Hex(canonicalJson(body)) };
  mem.objects.set(`${id}/RELEASE.json`, utf8(canonicalJson(next)));
  const v = mem.view();
  const history = v.history.map((a) =>
    a.release_id === id ? { ...a, release_sha256: next.release_sha256 } : a,
  );
  const last = history[history.length - 1] as (typeof history)[number];
  mem.setDoc({ v: 1, pointer: { v: 1, ...last, commit_seq: history.length }, history });
}

describe('M-RS-LOST-NO-NEWS-WIRE:第二台机器上一版快照不可用 -> 停用「新证据」解除', () => {
  it('上一版某键只剩一条墓碑、本次由别的块产出该键:墓碑保留', async () => {
    const mem = new RemoteMem();
    const a = await machine(mem);
    const s1 = await runBuild(a.deps);
    let keys: string[] = [];
    // 每个键都只剩一条低权威、无日期的墓碑:只要本次有任一键由生效声明产出,「新证据」就会清掉它的墓碑
    rewriteContrib(mem, s1.release_id, (c) => {
      keys = Object.keys(c.keys).sort();
      for (const key of keys)
        c.keys[key] = {
          blocks: [],
          tombstones: [
            {
              id: 'gone-block',
              file: 'gone.md',
              status: 'deleted',
              authority: 0,
              latest_date: null,
              since_release: s1.release_id,
              stable_key: 'gone',
            },
          ],
        };
    });
    expect(keys.length).toBeGreaterThan(0);
    const b = await machine(mem);
    const s2 = await runBuild(b.deps);
    const c2 = JSON.parse(
      new TextDecoder().decode(mem.objects.get(`${s2.release_id}/contrib.json`) as Uint8Array),
    ) as {
      keys: Record<string, { tombstones: Array<{ id: string }> }>;
    };
    for (const key of keys)
      expect(
        c2.keys[key]?.tombstones.map((t) => t.id),
        key,
      ).toContain('gone-block');
  });
});
