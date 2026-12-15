/** `kw corpus-export` 的编排(CONTRACT §19.4 / §19.13)。 */
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import type { GitObjects } from './git-port.js';

/** 输出落点检查端口(= `PathGuard.checkOutput` 的形状):返回 realpath 化的目标;在工具仓库 / 任一 git 树内抛错。 */
export interface OutputGuard {
  checkOutput(target: string): Promise<string>;
}

export type ExportInput = {
  commit: string;
  outDir: string;
  scope: string;
  repoId: string;
  category: string;
  namedBy: string;
  namedOn: string;
  /** 暂存目录名的一部分(调用方给,保证并发导出互不相撞);`[A-Za-z0-9]{8,64}`。 */
  nonce: string;
};

export type ExportResult = {
  /** false = 目标已存在且与本次计划逐字节相等,零写入。 */
  written: boolean;
  lockSha256: string;
  fileCount: number;
  totalBytes: number;
};

export async function exportCorpus(
  d: { git: GitObjects; fs: FsPort; guard: OutputGuard },
  i: ExportInput,
): Promise<ExportResult> {
  void d;
  void i;
  throw new KwError('E_INTERNAL', { stub: true });
}
