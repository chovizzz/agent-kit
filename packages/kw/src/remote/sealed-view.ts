/**
 * 封存字节的只读文件视图(CONTRACT §20.13a 第 2 条):`kw publish` 的发布状态机要在 PRECHECK ① 核对快照,
 * 但上传侧禁止按路径重读。这里把经 `openSealed` 读出的一棵子树(快照目录)装成一个只读 `FsPort`:
 * 只回答 lstat / realpath / opendir / open(read) / fstat / read / close,任何写类操作一律抛错。
 * 字节在构造时复制一份,之后不碰底层文件系统。
 */
import { FsNotFoundError } from '../ports/fs.js';
import type { DirHandle, FsKind, FsPort, StatLite } from '../ports/fs.js';

type Node = { kind: 'dir'; ino: number } | { kind: 'file'; ino: number; bytes: Uint8Array };

const refuse = (): Promise<never> => Promise.reject(new Error('EROFS'));

/**
 * `root`:视图里的绝对路径(如 `/kw-sealed/staged/<id>`);`files`:相对 `root` 的路径 -> 字节。
 * 中间目录按路径自动补出;路径必须是规范相对路径(无空分量、无 `.` / `..`)。
 */
export function sealedTreeFs(root: string, files: ReadonlyMap<string, Uint8Array>): FsPort {
  const nodes = new Map<string, Node>();
  let ino = 1;
  const addDir = (p: string): void => {
    if (!nodes.has(p)) nodes.set(p, { kind: 'dir', ino: ino++ });
  };
  const parts0 = root.split('/').filter((c) => c.length > 0);
  for (let k = 0; k <= parts0.length; k++) addDir('/' + parts0.slice(0, k).join('/'));
  for (const [rel, bytes] of files) {
    const parts = rel.split('/');
    if (parts.some((c) => c.length === 0 || c === '.' || c === '..'))
      throw new Error('sealed_view_path');
    let cur = root;
    for (let k = 0; k < parts.length - 1; k++) {
      cur = `${cur}/${parts[k] as string}`;
      addDir(cur);
    }
    const p = `${root}/${rel}`;
    if (nodes.has(p)) throw new Error('sealed_view_path');
    nodes.set(p, { kind: 'file', ino: ino++, bytes: Uint8Array.from(bytes) });
  }
  const statOf = (n: Node): StatLite => ({
    dev: 'sealed-view',
    ino: String(n.ino),
    kind: n.kind as FsKind,
    mode: n.kind === 'dir' ? 0o500 : 0o400,
    uid: 0,
    size: n.kind === 'file' ? n.bytes.length : 0,
    mtimeNs: 0n,
    nlink: 1,
  });
  const get = (p: string): Node => {
    const n = nodes.get(p);
    if (n === undefined) throw new FsNotFoundError(p);
    return n;
  };
  const fds = new Map<number, { node: Extract<Node, { kind: 'file' }>; off: number }>();
  let nextFd = 1 << 20;
  return {
    async lstat(p) {
      return statOf(get(p));
    },
    async realpath(p) {
      get(p);
      return p;
    },
    async opendir(p): Promise<DirHandle> {
      const n = get(p);
      if (n.kind !== 'dir') throw new Error('ENOTDIR');
      const pre = p === '/' ? '/' : `${p}/`;
      return {
        identity: `sealed-view:${n.ino}`,
        async readdir() {
          const out: Array<{ name: string; kind: FsKind }> = [];
          for (const [k, v] of nodes) {
            if (k === p || !k.startsWith(pre)) continue;
            const rest = k.slice(pre.length);
            if (rest.length === 0 || rest.includes('/')) continue;
            out.push({ name: rest, kind: v.kind });
          }
          return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        },
        async close() {},
      };
    },
    async open(p, mode) {
      if (mode !== 'read') return refuse();
      const n = get(p);
      if (n.kind !== 'file') throw new Error('EISDIR');
      const fd = nextFd++;
      fds.set(fd, { node: n, off: 0 });
      return fd;
    },
    async fstat(fd) {
      const h = fds.get(fd);
      if (h === undefined) throw new Error('EBADF');
      return statOf(h.node);
    },
    async read(fd, len) {
      const h = fds.get(fd);
      if (h === undefined) throw new Error('EBADF');
      const out = h.node.bytes.slice(h.off, h.off + len);
      h.off += out.length;
      return out;
    },
    async close(fd) {
      fds.delete(fd);
    },
    write: refuse,
    fsync: refuse,
    ftruncate: refuse,
    rename: refuse,
    link: refuse,
    unlink: refuse,
    mkdir: refuse,
    rmdir: refuse,
    chmod: refuse,
    fsyncDir: refuse,
  };
}
