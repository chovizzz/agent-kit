import { identityOf } from '../ports/fs.js';
import type { FsPort } from '../ports/fs.js';
import { FsExistsError, FsNotFoundError } from '../ports/fs.js';

/** 读一个小的常规文件(lstat 非链接 + open + fstat 身份核对);不存在返回 null;非常规文件抛 Error('not_regular')。 */
export async function readSmallFile(fs: FsPort, path: string): Promise<Uint8Array | null> {
  let st;
  try {
    st = await fs.lstat(path);
  } catch (e) {
    if (e instanceof FsNotFoundError) return null;
    throw e;
  }
  if (st.kind !== 'file') throw new Error('not_regular');
  const fd = await fs.open(path, 'read');
  try {
    const fst = await fs.fstat(fd);
    if (identityOf(fst) !== identityOf(st)) throw new Error('identity_changed');
    const parts: Uint8Array[] = [];
    let n = 0;
    for (;;) {
      const b = await fs.read(fd, 65536);
      if (b.length === 0) break;
      parts.push(b);
      n += b.length;
    }
    const out = new Uint8Array(n);
    let off = 0;
    for (const b of parts) {
      out.set(b, off);
      off += b.length;
    }
    return out;
  } finally {
    await fs.close(fd);
  }
}

/** O_EXCL 创建 + 写 + fsync(文件 mode 0600)。 */
export async function writeNewFile(fs: FsPort, path: string, data: Uint8Array): Promise<void> {
  const fd = await fs.open(path, 'create_excl', 0o600);
  try {
    await fs.write(fd, data);
    await fs.fsync(fd);
  } finally {
    await fs.close(fd);
  }
}

/** 逐级创建目录(mode 0700);已存在则跳过。 */
export async function mkdirs(fs: FsPort, path: string, mode = 0o700): Promise<void> {
  let cur = '';
  for (const seg of path.split('/').filter((x) => x.length > 0)) {
    cur += '/' + seg;
    try {
      await fs.lstat(cur);
    } catch (e) {
      if (!(e instanceof FsNotFoundError)) throw e;
      try {
        await fs.mkdir(cur, mode);
      } catch (e2) {
        if (!(e2 instanceof FsExistsError)) throw e2;
      }
    }
  }
}
