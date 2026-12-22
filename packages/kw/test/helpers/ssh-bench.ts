/**
 * KW6 6a3 ssh harness 的公共部分(`ssh-loopback` 与 `ssh-sshd` 共用):被测业务实现 = 远端公共编排 + ssh 传输
 * (`remote/ssh-transport.ts`)+ 远端助手(`remote/server.ts`,在真子进程 / 真 sshd 后面跑 `local` 实现)。
 * 两个 harness 只在「怎样启动远端助手」与「远端目录在本机的路径」上不同。注入靠包装端口(同 remote-mem):
 * 提交请求丢失 / 响应丢失 / 迟到生效、上传第 k 个对象、拉取与分配的命名点;「杀进程」= 结束本进程的 ssh 会话。
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { createRemoteAllocators } from '../../src/alloc/remote.js';
import { acquireOwnedLock } from '../../src/lock/owned-lock.js';
import type { Approval } from '../../src/config/types.js';
import type { FsPort } from '../../src/ports/fs.js';
import type { RemoteBackend, RemoteHead, RemotePublishTarget } from '../../src/ports/remote.js';
import { createReleaseReader } from '../../src/publish/reader.js';
import { createRemotePublisher, remotePull } from '../../src/remote/orchestrate.js';
import type { RemoteGateCfg } from '../../src/remote/orchestrate.js';
import { createMirrorReader, createSourceReader } from '../../src/remote/pull.js';
import type { PullPoint } from '../../src/remote/pull.js';
import { ALLOC_INITIAL, READY_RECORD, REMOTE_FILES, ownerRecord } from '../../src/remote/server.js';
import { createSshBackend, sshDestOf, sshEndpointOf } from '../../src/remote/ssh-transport.js';
import type { SpawnPort, SshDest, SshDiag, SshTrustFiles } from '../../src/remote/ssh-transport.js';
import { canonicalJson } from '../../src/util/hash.js';
import type {
  AllocBench,
  Bench,
  MirrorBench,
  Proc,
  ProcOpts,
  RemoteBench,
  Row,
} from '../publish/conformance.js';
import type { Point } from '../publish/conformance.frozen.js';
import { MemFs } from './mem-fs.js';
import type { PubEnv } from './pub-env.js';
import { MemCrash } from './remote-mem.js';

export const SSH_USER = 'kwpub';

/** 远端目录:本机可直接读写的路径(原始存储断言用)与远端助手看到的路径(配置里的 `storage.ssh.dir`)。 */
export type RemoteDir = { local: string; remote: string };

export type SshHarnessEnv = {
  spawn: SpawnPort;
  trust?: SshTrustFiles;
  host: string;
  port: number;
  /** 新建一个空的远端父目录下的存放目录位置(目录本身不建)。 */
  newDir(): RemoteDir;
  /**
   * `retarget` 用的另一个目的地:须仍到达**同一个**存放目录(远端照常可读),只是目标身份不同。
   * 不真解析主机名的 harness(回环)可换主机名;真 sshd 换成同一目录的另一个挂载路径(换主机名会连不上,
   * 拒绝就来自连接失败而不是目标身份核对)。
   */
  retarget(cur: { host: string; remote: string }): { host: string; remote: string };
};

/** 按 setup 的固定次序与字节写好归属、分配记录与 ready(夹具;与 `setup ssh` 写的字节相同)。 */
export function initRemoteDir(
  local: string,
  project = 'demo',
  corpus: 'fixture' | 'real' = 'fixture',
) {
  mkdirSync(local, { mode: 0o700 });
  chmodSync(local, 0o700);
  writeFileSync(join(local, REMOTE_FILES.owner), ownerRecord(project, corpus), { mode: 0o600 });
  writeFileSync(join(local, REMOTE_FILES.alloc), ALLOC_INITIAL, { mode: 0o600 });
  writeFileSync(join(local, REMOTE_FILES.ready), READY_RECORD, { mode: 0o600 });
}

/** 一个 mkdtemp 出来的父目录下的存放目录(父目录 0700,本身不建)。 */
export function tempDirFactory(base: string, remoteBase: string): () => RemoteDir {
  return () => {
    const parent = mkdtempSync(join(base, 'kw-ssh-'));
    chmodSync(parent, 0o700);
    const name = parent.slice(base.length + 1);
    return { local: join(parent, 'store'), remote: `${remoteBase}/${name}/store` };
  };
}

export function sshApproval(dest: SshDest, over: Record<string, unknown> = {}): Approval {
  return {
    id: 'st-1',
    purpose: 'storage',
    adapter: 'ssh',
    endpoint: sshEndpointOf(dest),
    account: dest.user,
    categories: ['docs'],
    expires_at: '2026-07-01T00:00:00Z',
    approved_by: 'owner',
    approved_on: '2026-05-01',
    ...over,
  } as Approval;
}

const after = (ms: number, fn: () => void): (() => void) => {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return () => clearTimeout(t);
};

function rawRows(local: string): Row[] {
  const p = join(local, 'journal.jsonl');
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8')
    .split('\n')
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as Row & { t: string })
    .filter((r) => r.t === 'done')
    .map((r) => ({
      release_id: r.release_id,
      generation: r.generation,
      revision: r.revision,
      release_sha256: r.release_sha256,
      commit_seq: r.commit_seq,
    }));
}

function walk(dir: string, rel = ''): string[] {
  const here = rel === '' ? dir : join(dir, rel);
  return readdirSync(here).flatMap((n) => {
    const r = rel === '' ? n : `${rel}/${n}`;
    return statSync(join(dir, r)).isDirectory() ? walk(dir, r) : [r];
  });
}

/** 让被只读封存的路径可写(原始存储篡改用):沿路径各级加 u+w。 */
function makeWritable(local: string, path: string): void {
  let cur = local;
  for (const seg of path.split('/')) {
    if (existsSync(cur)) chmodSync(cur, statSync(cur).mode | 0o200);
    cur = join(cur, seg);
  }
  if (existsSync(cur)) chmodSync(cur, statSync(cur).mode | 0o200);
}

type Live = { kill(): void; close(): void };

/** 删除一个测试目录树(版本目录被只读封存:先逐级加 u+rwx)。 */
export function removeTreeForce(dir: string): void {
  if (!existsSync(dir)) return;
  const fix = (p: string): void => {
    const st = statSync(p);
    if (st.isDirectory()) {
      chmodSync(p, 0o700);
      for (const n of readdirSync(p)) fix(join(p, n));
    }
  };
  fix(dir);
  rmSync(dir, { recursive: true, force: true });
}

/**
 * 一个 bench。`opened` 收集本 bench 建过的后端(下一次 create 时关闭,不留远端进程)。
 */
export function sshBenchOf(
  e: PubEnv,
  onReach: (p: Point) => void,
  env: SshHarnessEnv,
  opened: Live[],
): Bench {
  const where = env.newDir();
  initRemoteDir(where.local);
  // 目录随 bench 关闭一并删除(调用方按逆序关闭:先关会话,最后删目录)
  const parent = where.local.slice(0, where.local.lastIndexOf('/'));
  opened.push({ kill: () => undefined, close: () => removeTreeForce(parent) });
  let host = env.host;
  let remoteDir = where.remote;
  const destOf = (): SshDest => sshDestOf({ host, port: env.port, user: SSH_USER, dir: remoteDir });
  let nowMs = Date.parse('2026-06-01T08:00:00Z');
  const clock = { now: () => new Date(nowMs) };
  const cfg: RemoteGateCfg & { approvals: Approval[] } = {
    project: { name: 'demo', corpus: 'fixture' },
    allowCategories: ['docs'],
    approvals: [sshApproval(destOf())],
    approvalId: 'st-1',
  };
  const gate = { openBackends: ['local', 'ssh'] as const, cfg, clock };
  const backendOf = (o: { onPut?: (k: number) => Promise<void> } = {}) => {
    const b = createSshBackend({
      dest: destOf(),
      spawn: env.spawn,
      env: {},
      after,
      ...(env.trust === undefined ? {} : { trust: env.trust }),
      ...(o.onPut === undefined ? {} : { onPut: o.onPut }),
    });
    opened.push(b);
    return b;
  };
  /** 进程死后一切端口调用抛 MemCrash(与 remote-mem 同一语义)。 */
  const guard = (b: RemoteBackend<SshDiag>, alive: () => boolean): RemoteBackend<SshDiag> => {
    const live = (): void => {
      if (!alive()) throw new MemCrash();
    };
    const wrap = <T extends object>(o: T): T =>
      new Proxy(o, {
        get(t, k, r) {
          const v = Reflect.get(t, k, r) as unknown;
          if (typeof v !== 'function') return v;
          return (...a: unknown[]) => {
            live();
            return (v as (...x: unknown[]) => unknown).apply(t, a);
          };
        },
      });
    return {
      ...b,
      source: wrap(b.source),
      init: wrap(b.init),
      alloc: wrap(b.alloc),
      target: { ...wrap(b.target), targetId: b.target.targetId, pointer: wrap(b.target.pointer) },
    };
  };

  function proc(o: ProcOpts): Proc {
    const facts: string[] = [];
    const reached = new Set<Point>();
    let ran = false;
    let dead = false;
    let raw: ReturnType<typeof backendOf> | null = null;
    const die = (): void => {
      dead = true;
      raw?.kill();
    };
    const reach = async (p: Point): Promise<void> => {
      reached.add(p);
      if (o.crash?.point === p || (o.at?.point === p && !ran)) onReach(p);
      if (o.crash?.point === p) {
        die();
        if (p !== 'after_commit') throw new MemCrash();
      }
      if (o.at?.point === p && !ran) {
        ran = true;
        await o.at.run();
      }
    };
    raw = backendOf({
      async onPut(k) {
        if (o.crash?.point === 'mid_upload' && k === (o.crash.k ?? 1)) {
          reached.add('mid_upload');
          onReach('mid_upload');
          die();
          throw new MemCrash();
        }
        if (o.at?.point === 'mid_upload' && k === (o.at.k ?? 1)) await reach('mid_upload');
      },
    });
    const inner = guard(raw, () => !dead);
    const it = inner.target;
    let commits = 0;
    let pending: (() => Promise<void>) | null = null;
    const target: RemotePublishTarget<SshDiag> = {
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
            // FM12:远端助手随之退出(会话断开);之后的读取走新会话
            if (o.exitHelper === true) raw?.kill();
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
    const backend: RemoteBackend<SshDiag> = { ...inner, target };
    const pub = createRemotePublisher({ ...gate, backend, fs: e.mem, budget: e.budget });
    const self: Proc = {
      facts,
      reached,
      async publish(s) {
        const cur = join(where.local, 'current');
        const last = existsSync(cur) ? (JSON.parse(readFileSync(cur, 'utf8')) as Row) : null;
        const base =
          last === null
            ? null
            : {
                release_id: last.release_id,
                generation: last.generation,
                revision: last.revision,
                release_sha256: last.release_sha256,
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

  // 读者与镜像共用的只读会话(每次 open 现读头)
  let readerBackend: ReturnType<typeof backendOf> | null = null;
  const reading = (): ReturnType<typeof backendOf> => (readerBackend ??= backendOf());

  const mirrors = new Map<string, MirrorBench>();
  const mirrorOf = (name: string): MirrorBench => {
    const hit = mirrors.get(name);
    if (hit) return hit;
    const fs = new MemFs();
    const root = `/m/${name}/store`;
    const stateDir = `/m/${name}/data/state`;
    let n = 0;
    const lockEnv = {
      clock,
      host: 'h',
      pid: 700,
      isPidAlive: () => true,
      sleep: async () => undefined,
      newNonce: () => `${name}n${n++}`,
      lockTimeoutMs: 50,
    };
    const mirror = { ...lockEnv, fs: fs as FsPort, root };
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
        const b = backendOf();
        return remotePull({
          ...gate,
          backend: guard(b, () => !dead),
          pull: { mirror, stateDir, lock: lockEnv, hook },
        });
      },
      reader: () =>
        createMirrorReader({
          inner: createReleaseReader({
            ...lockEnv,
            fs,
            root,
            timer: { every: () => () => undefined },
          }),
          fs,
          stateDir,
          mirror,
          targetId: sshEndpointOf(destOf()),
        }),
      localPointer() {
        const p = `${root}/current`;
        return fs.exists(p)
          ? (JSON.parse(fs.readText(p)) as { release_id: string }).release_id
          : null;
      },
      async holdLock() {
        const h = await acquireOwnedLock({
          ...lockEnv,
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
    const src = backendOf();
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
      // 最新一条的摘要换掉而序号不变:指针与 journal 的 intent / done 同改(结构仍自洽)
      const forged = 'f'.repeat(64);
      const cur = join(where.local, 'current');
      const p = JSON.parse(readFileSync(cur, 'utf8')) as Row & { v: 1 };
      const old = p.release_sha256;
      writeFileSync(cur, canonicalJson({ ...p, release_sha256: forged }) + '\n');
      const jp = join(where.local, 'journal.jsonl');
      const lines = readFileSync(jp, 'utf8').split('\n');
      const fixed = lines.map((l) => {
        if (l === '') return l;
        const r = JSON.parse(l) as Row & { t: string };
        return r.commit_seq === p.commit_seq && r.release_sha256 === old
          ? canonicalJson({ ...r, release_sha256: forged })
          : l;
      });
      writeFileSync(jp, fixed.join('\n'));
    },
    retarget() {
      // 换一个仍到达同一存放目录的目的地(目标身份随之改变);审批同步改到新目的地,
      // 确保拒绝来自目标身份核对,而不是审批或连接
      const next = env.retarget({ host, remote: remoteDir });
      if (next.host === host && next.remote === remoteDir)
        throw new Error('ssh-bench: retarget must change the destination');
      host = next.host;
      remoteDir = next.remote;
      cfg.approvals = [sshApproval(destOf())];
    },
  };

  return {
    proc,
    reader: () => createSourceReader(reading().source),
    remote,
    raw: {
      pointer: () => {
        const p = join(where.local, 'current');
        return existsSync(p) ? readFileSync(p, 'utf8') : null;
      },
      history: () => rawRows(where.local),
      files(id) {
        const dir = join(where.local, 'releases', id);
        if (!existsSync(dir)) return null;
        return Object.fromEntries(
          walk(dir)
            .sort()
            .map((p) => [p, readFileSync(join(dir, p), 'utf8')]),
        );
      },
      write(id, path, text) {
        makeWritable(join(where.local, 'releases'), `${id}/${path}`);
        const p = join(where.local, 'releases', id, path);
        writeFileSync(p, text);
      },
      remove(id, path) {
        makeWritable(join(where.local, 'releases'), `${id}/${path}`);
        rmSync(join(where.local, 'releases', id, path), { recursive: true, force: true });
      },
      setPointer(text) {
        const p = join(where.local, 'current');
        if (text === null) rmSync(p, { force: true });
        else writeFileSync(p, text);
      },
      setHistory: (text) => writeFileSync(join(where.local, 'journal.jsonl'), text),
      staging: () => readdirSync(where.local).filter((n) => n.startsWith('.tmp-')),
    },
  };
}
