export declare function withIsolatedGit<T>(
  options: { env?: NodeJS.ProcessEnv; tmpRoot?: string },
  use: (git: (args: readonly string[]) => string) => T,
): T;
export declare function remoteTagCommit(
  version: string,
  options?: { url?: string; env?: NodeJS.ProcessEnv; tmpRoot?: string },
): string | null;
