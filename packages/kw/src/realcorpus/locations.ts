/**
 * G3 / G8 位置规则(CONTRACT §19.2):
 * - G3:`sources[].root` 的 realpath 在 `ToolRepoRoot` 之外、不在任何 git 工作树内(**不受 `allow_inside_git` 放宽**:
 *   语料必须是从固定提交导出的干净目录)、与 `data_dir` / `storage.local.root` 互不包含。
 * - G8:题集 / 标准答案 / 语料锁 / 受控记录 / 本配置文件均不在任何 `sources[].root` 之下。
 */
import { isInside, overlaps, PathGuard } from '../paths/guard.js';
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import { FsNotFoundError } from '../ports/fs.js';

const gate = (reason: string, part?: string): KwError =>
  new KwError('E_REAL_CORPUS_GATE', part === undefined ? { reason } : { reason, part });

export async function assertRootLocation(i: {
  fs: FsPort;
  uid: number;
  toolRepoRoot: string;
  root: string;
  dataDir: string;
  storageRoot: string;
}): Promise<void> {
  // MUTATION-ANCHOR: M-RC-ROOT-OUTSIDE-TOOL-REPO(allowInsideGit 改 true / 去掉 checkOutput -> 工作树内的语料根放行)
  const guard = new PathGuard({
    fs: i.fs,
    uid: i.uid,
    toolRepoRoot: i.toolRepoRoot,
    allowInsideGit: false,
  });
  try {
    await guard.checkOutput(i.root);
  } catch (e) {
    if (e instanceof KwError) throw gate('root_location', 'tool_repo_or_git_tree');
    throw e;
  }
  if (overlaps(i.root, i.dataDir) || overlaps(i.root, i.storageRoot))
    throw gate('root_location', 'overlap');
}

/** 受控文件(题集锁、题集、对照脚本、grant、验收、预算、质量报告、配置文件)的字面路径与 realpath 都不得在语料根之下。 */
export async function assertOutsideRoot(
  fs: FsPort,
  root: string,
  files: ReadonlyArray<{ role: string; path: string }>,
): Promise<void> {
  for (const f of files) {
    let real = f.path;
    try {
      real = await fs.realpath(f.path);
    } catch (e) {
      if (!(e instanceof FsNotFoundError)) throw e;
    }
    // MUTATION-ANCHOR: M-RC-CONTROL-OUTSIDE-ROOT(只比字面路径 / 去掉判定 -> 符号链接或根内放置的题集放行)
    if (isInside(f.path, root) || isInside(real, root)) throw gate('control_in_root', f.role);
  }
}
