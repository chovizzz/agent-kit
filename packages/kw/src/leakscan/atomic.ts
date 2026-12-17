import { isFsExists } from './errid.js';
import type { SealFs } from './fsio.js';
import { leakFail, mapIo, type LeakReason } from './types.js';

/**
 * 唯一的「写全 + fsync + link 不覆盖 + fsyncDir」原语(PASS 与作废记录共用;S5.5-b)。
 * 分两步:`prepare`(独占建临时文件、写全、fsync)与 `publish`(`link` 不覆盖 → fsyncDir → 尽力删临时文件)。
 * 两步都不从 `leakscan/` 外部可达(依赖闸:只有 `seal.ts` 与 `reference.ts` 可以导入本文件),
 * 调用方在两步之间做末验;**只有目标 `link` 的 EEXIST** 映射为调用方给的 reason,临时文件创建的 EEXIST 是 `seal_io`。
 */
export type Prepared = { readonly tmp: string; readonly target: string };

/** 独占创建(0600)+ 写全 + fsync + 关闭。任何失败 -> `seal_io`(本模块签发的错误原样保留);在途错误优先于 close 错误。 */
export async function writeNew(
  fs: SealFs,
  path: string,
  chunks: Iterable<Uint8Array>,
): Promise<void> {
  let fd: number;
  try {
    // MUTATION-ANCHOR: M-SEAL-EXCL-CREATE(记录与临时文件只能独占创建;已存在即 seal_io,不复用、不截断)
    fd = await fs.open(path, 'create_excl', 0o600);
  } catch (e) {
    throw mapIo(e, 'seal_io');
  }
  let err: unknown = undefined;
  let failed = false;
  try {
    for (const c of chunks) if (c.length > 0) await fs.write(fd, c);
    // MUTATION-ANCHOR: M-SEAL-FSYNC-FILE(记录写全后 fsync;link 之前内容必须已持久化)
    await fs.fsync(fd);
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
  if (failed) throw mapIo(err, 'seal_io');
}

export async function prepare(
  fs: SealFs,
  tmp: string,
  target: string,
  bytes: Uint8Array,
): Promise<Prepared> {
  await writeNew(fs, tmp, [bytes]);
  return { tmp, target };
}

/**
 * 提交点:`link(tmp, target)`(不覆盖)→ 逐个 fsyncDir → 尽力删 tmp。
 * link 的 EEXIST -> `existsReason`;link 其它失败 -> `seal_io`(未发生);**link 之后**的失败 -> `seal_io`,
 * 语义 = 提交结果未知(调用方以 `loadPass` 为准)。这里是 `stillHeld()` 之后的第一个也是唯一紧接着的 I/O。
 */
export async function publish(
  fs: SealFs,
  p: Prepared,
  existsReason: LeakReason,
  syncDirs: readonly string[],
): Promise<void> {
  try {
    // MUTATION-ANCHOR: M-SEAL-LINK-NOREPLACE(提交点是 link 不覆盖;改成 rename 即能覆盖已有 PASS / 作废记录)
    await fs.link(p.tmp, p.target);
  } catch (e) {
    throw isFsExists(e) ? leakFail(existsReason) : mapIo(e, 'seal_io');
  }
  try {
    // MUTATION-ANCHOR: M-SEAL-FSYNC-DIR-AFTER-LINK(link 之后同步目录项;失败是「结果未知」而不是成功)
    for (const d of syncDirs) await fs.fsyncDir(d);
  } catch (e) {
    throw mapIo(e, 'seal_io');
  }
  try {
    await fs.unlink(p.tmp);
  } catch {
    // 尽力删除:残留的临时文件不影响已提交的记录(loadPass 忽略 tmp-*)
  }
}
