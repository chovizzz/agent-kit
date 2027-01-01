import { KwError } from '../ports/errors.js';
import type { FsPort, StatLite } from '../ports/fs.js';
import { FsNotFoundError } from '../ports/fs.js';

export type GuardOptions = {
  fs: FsPort;
  /** 当前用户 uid(叶子属主检查)。 */
  uid: number;
  /** 工具仓库树根:由 `resolveToolRepoRoot` 判定(安装形态 = 包目录 realpath;检出形态 = 向上第一个含 .git 的目录,没有则为包目录)。 */
  toolRepoRoot: string;
  allowInsideGit: boolean;
};

const comps = (p: string): string[] => p.split('/').filter((c) => c.length > 0);
const join = (c: readonly string[]): string => '/' + c.join('/');

export function isInside(child: string, parent: string): boolean {
  const c = comps(child);
  const p = comps(parent);
  if (c.length < p.length) return false;
  return p.every((x, i) => c[i] === x);
}

/** 互相包含(祖先 / 后代 / 相等)。 */
export function overlaps(a: string, b: string): boolean {
  return isInside(a, b) || isInside(b, a);
}

/** 从某目录向上找第一个含 `.git` 的目录;找不到返回 startDir 本身。 */
export async function findToolRepoRoot(
  fs: Pick<FsPort, 'lstat'>,
  startDir: string,
): Promise<string> {
  const parts = comps(startDir);
  for (let n = parts.length; n >= 1; n--) {
    const dir = join(parts.slice(0, n));
    try {
      await fs.lstat(`${dir}/.git`);
      return dir;
    } catch (e) {
      if (!(e instanceof FsNotFoundError)) throw e;
    }
  }
  return startDir;
}

/** 包目录的形态与据此得到的 `ToolRepoRoot`(CONTRACT §21.4)。 */
export type ToolRoot = { readonly form: 'installed' | 'checkout'; readonly root: string };

/**
 * `ToolRepoRoot` 的唯一判定(CONTRACT §21.4,订正 §1.3 规则 2):
 * - 包目录的 realpath 里任一路径组件恰为 `node_modules` → 安装形态,`ToolRepoRoot` = 该 realpath,不再向上找 `.git`
 *   (装在使用者自己的 git 仓库里时,不把使用者的仓库当工具树);
 * - 否则(仓库检出)→ 规则 2 原样:从包目录向上找第一个含 `.git` 的目录,找不到为包目录自身。
 * realpath 失败直接抛出(启动失败),不退回「包目录自身」。
 */
export async function resolveToolRepoRoot(
  fs: Pick<FsPort, 'lstat' | 'realpath'>,
  pkgDir: string,
): Promise<ToolRoot> {
  const real = await fs.realpath(pkgDir);
  // MUTATION-ANCHOR: M-DIST-TOOLROOT-INSTALLED(去掉安装形态分支 -> 外层有 .git 的 node_modules 里把使用者仓库当工具树)
  if (comps(real).includes('node_modules')) return { form: 'installed', root: real };
  return { form: 'checkout', root: await findToolRepoRoot(fs, pkgDir) };
}

/**
 * PathGuard(CONTRACT §1.3):每次写入前与加载配置时各检查一次。
 * 目标路径 = 最近的已存在祖先的 realpath + 不存在的尾部;符号链接祖先指向树外 -> 拒绝。
 */
/** 路径必须是绝对且规范的(无 `.` / `..` 段、无相对前缀):否则字符串级的包含判定可被绕过,fail closed。 */
export function assertCanonicalAbs(p: string): void {
  if (!p.startsWith('/') || p.split('/').some((c) => c === '.' || c === '..')) {
    throw new KwError('E_CONFIG', { path: 'path', reason: 'path_not_canonical' });
  }
}

export class PathGuard {
  constructor(private readonly o: GuardOptions) {}

  /** 解析输出目标:返回 realpath 化的绝对路径(尾部保持字面)。 */
  async resolveTarget(target: string): Promise<string> {
    assertCanonicalAbs(target);
    const parts = comps(target);
    let existing = parts.length;
    let st: StatLite | null = null;
    // 最近的已存在祖先(lstat 逐级检查符号链接)
    for (; existing >= 0; existing--) {
      const p = existing === 0 ? '/' : join(parts.slice(0, existing));
      try {
        st = await this.o.fs.lstat(p);
        break;
      } catch (e) {
        if (!(e instanceof FsNotFoundError)) throw e;
      }
    }
    if (st === null) return target;
    // 逐级检查:任一级是符号链接且指向「其父目录之外」-> 拒绝(规则 1)
    for (let i = 1; i <= existing; i++) {
      const p = join(parts.slice(0, i));
      const s = await this.o.fs.lstat(p);
      if (s.kind === 'symlink') {
        let real: string;
        try {
          real = await this.o.fs.realpath(p);
        } catch (e) {
          // 悬空符号链接(目标不存在):无法证明指向树内 -> fail closed
          if (e instanceof FsNotFoundError) throw new KwError('E_PATH_SYMLINK', { path: p });
          throw e;
        }
        const parent = join(parts.slice(0, i - 1));
        if (!isInside(real, parent)) throw new KwError('E_PATH_SYMLINK', { path: p });
      }
    }
    const base = existing === 0 ? '/' : await this.o.fs.realpath(join(parts.slice(0, existing)));
    return join([...comps(base), ...parts.slice(existing)]);
  }

  /** 输出目标检查:工具仓库树(无豁免)、git 树、重叠。返回 realpath 化的目标。 */
  async checkOutput(target: string): Promise<string> {
    const real = await this.resolveTarget(target);
    if (isInside(real, this.o.toolRepoRoot))
      throw new KwError('E_PATH_IN_TOOL_REPO', { path: target });
    if (!this.o.allowInsideGit) {
      const parts = comps(real);
      for (let n = parts.length; n >= 0; n--) {
        const dir = n === 0 ? '/' : join(parts.slice(0, n));
        try {
          await this.o.fs.lstat(`${dir === '/' ? '' : dir}/.git`);
          throw new KwError('E_PATH_IN_GIT_TREE', { path: target });
        } catch (e) {
          if (e instanceof KwError) throw e;
          if (!(e instanceof FsNotFoundError)) throw e;
        }
      }
    }
    return real;
  }

  /** 输出目录的权限检查:已存在目录权限更宽(组 / 其他可访问)-> E_PATH_PERMS;祖先不得对组 / 其他可写(sticky 除外)。 */
  async checkDirPerms(input: string): Promise<void> {
    assertCanonicalAbs(input);
    // 符号链接祖先先 resolve:权限按真实目录检查(悬空 / 指向树外 -> E_PATH_SYMLINK,不跳过)
    const dir = await this.resolveTarget(input);
    let st: StatLite | null = null;
    try {
      st = await this.o.fs.lstat(dir);
    } catch (e) {
      if (!(e instanceof FsNotFoundError)) throw e;
    }
    if (st !== null) {
      if (st.kind !== 'dir') throw new KwError('E_PATH_PERMS', { path: dir, reason: 'not_dir' });
      if ((st.mode & 0o077) !== 0) throw new KwError('E_PATH_PERMS', { path: dir });
    }
    const parts = comps(dir);
    for (let n = parts.length - 1; n >= 1; n--) {
      const p = join(parts.slice(0, n));
      try {
        const a = await this.o.fs.lstat(p);
        if (a.kind === 'dir' && (a.mode & 0o022) !== 0 && (a.mode & 0o1000) === 0) {
          throw new KwError('E_PATH_PERMS', { path: p, reason: 'ancestor_writable' });
        }
      } catch (e) {
        if (e instanceof KwError) throw e;
        if (!(e instanceof FsNotFoundError)) throw e;
      }
    }
  }

  /**
   * 叶子检查(规则 6):每次打开写入 / 追加的已有文件先 lstat:必须是常规文件、非符号链接、属主为当前用户、
   * mode 不宽于 0600,否则 E_PATH_LEAF(**不打开**)。叶子不存在 -> 通过。
   */
  async checkLeaf(path: string): Promise<void> {
    // MUTATION-ANCHOR: M-PATH-LEAF
    assertCanonicalAbs(path);
    let st: StatLite;
    try {
      st = await this.o.fs.lstat(path);
    } catch (e) {
      if (e instanceof FsNotFoundError) return;
      throw e;
    }
    if (st.kind !== 'file') throw new KwError('E_PATH_LEAF', { path, reason: st.kind });
    if (st.uid !== this.o.uid) throw new KwError('E_PATH_LEAF', { path, reason: 'owner' });
    if ((st.mode & 0o177) !== 0) throw new KwError('E_PATH_LEAF', { path, reason: 'mode' });
  }

  /** 创建私有目录(mode 0700),逐级创建缺失的部分。 */
  async createPrivateDir(dir: string): Promise<void> {
    // 用 checkOutput 返回的 real 建目录与复核,而不是调用方给的字面路径(符号链接祖先在 real 里已展开)
    const real = await this.checkOutput(dir);
    const parts = comps(real);
    let cur = '';
    for (const p of parts) {
      cur += '/' + p;
      try {
        await this.o.fs.lstat(cur);
      } catch (e) {
        if (!(e instanceof FsNotFoundError)) throw e;
        await this.o.fs.mkdir(cur, 0o700);
      }
    }
    await this.checkDirPerms(real);
  }
}

/** 规则 4 / X8:data_dir 或 storage.local.root 与任一 sources[].root 互相包含 -> E_PATH_OVERLAP。 */
export function assertNoOverlap(out: string, roots: readonly string[], what: string): void {
  for (const r of roots) {
    if (overlaps(out, r)) throw new KwError('E_PATH_OVERLAP', { what });
  }
}

/** 包目录:CLI 入口文件在 `<包>/{src,dist}/cli/` 下,往上两级。进程装配与安装形态用例共用这一处推导。 */
export const packageRootOf = (entryFile: string): string => join(dirname(entryFile), '..', '..');
