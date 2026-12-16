import { identityOf } from '../ports/fs.js';
import type { FsPort } from '../ports/fs.js';
import { FsExistsError, FsNotFoundError } from '../ports/fs.js';

/** lstat 与 open 之间文件被并发换掉(rename 覆盖 / 解锁后重新加锁)的重试上限;超出仍抛 identity_changed(持续翻转按不可信处理)。 */
export const READ_RACE_RETRIES = 8;

/** `readSmallFile` 的带类型错误:`message` 与原先的字符串一致(既有按消息比对的调用方不受影响),新代码按 `instanceof` + `reason` 判断,不比对消息。 */
export class SmallFileError extends Error {
  constructor(readonly reason: 'not_regular' | 'identity_changed' | 'too_large') {
    super(reason);
    this.name = 'SmallFileError';
  }
}

/**
 * 读一个小的常规文件(lstat 非链接 + open + fstat 身份核对);不存在返回 null;非常规文件抛 Error('not_regular');给 `maxBytes` 时超出即抛 Error('too_large')(不整块读入)。
 * KW1h Seg4:lstat 与 open 之间被并发替换(identity_changed)或被删除属合法并发(current 靠 rename 覆盖、锁文件靠 unlink / link),
 * 整体重做 lstat + open + fstat(每轮都重新做类型与身份核对,安全闸不放宽),有界重试;不是损坏。
 */
export async function readSmallFile(
  fs: FsPort,
  path: string,
  maxBytes?: number,
): Promise<Uint8Array | null> {
  for (let attempt = 0; ; attempt++) {
    let st;
    try {
      st = await fs.lstat(path);
    } catch (e) {
      if (e instanceof FsNotFoundError) return null;
      throw e;
    }
    if (st.kind !== 'file') throw new SmallFileError('not_regular');
    let fd: number;
    try {
      fd = await fs.open(path, 'read');
    } catch (e) {
      // MUTATION-ANCHOR: M-READ-RACE-RETRY
      if (e instanceof FsNotFoundError && attempt < READ_RACE_RETRIES) continue;
      throw e;
    }
    let inflight = false;
    try {
      const fst = await fs.fstat(fd);
      // 先判类型再谈身份 / 读取:lstat 之后路径被换成 FIFO / 设备等,打开的 fd 不是普通文件 -> 立即拒,绝不 read(重试也无意义)
      // MUTATION-ANCHOR: M-S53-KIND-BEFORE-READ(去掉 / 后移 -> 换成 FIFO 的 fd 进入身份重试或读取)
      if (fst.kind !== 'file') throw new SmallFileError('not_regular');
      if (identityOf(fst) !== identityOf(st)) {
        if (attempt < READ_RACE_RETRIES) continue;
        throw new SmallFileError('identity_changed');
      }
      // 上限在已打开的 fd 上执行,并在读循环里按累计字节硬停(文件在检查之后变大也读不出上限之外)
      if (maxBytes !== undefined && fst.size > maxBytes) throw new SmallFileError('too_large');
      const parts: Uint8Array[] = [];
      let n = 0;
      for (;;) {
        // 给上限时每次最多再要「剩余 + 1」字节:越界探测最多多读 1 字节,不是一整块
        const want = maxBytes === undefined ? 65536 : Math.min(65536, maxBytes - n + 1);
        const b = await fs.read(fd, want);
        if (b.length === 0) break;
        n += b.length;
        if (maxBytes !== undefined && n > maxBytes) throw new SmallFileError('too_large');
        parts.push(b);
      }
      const out = new Uint8Array(n);
      let off = 0;
      for (const b of parts) {
        out.set(b, off);
        off += b.length;
      }
      return out;
    } catch (e) {
      inflight = true;
      throw e;
    } finally {
      // 在途错误优先:读取已失败时,close 的错误被丢弃;读取成功(或重试)时才抛 close 错误
      try {
        await fs.close(fd);
      } catch (ce) {
        if (!inflight) throw ce;
      }
    }
  }
}

/** O_EXCL 创建 + 写 + fsync(文件 mode 0600)。 */
export async function writeNewFile(fs: FsPort, path: string, data: Uint8Array): Promise<void> {
  const fd = await fs.open(path, 'create_excl', 0o600);
  await withClose(
    async () => {
      await fs.write(fd, data);
      await fs.fsync(fd);
    },
    () => fs.close(fd),
  );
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

/**
 * 跑 `body`,无论成败都关闭资源;**在途错误优先**:body 已抛错时,close 的错误被丢弃(不替换原始诊断),
 * body 成功时 close 的错误才抛出。
 */
export async function withClose<T>(body: () => Promise<T>, close: () => Promise<void>): Promise<T> {
  let result: T;
  try {
    result = await body();
  } catch (e) {
    try {
      await close();
    } catch {
      // 丢弃:在途错误优先
    }
    throw e;
  }
  await close();
  return result;
}
