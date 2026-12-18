import { chmodSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createCapturePort,
  DEFAULT_CAPTURE_LIMITS,
  type CaptureLimits,
  type SpawnFn,
} from '../../src/adapters/capture-spawn.js';
import { NodeFs } from '../../src/fs/node-fs.js';
import { EntryQuota } from '../../src/leakscan/entries.js';
import { enumerateIndependent } from '../../src/leakscan/enumerate.js';
import { makeCaptureRootVerifier } from '../../src/leakscan/capture-map.js';
import { PathGuard } from '../../src/paths/guard.js';
import type { CapturePort, LaunchRequest } from '../../src/ports/capture.js';
import { PKG_ROOT } from '../helpers/deps.js';
import { spawnNodeForCapture, tmpRoot, transpileClosure } from '../helpers/real-process.js';

/** 真实文件系统上的采集世界:控制目录 / 捕获根 / 数据面 / 工具仓库(含 .git 与被忽略文件)互不相交。 */
export type CapWorld = {
  readonly tmp: string;
  readonly control: string;
  readonly cap: string;
  readonly data: string;
  readonly store: string;
  readonly out: string;
  /** 工具仓库树根 = 工作树。 */
  readonly repo: string;
  /** 子进程 cwd。 */
  readonly work: string;
  /** 转译后的助手入口(.js)。 */
  readonly helperPath: string;
  readonly fs: NodeFs;
  readonly guard: PathGuard;
  readonly uid: number;
};

export const CHILD_SCRIPT = join(PKG_ROOT, 'test', 'leak', 'child', 'capture-child.mjs');

export function makeCapWorld(): CapWorld {
  const tmp = realpathSync(tmpRoot('kwcap-'));
  const dir = (n: string): string => {
    const p = join(tmp, n);
    mkdirSync(p, { mode: 0o700 });
    chmodSync(p, 0o700);
    return p;
  };
  const control = dir('control');
  const cap = dir('cap');
  const data = dir('data');
  const store = dir('store');
  const out = dir('out');
  const repo = dir('repo');
  const work = dir('work');
  mkdirSync(join(repo, '.git'));
  writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/x\n');
  writeFileSync(join(repo, 'tracked.txt'), 'tracked content\n');
  writeFileSync(join(repo, '.gitignore'), 'ignored.txt\n');
  writeFileSync(join(repo, 'ignored.txt'), 'ignored content\n');
  const helperPath = join(
    transpileClosure(join(tmp, 'h'), 'adapters/capture-helper.ts'),
    'adapters',
    'capture-helper.js',
  );
  const fs = new NodeFs();
  const uid = process.getuid?.() ?? -1;
  const guard = new PathGuard({ fs, uid, toolRepoRoot: repo, allowInsideGit: false });
  return { tmp, control, cap, data, store, out, repo, work, helperPath, fs, guard, uid };
}

export const dropCapWorld = (w: CapWorld): void => rmSync(w.tmp, { recursive: true, force: true });

/** 对 spawn 的旁路记录(只在测试里):助手启动参数、助手 stdout 的报告行原文、启动次数。 */
export type SpawnTap = {
  calls: Array<{ file: string; args: string[]; envKeys: string[] }>;
  reports: string[];
};
export const newTap = (): SpawnTap => ({ calls: [], reports: [] });

/** 真助手 spawn,外加旁路记录与「启动前」钩子(用来模拟预检之后、助手 chdir 之前的替换)。 */
export function tappedSpawn(tap: SpawnTap, before?: () => void): SpawnFn {
  return ((file: string, args: readonly string[], options: { env?: Record<string, string> }) => {
    tap.calls.push({ file, args: [...args], envKeys: Object.keys(options.env ?? {}) });
    before?.();
    const child = (
      spawnNodeForCapture as unknown as (
        f: string,
        a: readonly string[],
        o: object,
      ) => {
        stdout: { on(ev: 'data', cb: (b: Buffer) => void): void } | null;
      }
    )(file, args, options);
    child.stdout?.on('data', (b: Buffer) => tap.reports.push(b.toString('utf8')));
    return child;
  }) as unknown as SpawnFn;
}

export const FAST_LIMITS: CaptureLimits = {
  ...DEFAULT_CAPTURE_LIMITS,
  group_wait_ms: 3000,
  kill_wait_ms: 5000,
  helper_abort_wait_ms: 20000,
};

export type PortOpts = {
  tap?: SpawnTap;
  before?: () => void;
  limits?: Partial<CaptureLimits>;
  random?: () => string;
  probe?: (pgid: number) => boolean;
  schedule?: (ms: number, fn: () => void) => () => void;
};

/** 真实适配器 + 真实核验器(`NodeFs` / `PathGuard`)+ 真助手。 */
export function portOf(w: CapWorld, o: PortOpts = {}): CapturePort {
  const verifyRoot = makeCaptureRootVerifier({
    fs: w.fs,
    guard: w.guard,
    uid: w.uid,
    control_root: w.control,
    surface_roots: [
      { channel_id: 'data_dir', root: w.data },
      { channel_id: 'storage_root', root: w.store },
      { channel_id: 'external_out', root: w.out },
      { channel_id: 'tool_worktree', root: w.repo },
    ],
  });
  return createCapturePort({
    fs: w.fs,
    spawn: tappedSpawn(o.tap ?? newTap(), o.before),
    uid: w.uid,
    helperPath: w.helperPath,
    verifyRoot,
    limits: { ...FAST_LIMITS, ...(o.limits ?? {}) },
    ...(o.random === undefined ? {} : { randomHex32: o.random }),
    ...(o.probe === undefined ? {} : { groupProbe: o.probe }),
    ...(o.schedule === undefined ? {} : { schedule: o.schedule }),
  });
}

/** 子进程的行为(JSON 经 argv 传给 `capture-child.mjs`)。 */
export type ChildMode = {
  flag?: string;
  stdout?: string;
  stderr?: string;
  echoEnv?: string;
  /** 环境变量名 -> 写入该目录里 `note.txt` 的内容。 */
  dirs?: Record<string, string>;
  worktree?: { dir: string; mode: 'append' | 'add' | 'rewrite'; mtime?: number };
  grandchild?: { ms: number; text: string };
  hang?: boolean;
  exit?: number;
};

export const DIR_ENV_NAMES = [
  'KW_CAPTURE_LOGS',
  'KW_CAPTURE_ERROR_OUTPUT',
  'KW_CAPTURE_BATCH_ARTIFACTS',
  'KW_CAPTURE_PR_DRAFT',
] as const;

export function reqOf(
  w: CapWorld,
  run_id: string,
  mode: ChildMode = {},
  o: { env?: Record<string, string>; signal?: AbortSignal; capture_root?: string } = {},
): LaunchRequest {
  return {
    run_id,
    capture_root: o.capture_root ?? w.cap,
    tool_repo_root: w.repo,
    child: {
      file: process.execPath,
      args: [CHILD_SCRIPT, JSON.stringify(mode)],
      cwd: w.work,
      env: o.env ?? {},
    },
    signal: o.signal ?? new AbortController().signal,
  };
}

export const readText = (p: string): string => readFileSync(p, 'utf8');

/** 目录树指纹(独立枚举;文件含大小与 mtime,目录只含名字与类型):用来断言「零新增 / 零改动」,含被忽略的文件。 */
export async function fingerprint(w: CapWorld, root: string): Promise<string> {
  const es = await enumerateIndependent(w.fs, root, '', new EntryQuota(100_000));
  return JSON.stringify(
    es.map((e) =>
      e.kind === 'dir'
        ? [e.rel.toString('utf8'), 'dir']
        : [e.rel.toString('utf8'), e.kind, e.size, e.mtimeNs.toString()],
    ),
  );
}

/** 私有目录(0700,不受 umask 影响)。 */
export function mkPrivate(p: string): string {
  mkdirSync(p, { recursive: true, mode: 0o700 });
  chmodSync(p, 0o700);
  return p;
}
