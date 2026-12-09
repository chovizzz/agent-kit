import type { Manifest } from './types.js';

/**
 * 已封存快照。消费者**只能**经 `readVerified` 取冻结文件字节(读取时计算摘要并与清单比对),
 * 不得自行 open 冻结文件(CONTRACT §3.5)。
 */
export interface SealedSnapshot {
  readonly dir: string;
  readonly manifest: Manifest;
  /** logical path(清单中的 `files[].path`)-> 已校验的字节。 */
  readVerified(path: string): Promise<Uint8Array>;
}
