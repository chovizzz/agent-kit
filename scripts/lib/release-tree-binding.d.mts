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
