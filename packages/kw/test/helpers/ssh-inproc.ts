/**
 * KW6 6a3 单元用例用的进程内「远端」:`SpawnPort` 的替身把字节直接接到同进程里的 `serveRemoteStore`(远端用一份独立的
 * MemFs 当文件系统)。协议、会话、远端自校验都是真代码;只省掉子进程与 ssh。真子进程见 `ssh-loopback.ts`。
 */
import type { FsPort } from '../../src/ports/fs.js';
import { serveRemoteStore } from '../../src/remote/server.js';
import type { RemoteStoreDeps, ServeEnd } from '../../src/remote/server.js';
import type { SpawnPort, Spawned } from '../../src/remote/ssh-transport.js';
import { ALLOC_INITIAL, READY_RECORD, REMOTE_FILES, ownerRecord } from '../../src/remote/server.js';
import { MemFs } from './mem-fs.js';

/** 字节通道:push 进、async 迭代出;close 结束。 */
export function channel(): {
  push(b: Uint8Array): void;
  close(): void;
  iter: AsyncIterable<Uint8Array>;
} {
  const q: Uint8Array[] = [];
  let closed = false;
  let wake: (() => void) | null = null;
  const poke = (): void => {
    const w = wake;
    wake = null;
    w?.();
  };
  return {
    push(b) {
      if (closed) return;
      q.push(b.slice());
      poke();
    },
    close() {
      closed = true;
      poke();
    },
    iter: {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          const b = q.shift();
          if (b !== undefined) {
            yield b;
            continue;
          }
          if (closed) return;
          await new Promise<void>((r) => (wake = r));
        }
      },
    },
  };
}

export const REMOTE_UID = 1000;
export const REMOTE_PARENT = '/srv/kw';
export const REMOTE_DIR = `${REMOTE_PARENT}/demo`;
export const REMOTE_TOOL = '/opt/kw';

export const after = (ms: number, fn: () => void): (() => void) => {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return () => clearTimeout(t);
};

/** 远端机器:一份 MemFs(父目录 0700 已建好),工具目录在别处。 */
export function remoteMachine(): MemFs {
  const fs = new MemFs(REMOTE_UID);
  fs.mkdirp('/srv', 0o755);
  fs.mkdirp(REMOTE_PARENT, 0o700);
  fs.mkdirp(REMOTE_TOOL, 0o755);
  return fs;
}

/** 按 setup 的字节初始化远端目录(夹具)。 */
export function initMem(
  fs: MemFs,
  dir = REMOTE_DIR,
  project = 'demo',
  corpus: 'fixture' | 'real' = 'fixture',
): void {
  fs.mkdirp(dir, 0o700);
  fs.writeFile(`${dir}/${REMOTE_FILES.owner}`, ownerRecord(project, corpus), 0o600);
  fs.writeFile(`${dir}/${REMOTE_FILES.alloc}`, ALLOC_INITIAL, 0o600);
  fs.writeFile(`${dir}/${REMOTE_FILES.ready}`, READY_RECORD, 0o600);
}

/** 远端临时文件名的随机部分:跨会话不重复(生产是随机数;每会话从 0 起会撞上崩溃留下的同名临时文件)。 */
let nonceSeq = 0;

export function remoteDeps(fs: FsPort, over: Partial<RemoteStoreDeps> = {}): RemoteStoreDeps {
  return {
    fs,
    uid: REMOTE_UID,
    toolRepoRoot: REMOTE_TOOL,
    clock: { now: () => new Date('2026-06-01T08:00:00Z') },
    host: 'remote',
    pid: 900,
    isPidAlive: () => false,
    sleep: async () => undefined,
    newNonce: () => `r${nonceSeq++}`,
    after,
    ...over,
  };
}

/**
 * 进程内 spawn:每次「连接」起一个 serveRemoteStore 会话。`exitCode` 可模拟 ssh 自身失败(不起会话,直接以该码退出)。
 */
export function inprocSpawn(
  deps: () => RemoteStoreDeps,
  o: { exitCode?: () => number | null } = {},
): { spawn: SpawnPort; ends: ServeEnd[]; argv: string[][]; sessions: number } {
  const ends: ServeEnd[] = [];
  const argv: string[][] = [];
  const self = {
    ends,
    argv,
    sessions: 0,
    spawn: ((file, args) => {
      argv.push([file, ...args]);
      const input = channel();
      let dataCb: ((b: Uint8Array) => void) | null = null;
      const pendingData: Uint8Array[] = [];
      const exitCbs: Array<(c: number | null) => void> = [];
      let exited: number | null | undefined;
      const exit = (c: number | null): void => {
        if (exited !== undefined) return;
        exited = c;
        input.close();
        for (const cb of exitCbs) cb(c);
      };
      const forced = o.exitCode?.();
      const p: Spawned = {
        write: (b) => input.push(b),
        end: () => input.close(),
        kill: () => exit(null),
        onData: (cb) => {
          dataCb = cb;
          for (const b of pendingData.splice(0)) cb(b);
        },
        onExit: (cb) => {
          if (exited !== undefined) queueMicrotask(() => cb(exited as number | null));
          else exitCbs.push(cb);
        },
      };
      if (forced !== undefined && forced !== null) {
        queueMicrotask(() => exit(forced));
        return p;
      }
      self.sessions++;
      void serveRemoteStore(
        {
          input: input.iter,
          write: async (b) => {
            if (exited !== undefined) throw new Error('closed');
            if (dataCb === null) pendingData.push(b.slice());
            else dataCb(b.slice());
          },
        },
        deps(),
      ).then((end) => {
        ends.push(end);
        exit(end.kind === 'closed' ? 0 : 3);
      });
      return p;
    }) as SpawnPort,
  };
  return self;
}
