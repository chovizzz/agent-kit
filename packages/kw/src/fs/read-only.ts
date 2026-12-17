/**
 * 只读文件系统端口(CONTRACT §19.16,S5.3b-1):`kw build --estimate`(real)全程唯一的读取端口。
 * 类型层只有七个读方法,没有写类方法;`open` 只收 `read` 模式,其余模式在**触底层之前**抛。
 * 需要完整 `FsPort` 签名的既有函数(`verifyRealCorpus`、`createSealedFs`、`readSmallFile` 等)用 `fsPortOfReadOnly` 垫片:
 * 每个方法**逐一显式转发**,写类方法与非 `read` 的 `open` 一律抛 `E_REAL_CORPUS_GATE{read_only}`,底层零调用。
 * 窄类型只是编译期提示(结构类型可被完整对象满足);这里的运行时行为才是隔离。
 */
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';

/** `open` 的类型只收 `'read'`(编译期就拒掉其它模式);运行时仍逐一核对,因为结构类型可被完整 `FsPort` 满足。 */
export type ReadOnlyFs = Pick<
  FsPort,
  'lstat' | 'realpath' | 'opendir' | 'fstat' | 'read' | 'close'
> & {
  open(p: string, mode: 'read', perm?: number): Promise<number>;
};

const refuse = (): never => {
  throw new KwError('E_REAL_CORPUS_GATE', { reason: 'read_only' });
};

/** 逐方法显式转发的只读视图:不透出底层对象的其它成员(即便底层带写方法)。 */
export function readOnlyFsOf(base: ReadOnlyFs): ReadOnlyFs {
  return Object.freeze({
    lstat: (p: string) => base.lstat(p),
    realpath: (p: string) => base.realpath(p),
    opendir: (p: string) => base.opendir(p),
    // MUTATION-ANCHOR: M-S53B-EST-READONLY-FS(放行非 read 模式 -> 估算路径可经 open 创建 / 追加文件)
    open: (p: string, mode: Parameters<FsPort['open']>[1], perm?: number) =>
      mode === 'read' ? base.open(p, mode, perm) : Promise.resolve().then(refuse),
    fstat: (fd: number) => base.fstat(fd),
    read: (fd: number, len: number) => base.read(fd, len),
    close: (fd: number) => base.close(fd),
  });
}

/** 旧签名处的垫片:读方法转发,写类方法抛。 */
export function fsPortOfReadOnly(ro: ReadOnlyFs): FsPort {
  const deny = (): Promise<never> => Promise.resolve().then(refuse);
  return Object.freeze({
    lstat: (p: string) => ro.lstat(p),
    realpath: (p: string) => ro.realpath(p),
    opendir: (p: string) => ro.opendir(p),
    open: (p: string, mode: Parameters<FsPort['open']>[1], perm?: number) =>
      mode === 'read' ? ro.open(p, mode, perm) : deny(),
    fstat: (fd: number) => ro.fstat(fd),
    read: (fd: number, len: number) => ro.read(fd, len),
    close: (fd: number) => ro.close(fd),
    write: deny,
    fsync: deny,
    ftruncate: deny,
    rename: deny,
    link: deny,
    unlink: deny,
    mkdir: deny,
    rmdir: deny,
    chmod: deny,
    fsyncDir: deny,
  });
}
