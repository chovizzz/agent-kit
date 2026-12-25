/**
 * KW6 §20.2 对象后端 harness(object-fake 与 object-emulated 共用):被测实现 = 公共编排 + `object/publish-target.ts`
 * + `object/release-source.ts` 真代码;`Lab` 只提供对象原语与存放端的原始读写。故障注入在**原语层**(上传第 k 个
 * 对象、`current` 写的请求丢失 / 响应丢失 / 迟到生效、标记写之前),不模拟结果。
 */
import { createRemoteAllocators } from '../../src/alloc/remote.js';
import { acquireOwnedLock } from '../../src/lock/owned-lock.js';
import { KEYS, releasePrefix, versionKey } from '../../src/object/port.js';
import type { ObjectStore, ObjectWrite } from '../../src/object/port.js';
import { createObjectBackend } from '../../src/object/publish-target.js';
import type { ObjectBackendDeps, ObjectDiag } from '../../src/object/publish-target.js';
import type { Anchor } from '../../src/ports/release.js';
import type { FsPort } from '../../src/ports/fs.js';
import type { RemoteBackend, RemoteHead, RemotePublishTarget } from '../../src/ports/remote.js';
import { createReleaseReader } from '../../src/publish/reader.js';
import { createRemotePublisher, remotePull } from '../../src/remote/orchestrate.js';
import { createMirrorReader, createSourceReader } from '../../src/remote/pull.js';
import type { PullPoint } from '../../src/remote/pull.js';
import { canonicalJson, utf8 } from '../../src/util/hash.js';
import { MemFs } from '../helpers/mem-fs.js';
import { makePubEnv } from '../helpers/pub-env.js';
import type { PubEnv } from '../helpers/pub-env.js';
import { MemCrash } from '../helpers/remote-mem.js';
import { describePublishConformance } from '../publish/conformance.js';
import type {
  AllocBench,
  Awaitable,
  Bench,
  MirrorBench,
  ObjectBench,
  Proc,
  ProcOpts,
  RemoteBench,
  Row,
} from '../publish/conformance.js';
import type { Point } from '../publish/conformance.frozen.js';
import { gateCfg, setupRecords } from './env.js';

export type Lab = {
  bucket: string;
  binding: Omit<ObjectBackendDeps, 'newNonce'>;
  /** 存放端原始读写(绕过条件写,只供用例布置与核对)。 */
  raw: {
    get(key: string): Awaitable<Uint8Array | null>;
    put(key: string, bytes: Uint8Array): Awaitable<void>;
    del(key: string): Awaitable<void>;
    list(prefix: string): Awaitable<string[]>;
  };
};

let seed: Promise<PubEnv> | undefined;
async function seeded(): Promise<PubEnv> {
  seed ??= (async () => {
    const e = makePubEnv();
    for (let g = 1; g <= 6; g++) await e.snap(g);
    return e;
  })();
  return (await seed).fork();
}

const dec = (b: Uint8Array): string => new TextDecoder().decode(b);

type CurrentDoc = { pointer: unknown; history: unknown };

async function benchOf(e: PubEnv, lab: Lab, onReach: (p: Point) => void): Promise<Bench> {
  for (const [k, v] of setupRecords(lab.bucket)) await lab.raw.put(k, v);
  let nowMs = Date.parse('2026-06-01T08:00:00Z');
  const clock = { now: () => new Date(nowMs) };
  const cfg = gateCfg(lab.binding.destination.endpoint);
  const gate = { openBackends: ['local', 'cloudflare'], cfg, clock };
  let targetId = lab.binding.targetId;
  let serial = 0;
  const backendOn = (store: ObjectStore): RemoteBackend<ObjectDiag> =>
    createObjectBackend({
      ...lab.binding,
      store,
      targetId,
      newNonce: () => `n${serial++}`,
    });
  /** `alive` 为 false 之后的一切原语调用抛 MemCrash(进程已死)。 */
  const mortal = (alive: () => boolean): ObjectStore => {
    const s = lab.binding.store;
    const live = (): void => {
      if (!alive()) throw new MemCrash();
    };
    return {
      get: async (k) => (live(), s.get(k)),
      list: async (p) => (live(), s.list(p)),
      createIfAbsent: async (k, b) => (live(), s.createIfAbsent(k, b)),
      replaceIfMatch: async (k, t, b) => (live(), s.replaceIfMatch(k, t, b)),
    };
  };

  function proc(o: ProcOpts): Proc {
    const facts: string[] = [];
    const reached = new Set<Point>();
    let ran = false;
    let dead = false;
    let puts = 0;
    let currentWrites = 0;
    let pending: (() => Promise<unknown>) | null = null;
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
    const base = mortal(() => !dead);
    const beforePut = async (key: string): Promise<void> => {
      if (!key.startsWith(KEYS.releasesPrefix)) return;
      const k = ++puts;
      if (o.crash?.point === 'mid_upload' && k === (o.crash.k ?? 1)) {
        reached.add('mid_upload');
        onReach('mid_upload');
        dead = true;
        throw new MemCrash();
      }
      if (o.at?.point === 'mid_upload' && k === (o.at.k ?? 1)) await reach('mid_upload');
    };
    const currentWrite = async (write: () => Promise<ObjectWrite>): Promise<ObjectWrite> => {
      const fp = o.at?.point;
      if (
        currentWrites++ === 0 &&
        (fp === 'commit_request_lost' || fp === 'commit_response_lost' || fp === 'commit_delayed')
      ) {
        if (fp === 'commit_response_lost') await write();
        if (fp === 'commit_delayed') pending = write;
        await reach(fp);
        return { fact: 'unknown' };
      }
      return write();
    };
    const store: ObjectStore = {
      async get(k) {
        const r = await base.get(k);
        if (k === KEYS.current && pending !== null) {
          const f = pending;
          pending = null;
          await f();
        }
        return r;
      },
      list: (p) => base.list(p),
      async createIfAbsent(k, b) {
        await beforePut(k);
        if (k === KEYS.initialized && o.crash?.point === 'before_marker')
          await reach('before_marker');
        if (k === KEYS.current) return currentWrite(() => base.createIfAbsent(k, b));
        return base.createIfAbsent(k, b);
      },
      async replaceIfMatch(k, t, b) {
        if (k === KEYS.current) return currentWrite(() => base.replaceIfMatch(k, t, b));
        return base.replaceIfMatch(k, t, b);
      },
    };
    const inner = backendOn(store);
    const it = inner.target;
    const target: RemotePublishTarget<ObjectDiag> = {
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
        read: (): Promise<RemoteHead> => it.pointer.read(),
        highWater: () => it.pointer.highWater(),
        async commit(head, next, proof) {
          await reach('before_commit');
          const r = await it.pointer.commit(head, next, proof);
          facts.push(r.fact);
          if (r.fact === 'applied') await reach('after_commit');
          return r;
        },
      },
    };
    const backend: RemoteBackend<ObjectDiag> = { ...inner, target };
    const pub = createRemotePublisher({ ...gate, backend, fs: e.mem, budget: e.budget });
    const self: Proc = {
      facts,
      reached,
      async publish(s) {
        const raw = await lab.raw.get(KEYS.current);
        const p = raw === null ? null : (JSON.parse(dec(raw)) as { pointer: Row | null }).pointer;
        const baseAnchor =
          p === null
            ? null
            : {
                release_id: p.release_id,
                generation: p.generation,
                revision: p.revision,
                release_sha256: p.release_sha256,
              };
        self.base = baseAnchor?.release_id ?? null;
        const req = await e.req(s.gen, s.rev, {
          buildId: `b-${o.pid}-${s.id ?? `${s.gen}-${s.rev}`}`,
          ...(s.id === undefined ? {} : { id: s.id }),
          ...(s.salt === undefined ? {} : { salt: s.salt }),
        });
        e.budget.failClose = o.failClose === true;
        try {
          return await pub.publish({ ...req, backend: 'cloudflare', base: baseAnchor });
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
          backend: backendOn(mortal(() => !dead)),
          pull: { mirror, stateDir, lock: env, hook },
        });
      },
      reader: () =>
        createMirrorReader({
          inner: createReleaseReader({ ...env, fs, root, timer: { every: () => () => undefined } }),
          fs,
          stateDir,
          mirror,
          targetId,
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
    const src = backendOn(mortal(() => true));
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

  const currentDoc = async (): Promise<CurrentDoc | null> => {
    const b = await lab.raw.get(KEYS.current);
    return b === null ? null : (JSON.parse(dec(b)) as CurrentDoc);
  };
  const putDoc = (doc: object): Awaitable<void> =>
    lab.raw.put(KEYS.current, utf8(canonicalJson(doc)));

  const remote: RemoteBench = {
    expireApproval: () => void (nowMs = Date.parse('2026-08-01T00:00:00Z')),
    mirror: mirrorOf,
    allocators(name) {
      const hit = allocs.get(name) ?? allocOf(name);
      allocs.set(name, hit);
      return hit;
    },
    async forgeSameSeq() {
      const j = (await currentDoc()) as {
        pointer: Record<string, unknown>;
        history: Array<Record<string, unknown>>;
      };
      const forged = 'f'.repeat(64);
      j.pointer['release_sha256'] = forged;
      (j.history[j.history.length - 1] as Record<string, unknown>)['release_sha256'] = forged;
      await putDoc(j);
    },
    retarget: () => void (targetId = `${lab.binding.targetId}-other`),
  };

  const object: ObjectBench = {
    marker: async () => (await lab.raw.get(KEYS.initialized)) !== null,
    async seedHistory(history: readonly Anchor[]) {
      const last = history.at(-1) as Anchor;
      await putDoc({ v: 1, pointer: { v: 1, ...last, commit_seq: history.length }, history });
      await lab.raw.put(KEYS.initialized, utf8(canonicalJson({ v: 1 })));
    },
  };

  return {
    proc,
    reader: () => createSourceReader(backendOn(mortal(() => true)).source),
    remote,
    object,
    raw: {
      async pointer() {
        const j = await currentDoc();
        return j === null || j.pointer === null ? null : canonicalJson(j.pointer);
      },
      async history() {
        const j = await currentDoc();
        if (j === null) return [];
        return (j.history as Anchor[]).map((a, i) => ({ ...a, commit_seq: i + 1 }));
      },
      async files(id) {
        const pre = releasePrefix(id);
        const keys = (await lab.raw.list(pre)).sort();
        if (keys.length === 0) return null;
        const out: Record<string, string> = {};
        for (const k of keys) out[k.slice(pre.length)] = dec((await lab.raw.get(k)) as Uint8Array);
        return out;
      },
      write: (id, path, text) => lab.raw.put(versionKey(id, path), utf8(text)),
      remove: (id, path) => lab.raw.del(versionKey(id, path)),
      async setPointer(text) {
        if (text === null) return lab.raw.del(KEYS.current);
        const j = (await currentDoc()) ?? { history: [] };
        await putDoc({ ...j, v: 1, pointer: JSON.parse(text) as unknown });
      },
      async setHistory(text) {
        const j = (await currentDoc()) ?? { pointer: null };
        await putDoc({ ...j, v: 1, history: text });
      },
      staging: () => [],
    },
  };
}

export function describeObjectConformance(o: {
  name: string;
  timeoutMs?: number;
  /** 只跑适用集合的这个子集(见 `Harness.ids`;缺省全部)。 */
  ids?: readonly string[];
  /** 只给真平台接线(见 `Harness.redo`)。 */
  redo?: { faults(): number; log(line: string): void };
  lab(): Promise<Lab>;
}): void {
  describePublishConformance({
    name: o.name,
    strategy: 'base_bound',
    family: 'object',
    ...(o.timeoutMs === undefined ? {} : { timeoutMs: o.timeoutMs }),
    ...(o.ids === undefined ? {} : { ids: o.ids }),
    ...(o.redo === undefined ? {} : { redo: o.redo }),
    create: async (onReach) => benchOf(await seeded(), await o.lab(), onReach),
  });
}
