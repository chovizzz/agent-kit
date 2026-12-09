import { KwError } from '../ports/errors.js';
import type { FsPort, StatLite } from '../ports/fs.js';
import { identityOf } from '../ports/fs.js';
import { matchGlob, prefixMayMatch, splitGlob } from './glob.js';

export type WlSource = {
  id: string;
  category: string;
  root: string;
  rootIdentity: string;
  include: string[];
  exclude: string[];
  max_file_bytes: number;
};

/** 绝对路径 -> 组件;含空组件 / `.` / `..` / 非绝对 / 结尾斜杠 -> null。 */
export function absComponents(p: string): string[] | null {
  if (!p.startsWith('/')) return null;
  if (p === '/') return [];
  const parts = p.slice(1).split('/');
  if (parts.some((c) => c.length === 0 || c === '.' || c === '..')) return null;
  return parts;
}

export type MatchResult = { ok: true; rel: string[] } | { ok: false };

/**
 * 白名单第 2、3 条(§3.2):按路径**组件**匹配根前缀,再匹配 include / exclude。纯字符串函数,不碰文件系统。
 */
export function matchAuthorized(
  src: Pick<WlSource, 'root' | 'include' | 'exclude'>,
  absPath: string,
): MatchResult {
  // MUTATION-ANCHOR: M-WL-COMPONENT
  const p = absComponents(absPath);
  const r = absComponents(src.root);
  if (p === null || r === null) return { ok: false };
  if (p.length <= r.length) return { ok: false };
  for (let i = 0; i < r.length; i++) if (p[i] !== r[i]) return { ok: false };
  const rel = p.slice(r.length);
  const inc = src.include.map((g) => splitGlob(g));
  const exc = src.exclude.map((g) => splitGlob(g));
  if (inc.some((g) => g === null) || exc.some((g) => g === null)) return { ok: false };
  const included = inc.some((g) => matchGlob(g as string[], rel));
  const excluded = exc.some((g) => matchGlob(g as string[], rel));
  return included && !excluded ? { ok: true, rel } : { ok: false };
}

/** 白名单第 1 条:类别交集。未通过的源整源不读(T1.5)。 */
export function categoryAllowed(allowCategories: readonly string[], category: string): boolean {
  // MUTATION-ANCHOR: M-WL-CATEGORY
  return allowCategories.includes(category);
}

export type DirRejection = { path: string; reason: string };

function join(root: string, comps: readonly string[]): string {
  return comps.length === 0 ? root : `${root}/${comps.join('/')}`;
}

/** 枚举时是否可整目录剪枝:某个 exclude 以 `**` 结尾且其前缀恰好匹配该目录。 */
function excludedDir(excl: string[][], comps: string[]): boolean {
  return excl.some((g) => {
    const last = g[g.length - 1];
    return last === '**' && g.length >= 2 && matchGlob(g.slice(0, -1), comps);
  });
}

/**
 * 枚举(§3.3「枚举只在授权根内进行」):只对已通过逐级校验的根内目录 opendir/readdir;
 * 用 readdir 报告的类型决定是否下钻;被过滤的名字不会被 lstat / open。
 * 返回通过组件过滤的候选相对路径(此时尚未 lstat/open 任何文件)。
 */
export async function enumerateSource(
  fs: FsPort,
  src: WlSource,
): Promise<{ candidates: string[][]; dirRejections: DirRejection[] }> {
  const inc = src.include.map((g) => splitGlob(g) as string[]);
  const exc = src.exclude.map((g) => splitGlob(g) as string[]);
  const candidates: string[][] = [];
  const dirRejections: DirRejection[] = [];

  const walk = async (comps: string[], expectId: string | null): Promise<void> => {
    const dirPath = join(src.root, comps);
    const st = await lstatOrRace(fs, dirPath);
    if (comps.length > 0) {
      const lvl = checkDirLevel(st);
      if (lvl !== null) {
        dirRejections.push({ path: comps.join('/'), reason: lvl });
        return;
      }
    } else if (st.kind !== 'dir' || identityOf(st) !== src.rootIdentity) {
      throw new KwError('E_RACE', { source: src.id, phase: 'root' });
    }
    const dh = await fs.opendir(dirPath);
    try {
      if (dh.identity !== identityOf(st) || (expectId !== null && dh.identity !== expectId)) {
        throw new KwError('E_RACE', { source: src.id, phase: 'opendir' });
      }
      const entries = (await dh.readdir())
        .slice()
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const e of entries) {
        const c = [...comps, e.name];
        if (e.kind === 'dir') {
          if (!inc.some((g) => prefixMayMatch(g, c))) continue;
          if (excludedDir(exc, c)) continue;
          await walk(c, null);
        } else if (inc.some((g) => matchGlob(g, c)) && !exc.some((g) => matchGlob(g, c))) {
          candidates.push(c);
        }
      }
    } finally {
      await dh.close();
    }
  };
  await walk([], src.rootIdentity);
  return { candidates, dirRejections };
}

async function lstatOrRace(fs: FsPort, p: string): Promise<StatLite> {
  try {
    return await fs.lstat(p);
  } catch (e) {
    if (e instanceof Error && e.name === 'FsNotFoundError')
      throw new KwError('E_RACE', { phase: 'vanished' });
    throw e;
  }
}

/** 逐级目录检查:符号链接 -> E_SYMLINK;非目录 -> E_NOT_DIR。通过返回 null。 */
export function checkDirLevel(st: StatLite): string | null {
  // MUTATION-ANCHOR: M-WL-SYMLINK-DIR
  if (st.kind === 'symlink') return 'E_SYMLINK';
  if (st.kind !== 'dir') return 'E_NOT_DIR';
  return null;
}

/** 叶子检查:符号链接 -> E_SYMLINK;非常规文件(FIFO/目录/设备…)-> E_NOT_REGULAR,绝不 open。 */
export function checkLeafRegular(st: StatLite): string | null {
  // MUTATION-ANCHOR: M-WL-REGULAR
  if (st.kind === 'symlink') return 'E_SYMLINK';
  if (st.kind !== 'file') return 'E_NOT_REGULAR';
  return null;
}

/** 读前 / 读后复核祖先身份:任一级 identity 变化 -> E_RACE(零字节读入)。 */
export async function recheckAncestors(
  fs: FsPort,
  paths: readonly string[],
  ids: readonly string[],
): Promise<void> {
  // MUTATION-ANCHOR: M-WL-RECHECK
  for (let i = 0; i < paths.length; i++) {
    const st = await lstatOrRace(fs, paths[i] as string);
    if (identityOf(st) !== ids[i]) throw new KwError('E_RACE', { phase: 'ancestor_changed' });
  }
}

export type OpenResult =
  | { kind: 'ok'; bytes: Uint8Array }
  | { kind: 'rejected'; reason: string }
  | { kind: 'skipped'; reason: 'file_too_large' };

/** 安全打开(§3.3 算法):逐级 lstat -> 叶子检查 -> open(NOFOLLOW) -> fstat 身份 -> 读前复核 -> 读一次 -> 读后复核。 */
export async function openAuthorized(
  fs: FsPort,
  src: WlSource,
  rel: readonly string[],
): Promise<OpenResult> {
  const chainPaths: string[] = [src.root];
  const chainIds: string[] = [src.rootIdentity];
  const rootSt = await lstatOrRace(fs, src.root);
  if (rootSt.kind !== 'dir' || identityOf(rootSt) !== src.rootIdentity) {
    throw new KwError('E_RACE', { source: src.id, phase: 'root' });
  }
  let cur = src.root;
  for (let i = 0; i < rel.length - 1; i++) {
    cur = `${cur}/${rel[i] as string}`;
    const st = await lstatOrRace(fs, cur);
    const bad = checkDirLevel(st);
    if (bad !== null) return { kind: 'rejected', reason: bad };
    chainPaths.push(cur);
    chainIds.push(identityOf(st));
  }
  const leaf = `${cur}/${rel[rel.length - 1] as string}`;
  const lst = await lstatOrRace(fs, leaf);
  const badLeaf = checkLeafRegular(lst);
  if (badLeaf !== null) return { kind: 'rejected', reason: badLeaf };
  if (lst.size > src.max_file_bytes) return { kind: 'skipped', reason: 'file_too_large' };

  const fd = await fs.open(leaf, 'read');
  try {
    const fst = await fs.fstat(fd);
    if (identityOf(fst) !== identityOf(lst) || fst.kind !== 'file' || fst.size !== lst.size) {
      throw new KwError('E_RACE', { phase: 'identity' });
    }
    await recheckAncestors(fs, chainPaths, chainIds); // 读前复核:此前一个字节都没读
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const part = await fs.read(fd, Math.min(65536, src.max_file_bytes + 1 - total));
      if (part.length === 0) break;
      chunks.push(part);
      total += part.length;
      if (total > src.max_file_bytes) return { kind: 'rejected', reason: 'E_TOO_LARGE' };
    }
    const after = await fs.fstat(fd);
    if (after.size !== fst.size || after.mtimeNs !== fst.mtimeNs || total !== fst.size) {
      throw new KwError('E_RACE', { phase: 'file_changed' });
    }
    await recheckAncestors(fs, chainPaths, chainIds); // 读后复核
    const bytes = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      bytes.set(c, off);
      off += c.length;
    }
    return { kind: 'ok', bytes };
  } finally {
    await fs.close(fd);
  }
}
