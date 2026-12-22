/**
 * KW6 §20.2 `remote-mem` harness:被测业务实现 = 远端公共编排(`remote/orchestrate.ts` + `publish/orchestrate.ts`
 * + `remote/pull.ts` + `alloc/remote.ts`)的真代码;假件只替换目标端口(`test/helpers/remote-mem.ts`)。
 * 注入靠包装端口:提交请求丢失 / 响应丢失 / 迟到生效、上传第 k 个对象、拉取与分配的命名点。
 */
import { createRemoteAllocators } from '../../src/alloc/remote.js';
import { acquireOwnedLock } from '../../src/lock/owned-lock.js';
import type { FsPort } from '../../src/ports/fs.js';
import type { RemoteBackend, RemoteHead, RemotePublishTarget } from '../../src/ports/remote.js';
import { createReleaseReader } from '../../src/publish/reader.js';
import { createRemotePublisher, remotePull } from '../../src/remote/orchestrate.js';
import type { RemoteGateCfg } from '../../src/remote/orchestrate.js';
import { createMirrorReader, createSourceReader } from '../../src/remote/pull.js';
import type { PullPoint } from '../../src/remote/pull.js';
import { MemFs } from '../helpers/mem-fs.js';
import { makePubEnv } from '../helpers/pub-env.js';
import type { PubEnv } from '../helpers/pub-env.js';
import { MemCrash, RemoteMem, storageApproval } from '../helpers/remote-mem.js';
import type { MemDiag } from '../helpers/remote-mem.js';
import { describePublishConformance } from './conformance.js';
import type {
  AllocBench,
  Bench,
  MirrorBench,
  Proc,
  ProcOpts,
  RemoteBench,
  Row,
} from './conformance.js';
import type { Point } from './conformance.frozen.js';

let seed: Promise<PubEnv> | undefined;
async function seeded(): Promise<PubEnv> {
  seed ??= (async () => {
    const e = makePubEnv();
    for (let g = 1; g <= 6; g++) await e.snap(g);
    return e;
  })();
  return (await seed).fork();
}

const OPEN = ['local', 'ssh'] as const;

function benchOf(e: PubEnv, onReach: (p: Point) => void): Bench {
  const mem = new RemoteMem();
  let nowMs = Date.parse('2026-06-01T08:00:00Z');
  const clock = { now: () => new Date(nowMs) };
  const cfg: RemoteGateCfg = {
    project: { name: 'demo', corpus: 'fixture' },
    allowCategories: ['docs'],
    approvals: [storageApproval()],
    approvalId: 'st-1',
  };
  const gate = { openBackends: OPEN, cfg, clock };

  function proc(o: ProcOpts): Proc {
    const facts: string[] = [];
    const reached = new Set<Point>();
    let ran = false;
    let dead = false;
    const reach = async (p: Point): Promise<void> => {
      reached.add(p);
      if (o.crash?.point === p || (o.at?.point === p && !ran)) onReach(p);
      if (o.crash?.point === p) {
        dead = true;
        if (p !== 'after_commit') throw new MemCrash();
      }
      if (o.at?.point === p && !ran) {
        ran = true;
        await o.at.run();
      }
    };
    const inner = mem.backend({
      alive: () => !dead,
      async onPut(k) {
        if (o.crash?.point === 'mid_upload' && k === (o.crash.k ?? 1)) {
          reached.add('mid_upload');
          onReach('mid_upload');
          dead = true;
          throw new MemCrash();
        }
        if (o.at?.point === 'mid_upload' && k === (o.at.k ?? 1)) await reach('mid_upload');
      },
    });
    const it = inner.target;
    let commits = 0;
    let pending: (() => Promise<void>) | null = null;
    const target: RemotePublishTarget<MemDiag> = {
      targetId: it.targetId,
      repair: () => it.repair(),
      async writePrefix(release) {
        await reach('before_upload');
        await it.writePrefix(release);
        await reach('after_upload');
      },
      async verify(id, expected) {
        await reach('before_verify');
        return it.verify(id, expected);
      },
      pointer: {
        async read(): Promise<RemoteHead> {
          const h = await it.pointer.read();
          if (pending !== null) {
            const f = pending;
            pending = null;
            await f();
          }
          return h;
        },
        highWater: () => it.pointer.highWater(),
        async commit(head, next, proof) {
          await reach('before_commit');
          const fp = o.at?.point;
          if (
            commits++ === 0 &&
            (fp === 'commit_request_lost' ||
              fp === 'commit_response_lost' ||
              fp === 'commit_delayed')
          ) {
            if (fp === 'commit_response_lost') await it.pointer.commit(head, next, proof);
            if (fp === 'commit_delayed')
              pending = async () => void (await it.pointer.commit(head, next, proof));
            await reach(fp);
            facts.push('unknown');
            return { fact: 'unknown' };
          }
          const r = await it.pointer.commit(head, next, proof);
          facts.push(r.fact);
          if (r.fact === 'applied') await reach('after_commit');
          return r;
        },
      },
    };
    const backend: RemoteBackend<MemDiag> = { ...inner, target };
    const pub = createRemotePublisher({ ...gate, backend, fs: e.mem, budget: e.budget });
    const self: Proc = {
      facts,
      reached,
      async publish(s) {
        const raw =
          mem.doc === null
            ? null
            : (JSON.parse(new TextDecoder().decode(mem.doc)) as { pointer: Row | null });
        const p = raw?.pointer ?? null;
        const base =
          p === null
            ? null
            : {
                release_id: p.release_id,
                generation: p.generation,
                revision: p.revision,
                release_sha256: p.release_sha256,
              };
        self.base = base?.release_id ?? null;
        const req = await e.req(s.gen, s.rev, {
          buildId: `b-${o.pid}-${s.id ?? `${s.gen}-${s.rev}`}`,
          ...(s.id === undefined ? {} : { id: s.id }),
          ...(s.salt === undefined ? {} : { salt: s.salt }),
        });
        e.budget.failClose = o.failClose === true;
        try {
          return await pub.publish({ ...req, backend: 'ssh', base });
        } finally {
          e.budget.failClose = false;
        }
      },
      async repair() {
        await pub.repair();
      },
    };
    return self;
  }

  const mirrors = new Map<string, MirrorBench>();
  const mirrorOf = (name: string): MirrorBench => {
    const hit = mirrors.get(name);
    if (hit) return hit;
    const fs = new MemFs();
    const root = `/m/${name}/store`;
    const stateDir = `/m/${name}/data/state`;
    let n = 0;
    const env = {
      clock,
      host: 'h',
      pid: 700,
      isPidAlive: () => true,
      sleep: async () => undefined,
      newNonce: () => `${name}n${n++}`,
      lockTimeoutMs: 50,
    };
    const mirror = { ...env, fs: fs as FsPort, root };
    const m: MirrorBench = {
      async pull(po = {}) {
        let dead = false;
        const hook = async (p: PullPoint): Promise<void> => {
          if (po.crash === p) {
            onReach(p);
            dead = true;
            throw new MemCrash();
          }
          if (po.at?.point === p) {
            onReach(p);
            await po.at.run();
          }
        };
        return remotePull({
          ...gate,
          backend: mem.backend({ alive: () => !dead }),
          pull: { mirror, stateDir, lock: env, hook },
        });
      },
      reader: () =>
        createMirrorReader({
          inner: createReleaseReader({ ...env, fs, root, timer: { every: () => () => undefined } }),
          fs,
          stateDir,
          mirror,
          targetId: mem.targetId,
        }),
      localPointer() {
        const p = `${root}/current`;
        return fs.exists(p)
          ? (JSON.parse(fs.readText(p)) as { release_id: string }).release_id
          : null;
      },
      async holdLock() {
        const h = await acquireOwnedLock({
          ...env,
          pid: 701,
          fs,
          path: `${stateDir}/build.lock`,
          timeoutMs: 0,
        });
        return () => h.release();
      },
    };
    mirrors.set(name, m);
    return m;
  };

  const allocOf = (
    name: string,
  ): AllocBench & { fault(f: 'response_lost' | 'local_write'): void } => {
    const fs = new MemFs();
    let fault: 'response_lost' | 'local_write' | null = null;
    let n = 0;
    const faulty = new Proxy(fs, {
      get(t, k, r) {
        if (k === 'rename' && fault === 'local_write')
          return async (from: string, to: string) => {
            if (/(generation|revisions)\.json$/.test(to)) {
              fault = null;
              throw new Error('injected local write failure');
            }
            return t.rename(from, to);
          };
        const v = Reflect.get(t, k, r) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    }) as FsPort;
    const src = mem.backend();
    const a = createRemoteAllocators({
      store: {
        read: () => src.alloc.read(),
        async write(cond, bytes) {
          const r = await src.alloc.write(cond, bytes);
          if (fault === 'response_lost' && r.fact === 'applied') {
            fault = null;
            onReach('during_alloc');
            return { fact: 'unknown' };
          }
          return r;
        },
      },
      readHead: () => src.source.readHead(),
      fs: faulty,
      stateDir: `/a/${name}/state`,
      newNonce: () => `${name}a${n++}`,
    });
    return {
      generation: () => a.generations.allocate(),
      revision: (g) => a.revisions.allocate(g),
      fault: (f) => void (fault = f),
    };
  };
  const allocs = new Map<string, ReturnType<typeof allocOf>>();

  const remote: RemoteBench = {
    expireApproval: () => void (nowMs = Date.parse('2026-08-01T00:00:00Z')),
    mirror: mirrorOf,
    allocators(name) {
      const hit = allocs.get(name) ?? allocOf(name);
      allocs.set(name, hit);
      return hit;
    },
    forgeSameSeq() {
      const j = JSON.parse(new TextDecoder().decode(mem.doc as Uint8Array)) as {
        pointer: Record<string, unknown>;
        history: Array<Record<string, unknown>>;
      };
      const forged = 'f'.repeat(64);
      j.pointer['release_sha256'] = forged;
      (j.history[j.history.length - 1] as Record<string, unknown>)['release_sha256'] = forged;
      mem.setDoc({ v: 1, ...j });
    },
    retarget: () => void (mem.targetId = 'mem:other'),
  };

  return {
    proc,
    reader: () => createSourceReader(mem.backend().source),
    remote,
    raw: {
      pointer: () => mem.pointerText(),
      history: () => mem.historyRows(),
      files: (id) => mem.files(id),
      write: (id, path, text) =>
        void mem.objects.set(`${id}/${path}`, new TextEncoder().encode(text)),
      remove: (id, path) => void mem.objects.delete(`${id}/${path}`),
      setPointer: (text) => mem.setPointer(text),
      setHistory: (text) => mem.setHistory(text),
      staging: () => [],
    },
  };
}

describePublishConformance({
  name: 'remote-mem',
  strategy: 'base_bound',
  create: async (onReach) => benchOf(await seeded(), onReach),
});
