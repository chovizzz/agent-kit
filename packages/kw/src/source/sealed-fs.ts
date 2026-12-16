/**
 * 封存字节上的只读 FsPort 覆盖层(CONTRACT §19.15,S5.3 前置 a):
 * 真语料闸(`verifyRealCorpus`)读一次、扫描过的字节随通过物交给调用方;本覆盖层让 `createSourceReader` 的枚举、授权、打开、读取
 * **全部由这份私有副本提供**,语料根之下对底层文件系统的任何调用次数恒为 0(闸之后盘上的文件被改、删、换成 FIFO、
 * 语料根路径被重新绑定,都不影响读到的字节)。reader 自己的白名单 / 扫描 / 封存逻辑不改,只换它拿到的 fs。
 *
 * 分派规则(LSP:对 reader 暴露的错误语义与真实 fs 同形):
 * - 路径在语料根之下(按路径组件判断):**一律**由封存树回答,**绝不回落到底层**——缺失 -> `FsNotFoundError`,非文件被 open -> 抛错,
 *   任何写类操作(含 rename / link 的任一端落在根下)-> `EROFS`;不规范路径(`.` / `..` / 空组件)按缺失处理。
 * - 路径在语料根之外:委托给底层(reader 在非 dryRun 时把快照写进 `data_dir`,走的是同一个 fs),**但先逐级解析**:
 *   路径(或其最深已存在祖先)经符号链接解析后落进语料根 -> `E_REAL_CORPUS_GATE{reason:'output_alias'}`,不碰底层
 *   (G3 只比较配置里的两个输出根;`data_dir/staged` 等子目录预置为指向语料根的链接时,写入会落进语料根)。
 * - **只收绝对路径**:覆盖层所有带路径的入口对非绝对路径(含空串)一律 `E_REAL_CORPUS_GATE{reason:'relative_path'}`,不做隐式解析、不碰底层
 *   (相对路径会被底层按进程工作目录解释,检查对象与实际操作对象不一致)。
 * - 封存 fd 取自独立的单调计数(起点 2^30,不回收),按 Map 成员判定分派,不靠数值区间猜;关闭后再用 -> 抛错,不落到底层。
 */
import { KwError } from '../ports/errors.js';
import { FsNotFoundError } from '../ports/fs.js';
import type { DirEntryLite, DirHandle, FsKind, FsPort, OpenMode, StatLite } from '../ports/fs.js';

/** 封存树的最小形状(`VerifiedCorpus` 结构上满足它;本层不依赖 `realcorpus/`)。 */
export type SealedTree = {
  /** 语料根(realpath 化的绝对路径)。 */
  readonly root: string;
  /** 语料根的 dev:ino(闸快照里的 `rootIdentity`),reader 用它核对根目录身份。 */
  readonly rootIdentity: string;
  readonly files: {
    keys(): Iterable<string>;
    get(path: string): Uint8Array | undefined;
  };
};

type Node =
  | { kind: 'dir'; ino: string; children: Map<string, 'dir' | 'file'> }
  | { kind: 'file'; ino: string; bytes: Uint8Array };

const FD_BASE = 2 ** 30;
const erofs = (): Error => new Error('EROFS');

const compsOf = (p: string): string[] | null => {
  const parts = p.split('/').filter((x) => x.length > 0);
  return parts.some((x) => x === '.' || x === '..') ? null : parts;
};

export function createSealedFs(base: FsPort, tree: SealedTree): FsPort {
  const rootParts = compsOf(tree.root);
  if (rootParts === null || rootParts.length === 0 || !tree.root.startsWith('/'))
    throw new Error('sealed_root_not_canonical');
  const sep = tree.rootIdentity.indexOf(':');
  if (sep <= 0) throw new Error('sealed_root_identity');
  const rootDev = tree.rootIdentity.slice(0, sep);
  const rootIno = tree.rootIdentity.slice(sep + 1);

  // 构造时一次性取副本:之后 tree 的变化不影响本覆盖层
  const nodes = new Map<string, Node>(); // key = 相对路径('' = 根)
  nodes.set('', { kind: 'dir', ino: rootIno, children: new Map() });
  let seq = 0;
  for (const rel of [...tree.files.keys()].sort()) {
    const bytes = tree.files.get(rel);
    const parts = compsOf(rel);
    if (bytes === undefined || parts === null || parts.length === 0)
      throw new Error('sealed_bad_entry');
    let dir = '';
    for (const [i, name] of parts.entries()) {
      const here = dir === '' ? name : `${dir}/${name}`;
      const parent = nodes.get(dir) as Extract<Node, { kind: 'dir' }>;
      const last = i === parts.length - 1;
      if (last) {
        if (nodes.has(here)) throw new Error('sealed_bad_entry');
        parent.children.set(name, 'file');
        nodes.set(here, { kind: 'file', ino: `f${++seq}`, bytes: bytes.slice() });
      } else {
        const ex = nodes.get(here);
        if (ex === undefined) {
          parent.children.set(name, 'dir');
          nodes.set(here, { kind: 'dir', ino: `d${++seq}`, children: new Map() });
        } else if (ex.kind !== 'dir') throw new Error('sealed_bad_entry');
        dir = here;
      }
    }
  }

  /**
   * 入口闸:非绝对路径一律拒(fail-closed,不隐式按根或 cwd 解析),先于任何分派与底层调用。
   * MUTATION-ANCHOR: M-S53-ABS-PATH-ONLY(去掉 -> 相对路径被别名预检按 `/` 解析、却由底层按 cwd 操作,检查对象与操作对象不一致)
   */
  const abs = (...ps: readonly string[]): void => {
    for (const p of ps)
      if (typeof p !== 'string' || !p.startsWith('/'))
        throw new KwError('E_REAL_CORPUS_GATE', { reason: 'relative_path' });
  };

  /** 路径在根之下 -> 相对路径(根自身为 ''),不规范 -> 'bad',不在根下 -> null。 */
  const relOf = (p: string): string | 'bad' | null => {
    const parts = compsOf(p);
    if (!p.startsWith('/')) return null;
    if (parts === null) {
      // 含 . / .. 的路径无法按组件判定是否在根下:凡以根的前缀字面开头的一律视为根下的不规范路径(拒),其余委托
      return p.startsWith(tree.root + '/') || p === tree.root ? 'bad' : null;
    }
    if (parts.length < rootParts.length || !rootParts.every((x, i) => parts[i] === x)) return null;
    return parts.slice(rootParts.length).join('/');
  };
  const insideEither = (a: string, b: string): boolean => relOf(a) !== null || relOf(b) !== null;
  const lookup = (p: string): Node => {
    const rel = relOf(p);
    const n = rel === null || rel === 'bad' ? undefined : nodes.get(rel);
    if (n === undefined) throw new FsNotFoundError(p);
    return n;
  };
  const kindOf = (n: Node): FsKind => n.kind;
  const lite = (n: Node): StatLite => ({
    dev: n.ino === rootIno && n.kind === 'dir' ? rootDev : 'sealed',
    ino: n.ino,
    kind: kindOf(n),
    mode: n.kind === 'dir' ? 0o700 : 0o600,
    uid: 0,
    size: n.kind === 'file' ? n.bytes.length : 0,
    mtimeNs: 0n,
  });

  /**
   * 解析一组路径组件:取最深已存在前缀的 realpath(底层 fs),再拼回不存在的剩余组件。
   * 只有「不存在」(`FsNotFoundError`)才向上找祖先;其它解析错误(权限、I/O、循环)与走到 `/` 仍无解一律拒
   * (`output_unresolvable`),不得把无法验证的组件当普通字面路径放行。
   */
  const resolveParts = async (parts: readonly string[]): Promise<string> => {
    for (let n = parts.length; n >= 0; n--) {
      const head = '/' + parts.slice(0, n).join('/');
      let real: string;
      try {
        real = await base.realpath(head);
      } catch (e) {
        if (e instanceof FsNotFoundError) continue;
        throw new KwError('E_REAL_CORPUS_GATE', { reason: 'output_unresolvable' });
      }
      return '/' + [...(compsOf(real) ?? []), ...parts.slice(n)].join('/');
    }
    throw new KwError('E_REAL_CORPUS_GATE', { reason: 'output_unresolvable' });
  };
  /**
   * 根外路径的别名检查(**跟随末级**,用于 chmod / open / fsyncDir / 读类操作):路径整体解析后落在语料根之下即拒。
   * 目录项类操作(rename / unlink / link / mkdir / rmdir)不走这里,见 `assertNotAliasEntry`。
   */
  const assertNotAlias = async (p: string): Promise<void> => {
    const parts = compsOf(p);
    if (parts === null) throw new KwError('E_REAL_CORPUS_GATE', { reason: 'output_alias' });
    const full = await resolveParts(parts);
    // MUTATION-ANCHOR: M-S53-OUTPUT-ALIAS(去掉 -> data_dir 子目录预置为指向语料根的符号链接时,快照写入落进语料根)
    if (relOf(full) !== null) throw new KwError('E_REAL_CORPUS_GATE', { reason: 'output_alias' });
  };
  /**
   * 目录项类操作的别名检查:这些操作作用于「父目录里的那个名字」,**不跟随末级链接**。
   * 解析父目录(跟随)再拼上叶子名;若父目录经链接落进语料根,则语料目录里的叶子项(哪怕它自己是指向根外的链接)就是被改动的对象 -> 拒。
   * 只解析整条路径会跟随叶子链接,把落在根外的叶子目标误当成操作对象而放行。
   * 在此之上**仍保留**跟随末级的检查(叶子本身是指向语料根的链接也拒,更保守)。
   */
  const assertNotAliasEntry = async (p: string): Promise<void> => {
    const parts = compsOf(p);
    if (parts === null || parts.length === 0)
      throw new KwError('E_REAL_CORPUS_GATE', { reason: 'output_alias' });
    const parent = await resolveParts(parts.slice(0, -1));
    const full = `${parent === '/' ? '' : parent}/${parts[parts.length - 1] as string}`;
    // MUTATION-ANCHOR: M-S53-ENTRY-PARENT-ALIAS(改回整条路径跟随叶子 -> 父目录链到语料目录、叶子是指向根外的链接时,unlink / rename 改动了语料目录项)
    if (relOf(full) !== null) throw new KwError('E_REAL_CORPUS_GATE', { reason: 'output_alias' });
    await assertNotAlias(p);
  };
  /**
   * 修改既有对象前的硬链接防线:路径解析到的普通文件若可能与已验语料对象是同一 inode,则拒(`output_hardlink`)。
   * 通过物没有保留逐文件的 dev:ino 集合,故取保守口径:`nlink > 1`(或底层不报 nlink)的普通文件一律拒;不存在则放行(由底层报错)。
   * 只用于改字节 / 改权限的操作(open append、chmod);unlink / rename 只动目录项、不改 inode,且锁原语合法地 unlink 带第二个名字的临时文件。
   */
  const assertNotLinked = async (p: string): Promise<void> => {
    let st: StatLite;
    try {
      st = await base.lstat(await base.realpath(p));
    } catch (e) {
      if (e instanceof FsNotFoundError) return;
      throw new KwError('E_REAL_CORPUS_GATE', { reason: 'output_unresolvable' });
    }
    // MUTATION-ANCHOR: M-S53-NLINK-GUARD(去掉 -> 根外名字与语料文件共享 inode 时 append / chmod 改到语料对象)
    if (st.kind === 'file' && (st.nlink === undefined || st.nlink > 1))
      throw new KwError('E_REAL_CORPUS_GATE', { reason: 'output_hardlink' });
  };
  /** 根外路径 -> 先查别名再委托;根下路径 -> 返回 false(调用方按封存规则处理)。 */
  const outside = async (p: string): Promise<boolean> => {
    if (relOf(p) !== null) return false;
    await assertNotAlias(p);
    return true;
  };

  const fds = new Map<number, { node: Extract<Node, { kind: 'file' }>; pos: number }>();
  let nextFd = FD_BASE;
  const sealedFd = (fd: number): { node: Extract<Node, { kind: 'file' }>; pos: number } | null => {
    if (fd < FD_BASE) return null;
    const e = fds.get(fd);
    if (e === undefined) throw new Error(`bad sealed fd ${fd}`);
    return e;
  };

  const fs: FsPort = {
    async lstat(p) {
      abs(p);
      if (await outside(p)) return base.lstat(p);
      return lite(lookup(p));
    },
    async realpath(p) {
      abs(p);
      if (await outside(p)) return base.realpath(p);
      const rel = relOf(p);
      if (rel === null || rel === 'bad') throw new FsNotFoundError(p);
      lookup(p); // 缺失 -> FsNotFoundError
      return '/' + [...rootParts, ...(rel === '' ? [] : rel.split('/'))].join('/');
    },
    async opendir(p): Promise<DirHandle> {
      abs(p);
      if (await outside(p)) return base.opendir(p);
      const n = lookup(p);
      if (n.kind !== 'dir') throw new Error('ENOTDIR');
      const ids = `${lite(n).dev}:${n.ino}`;
      let closed = false;
      return {
        identity: ids,
        readdir: async (): Promise<DirEntryLite[]> => {
          if (closed) throw new Error('dir handle closed');
          return [...n.children.entries()].map(([name, kind]) => ({ name, kind }));
        },
        close: async (): Promise<void> => {
          closed = true;
        },
      };
    },
    async open(p: string, mode: OpenMode, perm?: number): Promise<number> {
      abs(p);
      if (await outside(p)) {
        if (mode === 'append') await assertNotLinked(p);
        return base.open(p, mode, perm);
      }
      if (mode !== 'read') throw erofs();
      const n = lookup(p);
      if (n.kind !== 'file') throw new Error('EISDIR');
      const fd = nextFd++;
      fds.set(fd, { node: n, pos: 0 });
      return fd;
    },
    async fstat(fd) {
      const e = sealedFd(fd);
      return e === null ? base.fstat(fd) : lite(e.node);
    },
    async read(fd, len) {
      const e = sealedFd(fd);
      if (e === null) return base.read(fd, len);
      const out = e.node.bytes.slice(e.pos, e.pos + Math.max(0, len));
      e.pos += out.length;
      return out;
    },
    async close(fd) {
      const e = sealedFd(fd);
      if (e === null) return base.close(fd);
      fds.delete(fd);
    },
    async write(fd, data) {
      if (sealedFd(fd) !== null) throw erofs();
      return base.write(fd, data);
    },
    async fsync(fd) {
      if (sealedFd(fd) !== null) throw erofs();
      return base.fsync(fd);
    },
    async ftruncate(fd, len) {
      if (sealedFd(fd) !== null) throw erofs();
      return base.ftruncate(fd, len);
    },
    async rename(from, to) {
      abs(from, to);
      if (insideEither(from, to)) throw erofs();
      await assertNotAliasEntry(from);
      await assertNotAliasEntry(to);
      return base.rename(from, to);
    },
    async link(from, to) {
      abs(from, to);
      if (insideEither(from, to)) throw erofs();
      await assertNotAliasEntry(from);
      await assertNotAliasEntry(to);
      return base.link(from, to);
    },
    async unlink(p) {
      abs(p);
      if (relOf(p) !== null) throw erofs();
      await assertNotAliasEntry(p);
      return base.unlink(p);
    },
    async mkdir(p, mode) {
      abs(p);
      if (relOf(p) !== null) throw erofs();
      await assertNotAliasEntry(p);
      return base.mkdir(p, mode);
    },
    async rmdir(p) {
      abs(p);
      if (relOf(p) !== null) throw erofs();
      await assertNotAliasEntry(p);
      return base.rmdir(p);
    },
    async chmod(p, mode) {
      abs(p);
      if (relOf(p) !== null) throw erofs();
      await assertNotAlias(p);
      await assertNotLinked(p);
      return base.chmod(p, mode);
    },
    async fsyncDir(p) {
      abs(p);
      if (relOf(p) !== null) throw erofs();
      await assertNotAlias(p);
      return base.fsyncDir(p);
    },
  };
  return Object.freeze(fs);
}
