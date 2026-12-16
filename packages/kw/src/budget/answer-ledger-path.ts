import { PathGuard, overlaps } from '../paths/guard.js';
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';

/**
 * 答题账本目录的位置规则(§3.1「答题账本文件」行):目录 = `D/eval/answer-ledger`,文件 = `<额度身份>.jsonl`(文件级防线在 `createFileAnswerLedger`)。
 *
 * - 路径必须是绝对规范路径(相对 / 含 `..` 段 -> `E_CONFIG{path_not_canonical}`,由 `PathGuard` 判定);
 * - 经 `PathGuard.checkOutput`:符号链接祖先指向树外 / 悬空 -> `E_PATH_SYMLINK`;落在工具仓库内 -> `E_PATH_IN_TOOL_REPO`;git 工作树内 -> `E_PATH_IN_GIT_TREE`;
 * - 与任一语料根重叠(字面、realpath 化、大小写 / NFC 折叠三种口径各比一次)-> `E_PATH_OVERLAP{what:'answer_ledger'}`——
 *   答题账本是**写**路径,不得写进语料根(也不得让语料根的别名成为写入口);
 * - 通过后 `createPrivateDir`(0700,逐级创建,复核权限)并返回 realpath 化的目录。这是**写**动作,只在位置全部通过之后发生;
 * - 返回之前同步 `answer-ledger` 的父目录与 `data_dir`(**每次都做**,不看目录是否本次新建:上一次可能建完目录、同步失败):
 *   否则掉电后新建的目录项可能整个消失,账本缺失被当作空账本,已用额度归零。`data_dir` 自身由 `kw init` 建立,不在此列。
 */
export async function prepareAnswerLedgerDir(i: {
  guard: PathGuard;
  /** 目录项持久化用(与 `guard` 同一个文件系统)。 */
  fs: Pick<FsPort, 'fsyncDir'>;
  /** 配置的 `data_dir`(绝对规范路径)。 */
  dataDir: string;
  /** 全部语料根(字面路径;内部另取 realpath 化口径)。 */
  corpusRoots: readonly string[];
}): Promise<string> {
  const dir = `${i.dataDir}/eval/answer-ledger`;
  const real = await i.guard.checkOutput(dir);
  const fold = (p: string): string => p.normalize('NFC').toLowerCase();
  for (const root of i.corpusRoots) {
    const realRoot = await i.guard.resolveTarget(root);
    // MUTATION-ANCHOR: M-S53B3-ANSWER-PATH-OVERLAP(只比字面路径 / 去掉折叠比较 -> 符号链接或大小写别名的语料根与答题账本目录重叠而放行)
    if (
      overlaps(dir, root) ||
      overlaps(real, realRoot) ||
      overlaps(fold(real), fold(realRoot)) ||
      overlaps(fold(dir), fold(root))
    )
      throw new KwError('E_PATH_OVERLAP', { what: 'answer_ledger' });
  }
  await i.guard.createPrivateDir(real);
  // MUTATION-ANCHOR: M-S53B3-ANSWER-PARENT-SYNC(去掉 / 只在新建时做 -> 首张凭证签发后掉电,账本目录消失,额度归零)
  const parent = real.slice(0, real.lastIndexOf('/'));
  await i.fs.fsyncDir(parent);
  await i.fs.fsyncDir(await i.guard.resolveTarget(i.dataDir));
  return real;
}
