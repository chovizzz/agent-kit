/**
 * KW6 6r2 RC12 在 `ssh-loopback` 上:清除端口(`remote/ssh-purge.ts`)经帧协议驱动真子进程里的远端助手(真 NodeFs 上的
 * `local` 实现,持存储锁写撤销记录、删除与列举)。远端公共编排、ssh 传输、远端助手都是真代码,只把「经 ssh 到达远端」
 * 换成本机子进程(同 `conformance.ssh-loopback`)。
 */
import { afterAll } from 'vitest';
import { createSshPurgePort } from '../../src/remote/ssh-purge.js';
import { createSshBackend, sshDestOf } from '../../src/remote/ssh-transport.js';
import type { SpawnPort } from '../../src/remote/ssh-transport.js';
import { rawStoreOps } from '../helpers/raw-store.mjs';
import { SSH_USER, initFiles } from '../helpers/ssh-bench.js';
import { LoopbackPool, loopbackBase } from '../helpers/ssh-loopback.js';
import { describePurge } from './purge.suite.js';

const pool = new LoopbackPool(2);
const base = loopbackBase();
const raw = rawStoreOps(base);
afterAll(() => pool.closeAll());

const after = (ms: number, fn: () => void): (() => void) => {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return () => clearTimeout(t);
};

/** ssh 自身失败(255:连接、指纹、认证)。 */
const unreachable: SpawnPort = () => ({
  write: () => undefined,
  end: () => undefined,
  kill: () => undefined,
  onData: () => undefined,
  // 进程已以 255 退出:登记的回调总会收到(不论登记早晚)
  onExit: (f) => queueMicrotask(() => f(255)),
});

describePurge({
  name: 'ssh-loopback',
  timeoutMs: 180_000,
  create: async () => {
    const parent = raw.mkdtemp('kw-purge-');
    const store = `${parent}/store`;
    raw.init(store, initFiles());
    const dest = sshDestOf({
      host: 'store.example.invalid',
      port: 22,
      user: SSH_USER,
      dir: `${base}/${store}`,
    });
    const open: Array<{ close(): void }> = [];
    const track = <T extends { close(): void }>(x: T): T => {
      open.push(x);
      return x;
    };
    return {
      kind: 'ssh',
      backend: () => track(createSshBackend({ dest, spawn: pool.spawn, env: {}, after })),
      port: () => track(createSshPurgePort({ dest, spawn: pool.spawn, env: {}, after })),
      unreachablePort: () => createSshPurgePort({ dest, spawn: unreachable, env: {}, after }),
      names: async () => raw.list(store),
      authState: async () => null,
      liveTokensSeeded: 0,
      stray: async () => raw.write(`${store}/stray.md`, '# stray\n', false),
      keep: ['owner', 'revoked'],
      close: async () => {
        for (const x of open.splice(0)) x.close();
        raw.rmtree(parent);
      },
    };
  },
});
