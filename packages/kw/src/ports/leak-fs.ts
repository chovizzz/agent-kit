import type { FsPort } from './fs.js';

/**
 * LeakFsPort:泄露扫描(`leakscan/`)用的窄文件端口(只读;CONTRACT §19.17)。
 *
 * 是 `FsPort` 的只读子集 + `readlink`:既有 `FsPort` 语义不变,符号链接目标串(扫描要把它当内容)是新增能力,
 * 所以单独成口而不是往 `FsPort` 里加。`NodeFs` 同时实现两者。
 * 路径与目录项名都是字符串:端口层做不到字节路径,无法无损往返的文件名(含非 UTF-8)由扫描器**失败**,不跳过。
 */
export interface LeakFsPort extends Pick<
  FsPort,
  'lstat' | 'realpath' | 'opendir' | 'fstat' | 'read' | 'close'
> {
  /** 只读打开(类型上就不给写模式;`FsPort.open` 的其余模式扫描器够不到)。 */
  open(p: string, mode: 'read'): Promise<number>;
  /** 符号链接目标的原始字节(不跟随);不存在抛 FsNotFoundError。 */
  readlink(p: string): Promise<Uint8Array>;
  /**
   * 目录项名(不含 `.` `..`),**至多 `max` 个**:目录项数超过 `max` 时在读到第 `max + 1` 个时就停并抛 `DirTooLargeError`
   * (上限约束的是实际读取与分配,不是读完整个目录之后再数)。**独立枚举专用**:与扫描遍历用的 `opendir().readdir()` 是两条不同的列目录路径,
   * 所以其中一条稳定漏掉某个条目时,两份清单对账仍能发现。
   */
  listdir(p: string, max: number): Promise<string[]>;
}

/** `LeakFsPort.listdir` 的目录项数超过调用方给的上限。 */
export class DirTooLargeError extends Error {
  constructor() {
    super('ENTRIES');
    this.name = 'DirTooLargeError';
  }
}
