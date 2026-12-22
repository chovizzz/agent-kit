// ssh-loopback 的远端助手子进程:与 `kw remote-store --stdio` 同一入口函数(runRemoteStoreMain),
// 真 NodeFs、真进程身份;标准输入输出即帧通道。argv: <转译后的 src 目录> <toolRepoRoot> remote-store --stdio
// 一次性容器(ssh-sshd)里也用它作 `kw` 的实现(见 test/sshd/)。
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
const [srcDir, toolRepoRoot, cmd, ...rest] = process.argv.slice(2);
const { NodeFs } = await import(`${srcDir}/fs/node-fs.js`);
const { runRemoteStoreMain } = await import(`${srcDir}/cli/remote-store.js`);
if (cmd !== 'remote-store') process.exit(2);
const code = await runRemoteStoreMain(rest, {
  io: {
    input: process.stdin,
    write: (b) =>
      new Promise((resolve, reject) => process.stdout.write(b, (e) => (e ? reject(e) : resolve()))),
  },
  fs: new NodeFs(),
  uid: process.getuid(),
  toolRepoRoot,
  clock: { now: () => new Date() },
  host: hostname(),
  pid: process.pid,
  isPidAlive: (p) => {
    try {
      process.kill(p, 0);
      return true;
    } catch (e) {
      return e.code === 'EPERM';
    }
  },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  newNonce: () => randomBytes(8).toString('hex'),
  after: (ms, fn) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return () => clearTimeout(t);
  },
});
process.exit(code);
