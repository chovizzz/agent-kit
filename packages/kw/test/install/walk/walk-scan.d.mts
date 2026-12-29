export declare function countNeedles(bytes: Uint8Array, needles: readonly string[]): number;
export declare function withDerivedNeedles(
  needles: readonly string[],
  adminValue: string | undefined,
): string[];
export declare function countInTree(
  root: string,
  needles: readonly string[],
): { files: number; hits: number };
export declare function newFileProblems(
  paths: readonly string[],
  allow: readonly string[],
  ignore?: readonly string[],
): string[];
export declare const REMOTE_TOP: readonly string[];
export declare function remoteLayoutProblems(names: readonly string[]): string[];
export declare function changedSince(
  root: string,
  markNs: bigint,
  exclude?: readonly string[],
): string[];
export declare function claudeArgvProblems(argv: readonly string[], cfg: string): string[];
export declare const PURGED_TOP: readonly string[];
export declare function purgedLayoutProblems(names: readonly string[]): string[];
export declare function revokeProblems(
  id: string,
  rc: number,
  out: string,
  err: string,
  known?: { deleted?: number; revokedAt?: string },
): string[];
