#!/usr/bin/env node
/** 真实进程装配:这是 src/ 里唯一读 process.env / process.argv 的文件(§14.2)。 */
import { homedir, hostname } from 'node:os';
import { randomBytes } from 'node:crypto';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCapturePort } from '../adapters/capture-spawn.js';
import { createFsWatchFactory } from '../adapters/fs-watch.js';
import { NodeFs } from '../fs/node-fs.js';
import { createWorktreeWatch } from '../leakscan/runner.js';
import { packageRootOf, resolveToolRepoRoot } from '../paths/guard.js';
import { WORKER_BUNDLE_DIR } from '../setup/worker-bundle.js';
import { errorLine, installCrashGuard } from './error-line.js';
import { runCli } from './main.js';

installCrashGuard({
  on: (event, fn) => process.on(event, fn),
  stderr: process.stderr,
  exit: (c) => process.exit(c),
});

const fs = new NodeFs();
const pkgRoot = packageRootOf(fileURLToPath(import.meta.url));
// 安装形态(包目录 realpath 含 node_modules 组件)= 包目录;检出形态 = 向上找 .git(CONTRACT §21.4)。realpath 失败 = 启动失败
const toolRepoRoot = await resolveToolRepoRoot(fs, pkgRoot).then(
  (r) => r.root,
  () => {
    process.stderr.write(errorLine({ code: 'E_INTERNAL', detail: { reason: 'tool_root' } }));
    process.exit(1);
  },
);
const selfFile = fileURLToPath(import.meta.url);
const uid = process.getuid?.() ?? 0;
const code = await runCli(process.argv.slice(2), {
  fs,
  clock: { now: () => new Date() },
  env: process.env,
  cwd: process.cwd(),
  homeDir: homedir(),
  uid,
  toolRepoRoot,
  fixtureRoot: join(pkgRoot, 'examples', 'synthetic'),
  workerBundleDir: join(pkgRoot, WORKER_BUNDLE_DIR),
  // 惰性取流:只有 `kw mcp` 才会访问 process.stdin
  get mcpIo() {
    return { input: process.stdin, write: (t: string) => void process.stdout.write(t) };
  },
  // 惰性取流:只有 `kw remote-store --stdio` 才会访问(stdout 是帧通道)
  get remoteStoreIo() {
    return {
      input: process.stdin,
      write: (b: Uint8Array) =>
        new Promise<void>((resolve, reject) =>
          process.stdout.write(b, (e) => (e ? reject(e) : resolve())),
        ),
    };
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
  // `kw leak-scan`:真实采集 / 见证 / 标识(助手入口与本文件同一种扩展名,同目录树)
  leakScan: {
    fs,
    ids: { next: () => randomBytes(16).toString('hex') },
    watch: createWorktreeWatch({ fs, factory: createFsWatchFactory() }),
    makeCapture: (verifyRoot) =>
      createCapturePort({
        fs,
        uid,
        helperPath: join(dirname(selfFile), '..', 'adapters', `capture-helper${extname(selfFile)}`),
        verifyRoot,
      }),
    node: process.execPath,
    probeEntry: join(dirname(selfFile), '..', 'adapters', `capture-probe${extname(selfFile)}`),
    childArgsPrefix: [...process.execArgv, selfFile],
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
