import type { ExecFileSyncOptions } from 'node:child_process';

export type GitExec = (
  file: string,
  args: string[],
  options: ExecFileSyncOptions,
) => Buffer | string;
export declare function withIsolatedGit<T>(
  options: { env?: NodeJS.ProcessEnv; tmpRoot?: string; exec?: GitExec },
  use: (git: (args: readonly string[]) => string) => T,
): T;
export declare function remoteTagCommit(
  version: string,
  options?: { url?: string; env?: NodeJS.ProcessEnv; tmpRoot?: string; exec?: GitExec },
): string | null;
