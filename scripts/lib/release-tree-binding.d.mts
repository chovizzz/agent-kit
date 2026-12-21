import type { Exec } from './release-tag-ports.mjs';

export const GATE_ENTRIES: readonly string[];
export const GATE_LIB_DIR: string;
/** undefined = 通过;否则一条拒绝原因。绝不抛 */
export function verifyWorktreeBinding(input: {
  dir: string;
  sha: string;
  exec: Exec;
  env: Record<string, string>;
}): string | undefined;
/** O_NOFOLLOW 打开后同 fd fstat 读字节;不是单链接普通文件即抛(仅供单测) */
export function readBound(abs: string): Buffer;
