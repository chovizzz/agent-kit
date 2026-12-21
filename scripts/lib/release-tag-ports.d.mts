import type { GateResult } from './release-tag-core.mjs';

/** 真实端口全是同步实现(满足核心要求的 MaybePromise 形状) */
export interface SyncGitPort {
  resolveCommit(rev: string): string | undefined;
  isAncestorOfMain(sha: string): boolean;
  tagExists(tag: string): boolean;
  createTag(tag: string, sha: string): string;
  pushTag(tag: string, objectId: string): void;
  deleteLocalTag(tag: string, objectId: string): void;
}
export interface SyncWorktreePort {
  add(sha: string): string;
  remove(dir: string): void;
}
export interface SyncGatePort {
  run(input: { dir: string; tag: string; sha: string }): GateResult;
}

export interface ExecResult {
  status: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  error?: string | undefined;
}
export type Exec = (
  cmd: string,
  args: readonly string[],
  opts: { cwd: string; env: Record<string, string>; timeoutMs?: number; input?: string },
) => ExecResult;

export function scrubEnv(parentEnv: unknown): Record<string, string>;
export function gitEnv(parentEnv: unknown): Record<string, string>;
export const defaultExec: Exec;
export function createGitPort(opts: {
  repoRoot: string;
  env: Record<string, string>;
  exec?: Exec;
  sign?: boolean;
  pathExists?: (p: string) => boolean;
  /** 旧式 remote 登记项是否存在(lstat 语义:任何类型都算;只有 ENOENT 才是不存在,其它错误抛) */
  lstatExists?: (p: string) => boolean;
}): SyncGitPort;
export function createWorktreePort(opts: {
  repoRoot: string;
  env: Record<string, string>;
  exec?: Exec;
  makeTmp?: (prefix: string) => string;
  removeTmp?: (dir: string) => void;
}): SyncWorktreePort;
export function createGateRunner(opts: {
  env: Record<string, string>;
  exec?: Exec;
  makeTmp?: (prefix: string) => string;
  removeTmp?: (dir: string) => void;
  listTgz?: (dir: string) => string[];
  /** 检出核验(完整检出 + 闸脚本绑定 blob);缺省真实核验,返回 undefined = 通过,否则原因 */
  verifyTree?: (input: {
    dir: string;
    sha: string;
    exec: Exec;
    env: Record<string, string>;
  }) => string | undefined;
}): SyncGatePort;
/** git / worktree / gate 的真实端口;没有 acceptance */
export function createLocalPorts(opts: {
  repoRoot: string;
  parentEnv: unknown;
  /** 测试注入:三个端口共用的子进程执行器(缺省真实执行) */
  exec?: Exec;
  /** 测试注入:闸里的临时目录与 tgz 列表(缺省真实文件系统) */
  gateIo?: {
    makeTmp?: (prefix: string) => string;
    removeTmp?: (dir: string) => void;
    listTgz?: (dir: string) => string[];
    verifyTree?: (input: {
      dir: string;
      sha: string;
      exec: Exec;
      env: Record<string, string>;
    }) => string | undefined;
  };
}): {
  git: SyncGitPort;
  worktree: SyncWorktreePort;
  gate: SyncGatePort;
};
