import type { StatLite } from '../ports/fs.js';
import type { LeakFsPort } from '../ports/leak-fs.js';
import {
  absJoin,
  checkName,
  kindOf,
  metaOf,
  relJoin,
  sortEntries,
  sameStat,
  type EntryMeta,
  type EntryQuota,
} from './entries.js';
import { isDirTooLarge, isFsNotFound } from './errid.js';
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
  quota: EntryQuota,
  opts: { readonly ctime?: boolean } = {},
): Promise<EntryMeta[]> {
  const out: EntryMeta[] = [];
  const stack: string[] = [rootRel];
  quota.reserve(1); // 根自己:发现即预占;其余条目在列出名单时按名单长度预占(待访问的也算)
  while (stack.length > 0) {
    const rel = stack.pop() as string;
    const path = absJoin(root, rel);
    let st: StatLite;
    try {
      st = await fs.lstat(path);
    } catch (e) {
      throw isFsNotFound(e) ? leakFail('surface_changed') : mapIo(e, 'surface_unreadable');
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
    const meta = metaOf(Buffer.from(rel, 'utf8'), kind, st, link);
    out.push(
      opts.ctime === true && st.ctimeNs !== undefined ? { ...meta, ctimeNs: st.ctimeNs } : meta,
    );
    if (kind !== 'dir') continue;
    let names: string[];
    try {
      names = await fs.listdir(path, Math.max(0, quota.remaining)); // 不经 opendir 句柄:与扫描遍历的列目录是两条路径;读取量受剩余条目额度约束
      const after = await fs.lstat(path);
      // MUTATION-ANCHOR: M-LEAK-LISTDIR-STABLE(列目录前后比全部元数据,任一不同即 surface_changed:读到了变化就不能接受旧名单)
      if (!sameStat(st, after)) throw leakFail('surface_changed');
    } catch (e) {
      if (isDirTooLarge(e)) throw leakFail('limit');
      // 列目录前后目录消失:与扫描侧同一分类
      if (isFsNotFound(e)) throw leakFail('surface_changed');
      throw mapIo(e, 'surface_unreadable');
    }
    quota.reserve(names.length);
    for (const n of names) checkName(n);
    names.sort((a, b) => Buffer.compare(Buffer.from(b), Buffer.from(a))); // 栈:逆序入栈 = 升序处理
    for (const n of names) stack.push(relJoin(rel, n));
  }
  return sortEntries(out);
}
