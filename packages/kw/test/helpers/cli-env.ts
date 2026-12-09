import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CliHost } from '../../src/cli/host.js';
import { runCli } from '../../src/cli/main.js';
import { loadConfig } from '../../src/cli/status.js';
import type { ValidatedConfig } from '../../src/config/types.js';
import { createReleaseReader } from '../../src/publish/reader.js';
import type { ReleaseReader } from '../../src/publish/types.js';
import { PKG_ROOT } from './deps.js';
import { MemFs } from './mem-fs.js';

export const EXAMPLES_DIR = join(PKG_ROOT, 'examples', 'synthetic');
export const REPO = '/repo';
export const FIXTURE_ROOT = `${REPO}/examples/synthetic`;
export const HOME = '/home/u';
export const CONFIG = `${HOME}/.kw/demo/kw.yaml`;

/** examples/synthetic 的全部文件(含点文件):相对路径 -> 字节。 */
export function readExamples(dir = EXAMPLES_DIR, rel = ''): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const r = rel === '' ? e.name : `${rel}/${e.name}`;
    if (e.isDirectory()) for (const [k, v] of readExamples(dir, r)) out.set(k, v);
    else out.set(r, new Uint8Array(readFileSync(join(dir, r))));
  }
  return out;
}

export type CliEnv = {
  mem: MemFs;
  host: CliHost;
  out: string[];
  err: string[];
  run(argv: string[]): Promise<{ code: number; out: string; err: string }>;
  cfg(): Promise<ValidatedConfig>;
  reader(): Promise<ReleaseReader>;
};

/** 内存里的 CLI 宿主:examples 读进 MemFs;时钟固定在 2026-06-01(晚于语料里的生效日期)。 */
export function cliEnv(
  o: { host?: Partial<CliHost>; examples?: Map<string, Uint8Array> } = {},
): CliEnv {
  const mem = new MemFs(1000);
  mem.mkdirp(HOME, 0o755);
  mem.mkdirp(`${REPO}/.git`);
  for (const [rel, b] of o.examples ?? readExamples()) mem.writeFile(`${FIXTURE_ROOT}/${rel}`, b);
  const out: string[] = [];
  const err: string[] = [];
  let nonce = 0;
  const host: CliHost = {
    fs: mem,
    clock: { now: () => new Date('2026-06-01T08:00:00Z') },
    env: {},
    cwd: HOME,
    homeDir: HOME,
    uid: 1000,
    toolRepoRoot: REPO,
    fixtureRoot: FIXTURE_ROOT,
    stdout: (t) => void out.push(t),
    stderr: (t) => void err.push(t),
    proc: {
      pid: 4242,
      host: 'h',
      isPidAlive: () => true,
      sleep: () => Promise.resolve(),
      newNonce: () => `n${++nonce}`,
    },
    scheduler: {
      after: (ms, fn) => {
        const t = setTimeout(fn, ms);
        return () => clearTimeout(t);
      },
      sleep: () => Promise.resolve(),
    },
    ...o.host,
  };
  return {
    mem,
    host,
    out,
    err,
    async run(argv) {
      out.length = 0;
      err.length = 0;
      const code = await runCli(argv, host);
      return { code, out: out.join(''), err: err.join('') };
    },
    cfg: () => loadConfig(host, CONFIG),
    async reader() {
      const cfg = await loadConfig(host, CONFIG);
      return createReleaseReader({
        fs: host.fs,
        root: cfg.storage.local.root,
        clock: host.clock,
        host: 'h',
        pid: 4242,
        newNonce: host.proc.newNonce,
        timer: { every: () => () => undefined },
      });
    },
  };
}
