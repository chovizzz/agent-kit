import type { ReleaseTagPorts } from './release-tag-core.mjs';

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
  opts: { cwd: string; env: Record<string, string>; timeoutMs?: number },
) => ExecResult;

export function scrubEnv(parentEnv: unknown): Record<string, string>;
export function gitEnv(parentEnv: unknown): Record<string, string>;
export const defaultExec: Exec;
export function createGitPort(opts: {
  repoRoot: string;
  env: Record<string, string>;
  exec?: Exec;
  sign?: boolean;
}): ReleaseTagPorts['git'];
export function createWorktreePort(opts: {
  repoRoot: string;
  env: Record<string, string>;
  exec?: Exec;
  makeTmp?: (prefix: string) => string;
  removeTmp?: (dir: string) => void;
}): ReleaseTagPorts['worktree'];
export function createGateRunner(opts: {
  env: Record<string, string>;
  exec?: Exec;
  makeTmp?: (prefix: string) => string;
  removeTmp?: (dir: string) => void;
  listTgz?: (dir: string) => string[];
}): ReleaseTagPorts['gate'];
/** git / worktree / gate 的真实端口;没有 acceptance */
export function createLocalPorts(opts: {
  repoRoot: string;
  parentEnv: unknown;
}): Omit<ReleaseTagPorts, 'acceptance'>;
