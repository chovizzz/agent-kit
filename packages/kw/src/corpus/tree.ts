/** 从固定提交出发、沿已校验的树对象解析白名单条目(CONTRACT §19.13):不读工作树、不读索引、不信任端口的路径归属。 */
import { KwError } from '../ports/errors.js';
import type { GitObjects } from './git-port.js';

export type TreeEntry = { mode: string; name: string; oid: string };
export type ResolvedFile = { path: string; oid: string };

export function parseCommitTree(bytes: Uint8Array): string {
  void bytes;
  throw new KwError('E_INTERNAL', { stub: true });
}

export function parseTree(bytes: Uint8Array): TreeEntry[] {
  void bytes;
  throw new KwError('E_INTERNAL', { stub: true });
}

export async function resolveWhitelist(git: GitObjects, commit: string): Promise<ResolvedFile[]> {
  void git;
  void commit;
  throw new KwError('E_INTERNAL', { stub: true });
}
