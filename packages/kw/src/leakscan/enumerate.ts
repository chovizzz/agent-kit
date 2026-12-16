import { FsNotFoundError, identityOf, type StatLite } from '../ports/fs.js';
import { DirTooLargeError, type LeakFsPort } from '../ports/leak-fs.js';
import {
  absJoin,
  checkName,
  kindOf,
  metaOf,
  relJoin,
  sortEntries,
  type EntryMeta,
} from './entries.js';
import { leakFail, mapIo } from './types.js';

/**
 * 独立枚举:与 `scan.ts` 的扫描遍历是**两段不同的代码**——这里用 lstat + 按名字字节排序后的显式栈,
 * 不读任何文件内容;扫描遍历走 opendir 句柄递归。两者只共享类型与比较器(`entries.ts`)。
 * `rootRel` 是根本身的相对名:目录根为 ''(条目表示根目录自己),文件根为其 basename。
 */
export async function enumerateIndependent(
  fs: LeakFsPort,
  root: string,
  rootRel: string,
  maxEntries: number,
): Promise<EntryMeta[]> {
  const out: EntryMeta[] = [];
  const stack: string[] = [rootRel];
  while (stack.length > 0) {
    const rel = stack.pop() as string;
    if (out.length >= maxEntries) throw leakFail('limit');
    const path = absJoin(root, rel);
    let st: StatLite;
    try {
      st = await fs.lstat(path);
    } catch (e) {
      throw e instanceof FsNotFoundError
        ? leakFail('surface_changed')
        : mapIo(e, 'surface_unreadable');
    }
    const kind = kindOf(st.kind);
    let link: Buffer | null = null;
    if (kind === 'symlink') {
      try {
        link = Buffer.from(await fs.readlink(path));
      } catch (e) {
        throw mapIo(e, 'surface_unreadable');
      }
    }
    out.push(metaOf(Buffer.from(rel, 'utf8'), kind, st, link));
    if (kind !== 'dir') continue;
    let names: string[];
    try {
      names = await fs.listdir(path, Math.max(0, maxEntries - out.length)); // 不经 opendir 句柄:与扫描遍历的列目录是两条路径;读取量受剩余条目额度约束
      const after = await fs.lstat(path); // 目录在列出前后仍是同一个对象
      if (after.kind !== 'dir' || identityOf(after) !== identityOf(st))
        throw leakFail('surface_changed');
    } catch (e) {
      if (e instanceof DirTooLargeError) throw leakFail('limit');
      throw mapIo(e, 'surface_unreadable');
    }
    for (const n of names) checkName(n);
    names.sort((a, b) => Buffer.compare(Buffer.from(b), Buffer.from(a))); // 栈:逆序入栈 = 升序处理
    for (const n of names) stack.push(relJoin(rel, n));
  }
  return sortEntries(out);
}
