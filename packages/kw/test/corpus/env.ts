import { exportCorpus } from '../../src/corpus/export.js';
import type { ExportInput, ExportResult } from '../../src/corpus/export.js';
import { PathGuard } from '../../src/paths/guard.js';
import type { FsPort } from '../../src/ports/fs.js';
import { FaultFs } from '../helpers/fault-fs.js';
import { MemFs } from '../helpers/mem-fs.js';
import { buildRepo, standardEntries } from './repo-fake.js';
import type { FakeEntry, FakeRepo } from './repo-fake.js';

export const TOOL_REPO = '/tool-repo';
export const OUT = '/safe/corpus-out';
export const COMMIT_PLACEHOLDER = 'abcdef0123456789abcdef0123456789abcdef01';

export type Env = {
  mem: MemFs;
  fault: FaultFs;
  repo: FakeRepo;
  guard: PathGuard;
  input: (o?: Partial<ExportInput>) => ExportInput;
  run: (o?: Partial<ExportInput>, fs?: FsPort) => Promise<ExportResult>;
  /** 把 MemFs 全树(含目录、字节、模式)序列化成一个字符串,用于断言「零变化」。 */
  snapshot: () => string;
};

export function exportEnv(extra: readonly FakeEntry[] = []): Env {
  const mem = new MemFs(1000);
  mem.mkdirp(`${TOOL_REPO}/.git`);
  mem.mkdirp('/safe', 0o700);
  const fault = new FaultFs(mem);
  const repo = buildRepo([...standardEntries(), ...extra]);
  const guard = new PathGuard({
    fs: mem,
    uid: 1000,
    toolRepoRoot: TOOL_REPO,
    allowInsideGit: false,
  });
  const input = (o: Partial<ExportInput> = {}): ExportInput => ({
    commit: repo.commit,
    outDir: OUT,
    scope: 'public_only',
    repoId: 'example-org/example-repo',
    category: 'public-docs',
    namedBy: 'owner-label',
    namedOn: '2026-12-15',
    nonce: 'n0nce0000001',
    ...o,
  });
  const snapshot = (): string => {
    return mem
      .walk('/')
      .map((rel) => {
        const isDir = rel.endsWith('/');
        const p = '/' + (isDir ? rel.slice(0, -1) : rel);
        const head = `${p} ${mem.modeOf(p).toString(8)} ${mem.identity(p)}`;
        return isDir ? head : `${head} ${Buffer.from(mem.readBytes(p)).toString('hex')}`;
      })
      .join('\n');
  };
  return {
    mem,
    fault,
    repo,
    guard,
    input,
    run: (o = {}, fs: FsPort = fault) => exportCorpus({ git: repo.git, fs, guard }, input(o)),
    snapshot,
  };
}
