/** `REALCORPUS.lock.json`(CONTRACT §19.4 / §19.13)。 */
import { KwError } from '../ports/errors.js';

export type RealCorpusLock = {
  kw_realcorpus_lock: 1;
  repo_kind: 'public_git_commit';
  repo_id: string;
  commit_sha: string;
  category: string;
  whitelist: { include: string[]; exclude: string[]; named_by: string; named_on: string };
  files: Array<{ path: string; sha256: string }>;
  file_count: number;
  total_bytes: number;
};

export type LockInput = {
  repoId: string;
  commitSha: string;
  category: string;
  namedBy: string;
  namedOn: string;
  files: ReadonlyArray<{ path: string; bytes: Uint8Array }>;
};

export type EncodedLock = {
  lock: RealCorpusLock;
  lockBytes: Uint8Array;
  lockSha256: string;
  digestFile: string;
};

export const LOCK_FILE_NAME = 'REALCORPUS.lock.json';
export const DIGEST_FILE_NAME = 'REALCORPUS.lock.sha256';

export function encodeLock(i: LockInput): EncodedLock {
  void i;
  throw new KwError('E_INTERNAL', { stub: true });
}

export function parseLock(bytes: Uint8Array, pin: string): RealCorpusLock {
  void bytes;
  void pin;
  throw new KwError('E_INTERNAL', { stub: true });
}
