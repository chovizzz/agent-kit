/**
 * FsPort:所有文件系统动作的唯一出口(CONTRACT §14.1)。
 *
 * 相对 §14.1 草案的补全(契约自己要求的操作,见 ROADMAP 偏离清单):
 *  - `opendir` / `DirHandle`(§3.3:枚举必须在已核对身份的目录句柄上进行),取代 `readdir(path)`;
 *  - `realpath`(§1.3)、`rmdir`(锁回收)、`chmod`(§3.4 封存)、`link`(§0 锁原语);
 *  - `StatLite` 带 dev/ino/mode/uid/size/mtimeNs 与对象类型;
 *  - `open` 用语义化 `OpenMode`(read = O_RDONLY|O_NOFOLLOW|O_NONBLOCK;create_excl = O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW),
 *    避免把平台相关的数值 flags 写进端口。
 */

export type FsKind = 'file' | 'dir' | 'symlink' | 'fifo' | 'socket' | 'device' | 'other';

export interface StatLite {
  readonly dev: string;
  readonly ino: string;
  readonly kind: FsKind;
  readonly mode: number; // 含权限位(& 0o7777)
  readonly uid: number;
  readonly size: number;
  readonly mtimeNs: bigint;
  /** inode 状态变更时间(用户态不能恢复;只增字段,底层能报时填;工作树见证用它抓「恢复 mtime」的同长改写)。 */
  readonly ctimeNs?: bigint;
  /** 硬链接数(底层能报时填;封存层用它保守拒绝可能与语料对象共享 inode 的文件)。 */
  readonly nlink?: number;
}

/** 对象身份(dev:ino)。 */
export function identityOf(st: StatLite): string {
  return `${st.dev}:${st.ino}`;
}

export interface DirEntryLite {
  readonly name: string;
  /** readdir 当时报告的类型(不跟随符号链接);枚举靠它决定是否下钻,无需对被过滤名 lstat。 */
  readonly kind: FsKind;
}

export interface DirHandle {
  /** 目录对象身份,供调用方与先前 lstat 的身份核对。 */
  readonly identity: string;
  readdir(): Promise<DirEntryLite[]>;
  close(): Promise<void>;
}

/**
 * append(1b 新增,只增不改):O_WRONLY|O_APPEND|O_NOFOLLOW,**不创建**;文件不存在抛 FsNotFoundError。账本 / journal 追加用。
 */
export type OpenMode = 'read' | 'create_excl' | 'append';

export class FsExistsError extends Error {
  constructor(readonly path: string) {
    super('EEXIST');
    this.name = 'FsExistsError';
  }
}
export class FsNotFoundError extends Error {
  constructor(readonly path: string) {
    super('ENOENT');
    this.name = 'FsNotFoundError';
  }
}

export interface FsPort {
  lstat(p: string): Promise<StatLite>; // 不跟随最后一级;不存在抛 FsNotFoundError
  realpath(p: string): Promise<string>;
  opendir(p: string): Promise<DirHandle>; // O_DIRECTORY|O_NOFOLLOW 语义
  open(p: string, mode: OpenMode, perm?: number): Promise<number>;
  fstat(fd: number): Promise<StatLite>;
  read(fd: number, len: number): Promise<Uint8Array>; // 顺序读,至多 len 字节;EOF 返回空
  close(fd: number): Promise<void>;
  write(fd: number, data: Uint8Array): Promise<void>;
  fsync(fd: number): Promise<void>;
  /** 1b 新增:把句柄对应文件截断到 len 字节(账本撕裂尾部修复;句柄须以 append 打开)。 */
  ftruncate(fd: number, len: number): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  link(from: string, to: string): Promise<void>; // 目标已存在抛 FsExistsError
  unlink(p: string): Promise<void>;
  mkdir(p: string, mode: number): Promise<void>; // 已存在抛 FsExistsError
  rmdir(p: string): Promise<void>;
  chmod(p: string, mode: number): Promise<void>;
  fsyncDir(p: string): Promise<void>;
}

export interface Clock {
  now(): Date;
}
