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
   * 根外路径的别名检查:取路径本身或最深已存在祖先的 realpath(底层 fs),再拼回不存在的剩余组件;落在语料根之下即拒。
   * 只有「不存在」(`FsNotFoundError`)才向上找祖先;其它解析错误(权限、I/O、循环)与走到 `/` 仍无解一律拒
   * (`output_unresolvable`),不得把无法验证的组件当普通字面路径放行。
   */
  const assertNotAlias = async (p: string): Promise<void> => {
    const parts = compsOf(p);
    if (parts === null) throw new KwError('E_REAL_CORPUS_GATE', { reason: 'output_alias' });
    for (let n = parts.length; n >= 0; n--) {
      const head = '/' + parts.slice(0, n).join('/');
      let real: string;
      try {
        real = await base.realpath(head);
      } catch (e) {
        if (e instanceof FsNotFoundError) continue;
        throw new KwError('E_REAL_CORPUS_GATE', { reason: 'output_unresolvable' });
      }
      const full = '/' + [...(compsOf(real) ?? []), ...parts.slice(n)].join('/');
      // MUTATION-ANCHOR: M-S53-OUTPUT-ALIAS(去掉 -> data_dir 子目录预置为指向语料根的符号链接时,快照写入落进语料根)
      if (relOf(full) !== null) throw new KwError('E_REAL_CORPUS_GATE', { reason: 'output_alias' });
      return;
    }
    throw new KwError('E_REAL_CORPUS_GATE', { reason: 'output_unresolvable' });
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
      if (await outside(p)) return base.lstat(p);
      return lite(lookup(p));
    },
    async realpath(p) {
      if (await outside(p)) return base.realpath(p);
      const rel = relOf(p);
      if (rel === null || rel === 'bad') throw new FsNotFoundError(p);
      lookup(p); // 缺失 -> FsNotFoundError
      return '/' + [...rootParts, ...(rel === '' ? [] : rel.split('/'))].join('/');
    },
    async opendir(p): Promise<DirHandle> {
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
      if (await outside(p)) return base.open(p, mode, perm);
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
      if (insideEither(from, to)) throw erofs();
      await assertNotAlias(from);
      await assertNotAlias(to);
      return base.rename(from, to);
    },
    async link(from, to) {
      if (insideEither(from, to)) throw erofs();
      await assertNotAlias(from);
      await assertNotAlias(to);
      return base.link(from, to);
    },
    async unlink(p) {
      if (relOf(p) !== null) throw erofs();
      await assertNotAlias(p);
      return base.unlink(p);
    },
    async mkdir(p, mode) {
      if (relOf(p) !== null) throw erofs();
      await assertNotAlias(p);
      return base.mkdir(p, mode);
    },
    async rmdir(p) {
      if (relOf(p) !== null) throw erofs();
      await assertNotAlias(p);
      return base.rmdir(p);
    },
    async chmod(p, mode) {
      if (relOf(p) !== null) throw erofs();
      await assertNotAlias(p);
      return base.chmod(p, mode);
    },
    async fsyncDir(p) {
      if (relOf(p) !== null) throw erofs();
      await assertNotAlias(p);
      return base.fsyncDir(p);
    },
  };
  return Object.freeze(fs);
}
