import * as nodeFs from 'node:fs';
import { constants as C } from 'node:fs';
import { KwError } from '../ports/errors.js';
import type { DirEntryLite, DirHandle, FsKind, FsPort, OpenMode, StatLite } from '../ports/fs.js';
import { FsExistsError, FsNotFoundError } from '../ports/fs.js';
import { DirTooLargeError } from '../ports/leak-fs.js';

const fsp = nodeFs.promises;

type Stats = nodeFs.BigIntStats;

function kindOfStats(s: Stats): FsKind {
  if (s.isFile()) return 'file';
  if (s.isDirectory()) return 'dir';
  if (s.isSymbolicLink()) return 'symlink';
  if (s.isFIFO()) return 'fifo';
  if (s.isSocket()) return 'socket';
  if (s.isBlockDevice() || s.isCharacterDevice()) return 'device';
  return 'other';
}

function toLite(s: Stats): StatLite {
  return {
    dev: s.dev.toString(),
    ino: s.ino.toString(),
    kind: kindOfStats(s),
    mode: Number(s.mode) & 0o7777,
    uid: Number(s.uid),
    size: Number(s.size),
    mtimeNs: s.mtimeNs,
    ctimeNs: s.ctimeNs,
    nlink: Number(s.nlink),
  };
}

function kindOfDirent(d: nodeFs.Dirent): FsKind {
  if (d.isFile()) return 'file';
  if (d.isDirectory()) return 'dir';
  if (d.isSymbolicLink()) return 'symlink';
  if (d.isFIFO()) return 'fifo';
  if (d.isSocket()) return 'socket';
  if (d.isBlockDevice() || d.isCharacterDevice()) return 'device';
  return 'other';
}

function errCode(e: unknown): string | undefined {
  return typeof e === 'object' && e !== null && 'code' in e
    ? String((e as { code: unknown }).code)
    : undefined;
}

function mapErr(e: unknown, p: string): unknown {
  const c = errCode(e);
  if (c === 'ENOENT') return new FsNotFoundError(p);
  if (c === 'EEXIST') return new FsExistsError(p);
  // eslint-disable-next-line no-console
  console.error('ZZFS', c, (e as { syscall?: unknown })?.syscall, p);
  return e;
}

/** Node 的 FsPort 实现:除这里与锁原语的文件实现外,业务模块不得 import node:fs(§14.2)。 */
export class NodeFs implements FsPort {
  private readonly fds = new Map<number, nodeFs.promises.FileHandle>();

  async lstat(p: string): Promise<StatLite> {
    try {
      return toLite(await fsp.lstat(p, { bigint: true }));
    } catch (e) {
      // 路径的某个祖先不是目录(ENOTDIR):该路径不存在(与 ENOENT 同一语义),调用方按「缺失」处理
      if (errCode(e) === 'ENOTDIR') throw new FsNotFoundError(p);
      throw mapErr(e, p);
    }
  }
  async realpath(p: string): Promise<string> {
    try {
      return await fsp.realpath(p);
    } catch (e) {
      throw mapErr(e, p);
    }
  }
  /** 泄露扫描用的窄能力(`LeakFsPort`,不在 `FsPort` 内):符号链接目标的原始字节,不跟随。 */
  async readlink(p: string): Promise<Uint8Array> {
    try {
      return await fsp.readlink(p, { encoding: 'buffer' });
    } catch (e) {
      throw mapErr(e, p);
    }
  }
  /** 泄露扫描的独立枚举用(`LeakFsPort.listdir`,不在 `FsPort` 内):只列名字,不经 `opendir` 句柄。 */
  async listdir(p: string, max: number): Promise<string[]> {
    let d: nodeFs.Dir;
    try {
      d = await fsp.opendir(p);
    } catch (e) {
      throw mapErr(e, p);
    }
    const out: string[] = [];
    try {
      for await (const ent of d) {
        if (out.length >= max) throw new DirTooLargeError(); // 读到第 max+1 个就停,不物化整个目录
        out.push(ent.name);
      }
    } catch (e) {
      await d.close().catch(() => undefined);
      throw mapErr(e, p);
    }
    return out;
  }
  async opendir(p: string): Promise<DirHandle> {
    let h: nodeFs.promises.FileHandle;
    try {
      h = await fsp.open(p, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
    } catch (e) {
      throw mapErr(e, p);
    }
    let st: StatLite;
    try {
      st = toLite(await h.stat({ bigint: true }));
    } catch (e) {
      await h.close().catch(() => undefined); // 拿不到身份的句柄调用方也拿不到:关掉,不泄漏
      throw e;
    }
    const identity = `${st.dev}:${st.ino}`;
    // Node 没有 fdopendir:枚举只能按路径重读。前后各对路径 lstat(不跟随)核对仍是同一目录对象;
    // 路径被换成符号链接 / 另一目录 -> E_RACE,且已读到的条目被丢弃,不返回给调用方。
    const assertSame = async (): Promise<void> => {
      let cur: StatLite;
      try {
        cur = toLite(await fsp.lstat(p, { bigint: true }));
      } catch (e) {
        if (errCode(e) === 'ENOENT') throw new KwError('E_RACE', { phase: 'opendir_vanished' });
        throw e;
      }
      if (cur.kind !== 'dir' || `${cur.dev}:${cur.ino}` !== identity)
        throw new KwError('E_RACE', { phase: 'opendir_swapped' });
    };
    return {
      identity,
      readdir: async (): Promise<DirEntryLite[]> => {
        await assertSame();
        const ents = await fsp.readdir(p, { withFileTypes: true });
        await assertSame();
        return ents.map((d) => ({ name: d.name, kind: kindOfDirent(d) }));
      },
      close: async (): Promise<void> => {
        await h.close();
      },
    };
  }
  async open(p: string, mode: OpenMode, perm = 0o600): Promise<number> {
    // MUTATION-ANCHOR: M-S53-READ-NONBLOCK(去掉 O_NONBLOCK -> 无写端的 FIFO 使只读 open 一直等待;类型拒绝发生在 open 之后的 fstat,所以 open 必须不阻塞)
    const flags =
      mode === 'read'
        ? C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK
        : mode === 'append'
          ? C.O_WRONLY | C.O_APPEND | C.O_NOFOLLOW
          : C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW;
    try {
      const h = await fsp.open(p, flags, perm);
      this.fds.set(h.fd, h);
      return h.fd;
    } catch (e) {
      throw mapErr(e, p);
    }
  }
  private fh(fd: number): nodeFs.promises.FileHandle {
    const h = this.fds.get(fd);
    if (!h) throw new Error(`bad fd ${fd}`);
    return h;
  }
  async fstat(fd: number): Promise<StatLite> {
    return toLite(await this.fh(fd).stat({ bigint: true }));
  }
  async read(fd: number, len: number): Promise<Uint8Array> {
    const buf = new Uint8Array(len);
    const { bytesRead } = await this.fh(fd).read(buf, 0, len, null);
    return buf.subarray(0, bytesRead);
  }
  async close(fd: number): Promise<void> {
    const h = this.fh(fd);
    this.fds.delete(fd);
    await h.close();
  }
  async write(fd: number, data: Uint8Array): Promise<void> {
    let off = 0;
    while (off < data.length) {
      const { bytesWritten } = await this.fh(fd).write(data, off, data.length - off, null);
      off += bytesWritten;
    }
  }
  async fsync(fd: number): Promise<void> {
    await this.fh(fd).sync();
  }
  async ftruncate(fd: number, len: number): Promise<void> {
    await this.fh(fd).truncate(len);
  }
  async rename(from: string, to: string): Promise<void> {
    try {
      await fsp.rename(from, to);
    } catch (e) {
      throw mapErr(e, from);
    }
  }
  async link(from: string, to: string): Promise<void> {
    try {
      await fsp.link(from, to);
    } catch (e) {
      throw mapErr(e, to);
    }
  }
  async unlink(p: string): Promise<void> {
    try {
      await fsp.unlink(p);
    } catch (e) {
      throw mapErr(e, p);
    }
  }
  async mkdir(p: string, mode: number): Promise<void> {
    try {
      await fsp.mkdir(p, { mode });
      await fsp.chmod(p, mode); // 不受 umask 影响
    } catch (e) {
      throw mapErr(e, p);
    }
  }
  async rmdir(p: string): Promise<void> {
    try {
      await fsp.rmdir(p);
    } catch (e) {
      throw mapErr(e, p);
    }
  }
  async chmod(p: string, mode: number): Promise<void> {
    try {
      await fsp.chmod(p, mode);
    } catch (e) {
      throw mapErr(e, p);
    }
  }
  async fsyncDir(p: string): Promise<void> {
    let h: nodeFs.promises.FileHandle;
    try {
      h = await fsp.open(p, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
    } catch (e) {
      throw mapErr(e, p);
    }
    try {
      await h.sync();
    } finally {
      await h.close();
    }
  }
}
