/** 导出目录核对(CONTRACT §19.4 / §19.2 G2、G4):与锁精确相等。 */
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import type { RealCorpusLock } from './lock.js';

export type VerifiedCorpusFiles = {
  lock: RealCorpusLock;
  lockSha256: string;
  files: ReadonlyMap<string, Uint8Array>;
};

export async function verifyCorpusDir(d: {
  fs: FsPort;
  corpusRoot: string;
  lockBytes: Uint8Array;
  pin: string;
}): Promise<VerifiedCorpusFiles> {
  void d;
  throw new KwError('E_INTERNAL', { stub: true });
}

export async function verifyExportDir(d: {
  fs: FsPort;
  outDir: string;
  pin: string;
}): Promise<VerifiedCorpusFiles> {
  void d;
  throw new KwError('E_INTERNAL', { stub: true });
}
