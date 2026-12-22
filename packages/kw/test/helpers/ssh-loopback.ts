/**
 * KW6 6a3 `ssh-loopback`:传输换成本机子进程跑同一个远端助手(§20.2)。ssh 参数照常由 `sshArgv` 构造并记录,
 * 子进程是 `node <child.mjs> <转译后的 src> <toolRepoRoot> remote-store --stdio`(带断网桩),入口函数与
 * `kw remote-store --stdio` 相同(`cli/remote-store.ts: runRemoteStoreMain`)。
 * 子进程预先启动几个(池):每个会话一个进程,预启动只为省掉 node 的启动等待,不改变会话语义。
 */
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REMOTE_COMMAND } from '../../src/remote/ssh-transport.js';
import type { SpawnPort, Spawned } from '../../src/remote/ssh-transport.js';
import { PKG_ROOT } from './deps.js';
import { spawnNodePiped, transpileClosure } from './real-process.js';

export const LOOPBACK_CHILD = join(PKG_ROOT, 'test', 'remote', 'child', 'remote-store-child.mjs');

let built: { src: string; root: string } | null = null;
/** 远端助手的转译闭包(只转一次)。`root` 当作远端 `kw` 的安装目录(toolRepoRoot)。 */
export function loopbackBuild(): { src: string; root: string } {
  if (built !== null) return built;
  const out = realpathSync(mkdtempSync(join(tmpdir(), 'kw-ssh-build-')));
  transpileClosure(out, 'cli/remote-store.ts');
  const src = transpileClosure(out, 'fs/node-fs.ts');
  built = { src, root: out };
  return built;
}

/** 远端目录的父目录(真路径;不在任何 git 树内)。 */
export function loopbackBase(): string {
  return realpathSync(tmpdir());
}

export class LoopbackPool {
  private ready: Spawned[] = [];
  private readonly live = new Set<Spawned>();
  /** 每次「连接」收到的完整 ssh 参数(断言用)。 */
  readonly argvSeen: string[][] = [];
  constructor(private readonly size = 4) {}

  private one(): Spawned {
    const b = loopbackBuild();
    const c = spawnNodePiped(LOOPBACK_CHILD, [b.src, b.root, ...REMOTE_COMMAND.slice(1)]);
    this.live.add(c);
    c.onExit(() => this.live.delete(c));
    return c;
  }

  readonly spawn: SpawnPort = (file, args) => {
    this.argvSeen.push([file, ...args]);
    // 回环只换「怎样到达远端」:ssh 参数必须以固定远端命令结尾(数据不进命令行)
    const tail = args.slice(-REMOTE_COMMAND.length);
    if (file !== 'ssh' || tail.join(' ') !== REMOTE_COMMAND.join(' '))
      throw new Error('loopback: unexpected ssh invocation');
    while (this.ready.length < this.size) this.ready.push(this.one());
    const c = this.ready.shift() as Spawned;
    this.ready.push(this.one());
    return c;
  };

  closeAll(): void {
    for (const c of [...this.ready, ...this.live]) c.kill();
    this.ready = [];
  }
}
