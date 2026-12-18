/**
 * 「写一次」发布(CONTRACT §19.23,S5.2b-3):临时文件(create_excl 0600、写全、fsync)-> `link` 到目标(不覆盖)-> `fsyncDir` -> 尽力删本次自己的临时名。
 * 目标只由 `link` 一步出现且内容已落盘,不存在「半份记录」;返回 `exists` 时目标原样保留(调用方读回比对,不删不覆盖),且本函数此时不做任何目录同步。
 * 与 `cli/estimate-report-out.ts` 的发布步骤同形(那份保持原文不动,以保住 b-1 变异锚点位置);登记模块只经本函数写盘。
 */
import type { FsPort } from '../ports/fs.js';
import { FsExistsError } from '../ports/fs.js';
import { writeNewFile } from './util.js';

export async function publishOnce(
  fs: FsPort,
  dir: string,
  name: string,
  bytes: Uint8Array,
  nonce: string,
): Promise<'created' | 'exists'> {
  const tmp = `${dir}/.tmp-${nonce}`;
  const target = `${dir}/${name}`;
  try {
    await writeNewFile(fs, tmp, bytes);
    try {
      // MUTATION-ANCHOR: M-ATTEMPTREG-LINK-PUBLISH(改成直接 create_excl 写目标 / 覆盖已有 -> 崩溃留半份记录或写一次被破坏)
      await fs.link(tmp, target);
    } catch (e) {
      if (e instanceof FsExistsError) return 'exists';
      throw e;
    }
    // MUTATION-ANCHOR: M-ATTEMPTREG-FSYNC-DIR(去掉目录同步 -> 断电回放里已返回的登记记录丢失)
    await fs.fsyncDir(dir);
    return 'created';
  } finally {
    // 只清自己本次创建的临时名(最大努力);残留的临时名不被读取
    try {
      await fs.unlink(tmp);
    } catch {
      // 忽略
    }
  }
}
