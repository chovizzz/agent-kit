#!/usr/bin/env node
/** 真实进程装配:这是 src/ 里唯一读 process.env / process.argv 的文件(§14.2)。 */
import { homedir, hostname } from 'node:os';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NodeFs } from '../fs/node-fs.js';
import { findToolRepoRoot } from '../paths/guard.js';
import { runCli } from './main.js';

const fs = new NodeFs();
const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const toolRepoRoot = await findToolRepoRoot(fs, pkgRoot);
const code = await runCli(process.argv.slice(2), {
  fs,
  clock: { now: () => new Date() },
  env: process.env,
  cwd: process.cwd(),
  homeDir: homedir(),
  uid: process.getuid?.() ?? 0,
  toolRepoRoot,
  fixtureRoot: join(pkgRoot, 'examples', 'synthetic'),
  // 惰性取流:只有 `kw mcp` 才会访问 process.stdin
  get mcpIo() {
    return { input: process.stdin, write: (t: string) => void process.stdout.write(t) };
  },
  stdout: (t) => void process.stdout.write(t),
  stderr: (t) => void process.stderr.write(t),
  proc: {
    pid: process.pid,
    host: hostname(),
    isPidAlive: (p) => {
      try {
        process.kill(p, 0);
        return true;
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === 'EPERM';
      }
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    newNonce: () => randomBytes(8).toString('hex'),
  },
  scheduler: {
    after: (ms, fn) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  },
});
process.exit(code);
