import { createProcessRunner } from '../adapters/cli-runner.js';
import { assertOutPathShape, exportCorpus } from '../corpus/export.js';
import { createGitObjects } from '../corpus/git-process.js';
import { isStrictAbsPath } from '../corpus/path-shape.js';
import { assertCanonicalAbs, overlaps, PathGuard } from '../paths/guard.js';
import { KwError } from '../ports/errors.js';
import { FsNotFoundError } from '../ports/fs.js';
import type { FsPort } from '../ports/fs.js';
import type { Command } from './args.js';
import type { CliHost } from './host.js';

const gate = (reason: string): KwError => new KwError('E_REAL_CORPUS_GATE', { reason });

/** 找对象库目录:`<repo>/.git` 是目录,或 `<repo>` 本身是裸仓库(有 `objects/` 与 `HEAD`)。`.git` 是文件(linked worktree)/ 其它 -> 拒。 */
async function gitDirOf(fs: FsPort, repo: string): Promise<string> {
  const kind = async (p: string): Promise<string | null> => {
    try {
      return (await fs.lstat(p)).kind;
    } catch (e) {
      if (e instanceof FsNotFoundError) return null;
      throw e;
    }
  };
  if ((await kind(repo)) !== 'dir') throw gate('repo');
  const dotGit = await kind(`${repo}/.git`);
  if (dotGit === 'dir') return `${repo}/.git`;
  if (
    dotGit === null &&
    (await kind(`${repo}/objects`)) === 'dir' &&
    (await kind(`${repo}/HEAD`)) === 'file'
  )
    return repo;
  throw gate('repo');
}

/** `kw corpus-export`:从固定提交导出 13 个白名单文件到仓外目录并写锁(CONTRACT §19.13)。只读对象库,不联网、不经模型。 */
export async function cmdCorpusExport(
  host: CliHost,
  c: Extract<Command, { cmd: 'corpus-export' }>,
  emit: (fields: Record<string, unknown>) => void,
): Promise<void> {
  // 纯入参校验先于任何文件系统访问:多项非法时,`scope` 的拒绝原因不被仓库 / 路径错误掩盖
  if (c.scope !== 'public_only') throw gate('scope');
  assertCanonicalAbs(c.repo);
  if (!isStrictAbsPath(c.repo)) throw gate('repo'); // 尾斜杠 / 空段:先于任何 lstat(尾斜杠会让 lstat 跟随目录链接)
  assertOutPathShape(c.out); // 与导出模块共用的纯形状校验:先于 gitDirOf / 任何文件系统访问
  const gitDir = await gitDirOf(host.fs, c.repo);
  const guard = new PathGuard({
    fs: host.fs,
    uid: host.uid,
    toolRepoRoot: host.toolRepoRoot,
    allowInsideGit: false,
  });
  // 输出与被导出仓库互不包含(双向);guard 只管「在 git 树内 / 工具仓库内」,不知道裸仓库
  const realRepo = await host.fs.realpath(c.repo);
  const realOut = await guard.resolveTarget(c.out);
  if (overlaps(realOut, realRepo)) throw gate('out_location');
  const runner = (host.processRunnerFactory ?? createProcessRunner)();
  const git = createGitObjects({ runner, fs: host.fs, gitDir, pathEnv: host.env['PATH'] ?? '' });
  const r = await exportCorpus(
    { git, fs: host.fs, guard },
    {
      commit: c.commit,
      outDir: c.out,
      scope: c.scope,
      repoId: c.repoId,
      category: c.category,
      namedBy: c.namedBy,
      namedOn: c.namedOn,
      nonce: host.proc.newNonce(),
    },
  );
  // lock_sha256 是带外摘要(信任根):owner / 验收方应另行记录,不得只依赖旁边的 .sha256 副本
  emit({
    written: r.written,
    lock_sha256: r.lockSha256,
    file_count: r.fileCount,
    total_bytes: r.totalBytes,
  });
}
