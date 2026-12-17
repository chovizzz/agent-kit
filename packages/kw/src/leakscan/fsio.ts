import { identityOf, type FsPort, type StatLite } from '../ports/fs.js';
import type { LeakFsPort } from '../ports/leak-fs.js';
import { isFsNotFound } from './errid.js';
import { leakFail, mapIo, type LeakReason } from './types.js';

/** 封存层用的文件端口:读 / 枚举(`LeakFsPort`)与写 / 同步(`FsPort`)的交集。业务依赖这个窄类型,具体实现在装配处注入。 */
export type SealFs = FsPort & LeakFsPort;

export const CHUNK = 65536;

/**
 * 有界读一个常规文件(不跟随链接):lstat 为普通文件且 `size ≤ max` → open → fstat 与 lstat 同一对象且 size 相等 →
 * 读满(读到的字节数超过 size / max 立即停)→ 同一 fd 再 fstat 身份 / size / mtime 未变。
 * 不存在(lstat 阶段)返回 null;类型 / 大小 / 身份 / 稳定性不符 -> `bad`;其余 I/O 错误 -> `io`。
 * 返回的 Buffer 是读到的字节的副本(端口可以复用读缓冲区)。不用 `instanceof`(见 `errid.ts`)。
 */
export async function readBounded(
  fs: SealFs,
  path: string,
  max: number,
  bad: LeakReason,
  io: LeakReason,
): Promise<Buffer | null> {
  let st: StatLite;
  try {
    st = await fs.lstat(path);
  } catch (e) {
    if (isFsNotFound(e)) return null;
    throw mapIo(e, io);
  }
  if (st.kind !== 'file' || st.size > max) throw leakFail(bad);
  let fd: number;
  try {
    fd = await fs.open(path, 'read');
  } catch (e) {
    throw isFsNotFound(e) ? leakFail(bad) : mapIo(e, io);
  }
  let out: Buffer | null = null;
  let err: unknown = undefined;
  let failed = false;
  try {
    const pre = await fs.fstat(fd);
    if (pre.kind !== 'file' || identityOf(pre) !== identityOf(st) || pre.size !== st.size)
      throw leakFail(bad);
    const parts: Buffer[] = [];
    let n = 0;
    for (;;) {
      const c = await fs.read(fd, Math.max(1, Math.min(CHUNK, pre.size - n + 1)));
      if (c.length === 0) break;
      n += c.length;
      if (n > pre.size || n > max) throw leakFail(bad);
      parts.push(Buffer.from(c));
    }
    if (n !== pre.size) throw leakFail(bad);
    const post = await fs.fstat(fd);
    if (
      identityOf(post) !== identityOf(pre) ||
      post.size !== pre.size ||
      post.mtimeNs !== pre.mtimeNs
    )
      throw leakFail(bad);
    out = Buffer.concat(parts, n);
  } catch (e) {
    failed = true;
    err = e;
  }
  try {
    await fs.close(fd);
  } catch (e) {
    if (!failed) {
      failed = true;
      err = e;
    }
  }
  if (failed) throw mapIo(err, io);
  return out;
}

/** 路径是否存在(lstat,不跟随;不存在 false;其余 I/O 错误 -> `io`)。 */
export async function existsNoFollow(fs: SealFs, path: string, io: LeakReason): Promise<boolean> {
  try {
    await fs.lstat(path);
    return true;
  } catch (e) {
    if (isFsNotFound(e)) return false;
    throw mapIo(e, io);
  }
}
