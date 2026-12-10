import { KwError } from '../../src/ports/errors.js';
import type { StoreState } from '../../src/publish/state.js';
import type { JournalRow, Pointer } from '../../src/publish/types.js';

export const SHA_A = 'a'.repeat(64);
export const SHA_B = 'b'.repeat(64);

export const row = (
  t: JournalRow['t'],
  seq: number,
  id: string,
  g: number,
  r: number,
  sha = SHA_A,
): JournalRow => ({
  t,
  commit_seq: seq,
  release_id: id,
  generation: g,
  revision: r,
  release_sha256: sha,
});
export const ptr = (seq: number, id: string, g: number, r: number, sha = SHA_A): Pointer => ({
  v: 1,
  release_id: id,
  generation: g,
  revision: r,
  release_sha256: sha,
  commit_seq: seq,
});
export const stateOf = (o: Partial<StoreState>): StoreState => ({
  pointer: null,
  journal: { rows: [], torn: '', goodBytes: 0, exists: true },
  lastDone: null,
  pending: null,
  hwm: null,
  pointerRelease: null,
  ...o,
});
export function reasonOf(f: () => void): string {
  try {
    f();
  } catch (e) {
    if (e instanceof KwError) return `${e.code}:${String(e.detail['reason'])}`;
    throw e;
  }
  return 'NO_ERROR';
}
