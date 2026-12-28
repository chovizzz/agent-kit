import type {
  DirEntryLite,
  DirHandle,
  FsKind,
  FsPort,
  OpenMode,
  StatLite,
} from '../../src/ports/fs.js';
import { FsExistsError, FsNotFoundError } from '../../src/ports/fs.js';

type MNode = {
  id: number;
  kind: FsKind;
  mode: number;
  uid: number;
  mtime: bigint;
  data: Uint8Array;
  children: Map<string, MNode>;
  target: string;
  /** 指向本节点的目录项个数(硬链接数)。 */
  nlink: number;
};

type Resolved = { node: MNode; parent: MNode | null; name: string; real: string[] };

/**
 * 内存文件系统:语义贴近 POSIX(中间符号链接被跟随、lstat 不跟随末级、open(read) 拒绝末级链接)。
 * 只在测试里用:T0/T1/T2 全跑在它上面,避免 /tmp 权限与平台差异;NodeFs 另有一份契约套件。
 */
export class MemFs implements FsPort {
  private nextId = 1;
  private clock = 1n;
  readonly root: MNode;
  private readonly fds = new Map<number, { node: MNode; pos: number; write: boolean }>();
  private nextFd = 3;
  private dirHandles = 0;
  /** 打开着的句柄(文件 fd 与目录句柄)引用的节点编号 -> 引用数。被引用的 inode 不会被回收复用(POSIX 语义)。 */
  private readonly heldIds = new Map<number, number>();
  /** `reuseIdentity` 登记的编号:下一次分配节点时复用(若那时它已被回收)。 */
  private reuseNext: number | null = null;

  constructor(readonly uid = 1000) {
    this.root = this.mk('dir', 0o755, 0);
  }

  private mk(kind: FsKind, mode: number, uid: number): MNode {
    const want = this.reuseNext;
    this.reuseNext = null;
    return {
      id: want !== null && !this.live(want) ? want : this.nextId++,
      kind,
      mode,
      uid,
      mtime: this.clock++,
      data: new Uint8Array(0),
      children: new Map(),
      target: '',
      nlink: 1,
    };
  }

  /** 该编号的 inode 还没被回收:仍有目录项指向它(从根可达),或仍有打开的句柄引用它。 */
  private live(id: number): boolean {
    if (this.heldIds.has(id)) return true;
    const seen = new Set<MNode>();
    const rec = (n: MNode): boolean => {
      if (n.id === id) return true;
      if (seen.has(n)) return false;
      seen.add(n);
      for (const c of n.children.values()) if (rec(c)) return true;
      return false;
    };
    return rec(this.root);
  }
  private hold(n: MNode): void {
    this.heldIds.set(n.id, (this.heldIds.get(n.id) ?? 0) + 1);
  }
  private unhold(n: MNode): void {
    const k = (this.heldIds.get(n.id) ?? 0) - 1;
    if (k > 0) this.heldIds.set(n.id, k);
    else this.heldIds.delete(n.id);
  }

  private comps(p: string): string[] {
    if (!p.startsWith('/')) throw new Error(`MemFs: path must be absolute: ${p}`);
    return p.split('/').filter((c) => c.length > 0);
  }

  private resolve(p: string, followLast: boolean, hops = { n: 0 }): Resolved {
    const parts = this.comps(p);
    let cur = this.root;
    let parent: MNode | null = null;
    let real: string[] = [];
    for (let i = 0; i < parts.length; i++) {
      const name = parts[i] as string;
      if (cur.kind !== 'dir') throw new FsNotFoundError(p);
      if (name === '.') continue;
      if (name === '..') {
        real = real.slice(0, -1);
        cur = this.resolve('/' + real.join('/'), true, hops).node;
        continue;
      }
      const child = cur.children.get(name);
      if (!child) throw new FsNotFoundError(p);
      const last = i === parts.length - 1;
      if (child.kind === 'symlink' && (!last || followLast)) {
        if (++hops.n > 40) throw new Error('ELOOP');
        const tgt = child.target.startsWith('/')
          ? child.target
          : '/' + [...real, child.target].join('/');
        const rest = parts.slice(i + 1);
        const joined = tgt + (rest.length ? '/' + rest.join('/') : '');
        return this.resolve(joined, followLast, hops);
      }
      parent = cur;
      cur = child;
      real = [...real, name];
      if (last) return { node: cur, parent, name, real };
    }
    return { node: cur, parent, name: real[real.length - 1] ?? '', real };
  }

  private lite(n: MNode): StatLite {
    return {
      dev: '1',
      ino: String(n.id),
      kind: n.kind,
      mode: n.mode,
      uid: n.uid,
      size: n.kind === 'file' ? n.data.length : 0,
      mtimeNs: n.mtime,
      nlink: n.nlink,
    };
  }

  // ---- 测试辅助 ----
  /**
   * 深拷贝整棵树(保留 inode 编号、硬链接共享、mtime 与计数器),供「同一前缀状态上反复做不同分叉」的用例使用,
   * 省去每个分叉重做相同的前置步骤。只允许在无打开句柄时调用(句柄属于原实例,不随拷贝带走)。
   * 数据缓冲区在本类里从不就地改写(写入一律换新数组),拷贝时各自 slice 一份,分叉之间互不可见。
   */
  clone(): MemFs {
    if (this.fds.size > 0 || this.dirHandles > 0) throw new Error('MemFs.clone: open handles');
    const c = new MemFs(this.uid);
    const seen = new Map<MNode, MNode>();
    const cp = (n: MNode): MNode => {
      const hit = seen.get(n);
      if (hit !== undefined) return hit;
      const m: MNode = { ...n, data: n.data.slice(), children: new Map() };
      seen.set(n, m);
      for (const [k, v] of n.children) m.children.set(k, cp(v));
      return m;
    };
    (c as { root: MNode }).root = cp(this.root);
    c.nextId = this.nextId;
    c.clock = this.clock;
    c.nextFd = this.nextFd;
    c.reuseNext = this.reuseNext;
    return c;
  }
  /**
   * 模拟文件系统回收并复用 inode:下一次分配的节点(mkdir / mkdirp / writeFile / 新建文件 / 符号链接)取 `identity`
   * (`1:<编号>`,取自 `identity()`)的编号,前提是那时这个 inode 已被回收(没有目录项指向它,也没有打开的句柄引用它);
   * 未回收则照常分配新编号。登记只对下一次分配有效。
   */
  reuseIdentity(identity: string): void {
    const m = /^1:(\d+)$/.exec(identity);
    const n = m === null ? 0 : Number(m[1]);
    // 只认已分配过的编号:未分配的编号若被登记,之后的正常分配会再给出同一编号,两个存活节点同 inode
    // MUTATION-ANCHOR: M-MEMFS-REUSE-RANGE
    if (n < 1 || n >= this.nextId) throw new Error(`MemFs.reuseIdentity: ${identity}`);
    this.reuseNext = n;
  }
  /** 符号链接自身记录的目标(不跟随);不是符号链接 -> 抛。 */
  linkTarget(p: string): string {
    const n = this.resolve(p, false).node;
    if (n.kind !== 'symlink') throw new Error(`MemFs.linkTarget: ${p}`);
    return n.target;
  }
  /** 当前仍未关闭的句柄数(文件 fd + 目录句柄):用于断言「不泄漏」。 */
  openHandleCount(): number {
    return this.fds.size + this.dirHandles;
  }
  mkdirp(p: string, mode = 0o755): void {
    let cur = this.root;
    for (const c of this.comps(p)) {
      let ch = cur.children.get(c);
      if (!ch) {
        ch = this.mk('dir', mode, this.uid);
        cur.children.set(c, ch);
      }
      if (ch.kind === 'symlink') ch = this.resolve(p, true).node;
      cur = ch;
    }
  }
  writeFile(p: string, data: Uint8Array | string, mode = 0o644): void {
    const parts = this.comps(p);
    const name = parts.pop() as string;
    this.mkdirp('/' + parts.join('/'));
    const dir = this.resolve('/' + parts.join('/'), true).node;
    const n = this.mk('file', mode, this.uid);
    n.data = typeof data === 'string' ? new TextEncoder().encode(data) : data.slice();
    const old = dir.children.get(name);
    if (old !== undefined) old.nlink--;
    dir.children.set(name, n);
  }
  symlink(target: string, p: string): void {
    const parts = this.comps(p);
    const name = parts.pop() as string;
    this.mkdirp('/' + parts.join('/'));
    const dir = this.resolve('/' + parts.join('/'), true).node;
    const n = this.mk('symlink', 0o777, this.uid);
    n.target = target;
    dir.children.set(name, n);
  }
  mkfifo(p: string): void {
    const parts = this.comps(p);
    const name = parts.pop() as string;
    this.mkdirp('/' + parts.join('/'));
    const dir = this.resolve('/' + parts.join('/'), true).node;
    dir.children.set(name, this.mk('fifo', 0o644, this.uid));
  }
  setMode(p: string, mode: number): void {
    this.resolve(p, false).node.mode = mode;
  }
  setUid(p: string, uid: number): void {
    this.resolve(p, false).node.uid = uid;
  }
  removeTree(p: string): void {
    const r = this.resolve(p, false);
    r.parent?.children.delete(r.name);
  }
  exists(p: string): boolean {
    try {
      this.resolve(p, false);
      return true;
    } catch {
      return false;
    }
  }
  readBytes(p: string): Uint8Array {
    const n = this.resolve(p, true).node;
    return n.data.slice();
  }
  readText(p: string): string {
    return new TextDecoder().decode(this.readBytes(p));
  }
  /** 就地改一个字节(不改 mtime 之外的任何东西),用来模拟封存后篡改。 */
  flipByte(p: string, at = 0): void {
    const n = this.resolve(p, true).node;
    const d = n.data.slice();
    d[at] = ((d[at] ?? 0) ^ 0xff) & 0xff;
    n.data = d;
    n.mtime = this.clock++;
  }
  overwrite(p: string, data: Uint8Array | string): void {
    const n = this.resolve(p, true).node;
    n.data = typeof data === 'string' ? new TextEncoder().encode(data) : data.slice();
    n.mtime = this.clock++;
  }
  list(p: string): string[] {
    const n = this.resolve(p, true).node;
    return [...n.children.keys()].sort();
  }
  /** 递归列出所有文件(相对 p),含目录名带尾斜杠。 */
  walk(p: string): string[] {
    const out: string[] = [];
    const rec = (n: MNode, prefix: string): void => {
      for (const [k, v] of [...n.children.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
        if (v.kind === 'dir') {
          out.push(prefix + k + '/');
          rec(v, prefix + k + '/');
        } else out.push(prefix + k);
      }
    };
    rec(this.resolve(p, true).node, '');
    return out;
  }
  identity(p: string, follow = false): string {
    return `1:${this.resolve(p, follow).node.id}`;
  }
  modeOf(p: string): number {
    return this.resolve(p, false).node.mode;
  }

  // ---- FsPort ----
  async lstat(p: string): Promise<StatLite> {
    return this.lite(this.resolve(p, false).node);
  }
  async realpath(p: string): Promise<string> {
    return '/' + this.resolve(p, true).real.join('/');
  }
  async opendir(p: string): Promise<DirHandle> {
    const r = this.resolve(p, false);
    if (r.node.kind === 'symlink') throw new Error('ELOOP');
    if (r.node.kind !== 'dir') throw new Error('ENOTDIR');
    const n = r.node;
    this.dirHandles++;
    this.hold(n);
    let closed = false;
    return {
      identity: `1:${n.id}`,
      readdir: async (): Promise<DirEntryLite[]> =>
        [...n.children.entries()].map(([name, c]) => ({ name, kind: c.kind })),
      close: async (): Promise<void> => {
        if (closed) return;
        closed = true;
        this.dirHandles--;
        this.unhold(n);
      },
    };
  }
  async open(p: string, mode: OpenMode, perm = 0o600): Promise<number> {
    if (mode === 'read') {
      const r = this.resolve(p, false);
      if (r.node.kind === 'symlink') throw new Error('ELOOP');
      const fd = this.nextFd++;
      this.fds.set(fd, { node: r.node, pos: 0, write: false });
      this.hold(r.node);
      return fd;
    }
    if (mode === 'append') {
      const r = this.resolve(p, false);
      if (r.node.kind === 'symlink') throw new Error('ELOOP');
      if (r.node.kind !== 'file') throw new Error('EISDIR/ENXIO');
      const fd = this.nextFd++;
      this.fds.set(fd, { node: r.node, pos: 0, write: true });
      this.hold(r.node);
      return fd;
    }
    const parts = this.comps(p);
    const name = parts.pop() as string;
    const dir = this.resolve('/' + parts.join('/'), true).node;
    if (dir.children.has(name)) throw new FsExistsError(p);
    const n = this.mk('file', perm, this.uid);
    dir.children.set(name, n);
    const fd = this.nextFd++;
    this.fds.set(fd, { node: n, pos: 0, write: true });
    this.hold(n);
    return fd;
  }
  private fdEnt(fd: number): { node: MNode; pos: number; write: boolean } {
    const e = this.fds.get(fd);
    if (!e) throw new Error(`bad fd ${fd}`);
    return e;
  }
  async fstat(fd: number): Promise<StatLite> {
    return this.lite(this.fdEnt(fd).node);
  }
  async read(fd: number, len: number): Promise<Uint8Array> {
    const e = this.fdEnt(fd);
    if (e.node.kind !== 'file') throw new Error('EISDIR/ENXIO');
    const out = e.node.data.slice(e.pos, e.pos + len);
    e.pos += out.length;
    return out;
  }
  async close(fd: number): Promise<void> {
    const e = this.fds.get(fd);
    if (e !== undefined) this.unhold(e.node);
    this.fds.delete(fd);
  }
  async write(fd: number, data: Uint8Array): Promise<void> {
    const e = this.fdEnt(fd);
    if (!e.write) throw new Error('EBADF');
    const nd = new Uint8Array(e.node.data.length + data.length);
    nd.set(e.node.data, 0);
    nd.set(data, e.node.data.length);
    e.node.data = nd;
    e.node.mtime = this.clock++;
  }
  async fsync(fd: number): Promise<void> {
    this.fdEnt(fd);
  }
  async ftruncate(fd: number, len: number): Promise<void> {
    const e = this.fdEnt(fd);
    if (!e.write) throw new Error('EBADF');
    e.node.data = e.node.data.slice(0, len);
    e.node.mtime = this.clock++;
  }
  async rename(from: string, to: string): Promise<void> {
    const src = this.resolve(from, false);
    if (!src.parent) throw new Error('EINVAL');
    const parts = this.comps(to);
    const name = parts.pop() as string;
    const dstDir = this.resolve('/' + parts.join('/'), true).node;
    const existing = dstDir.children.get(name);
    if (existing === src.node) return; // POSIX:源与目标是同一 inode(含自重命名)-> no-op,两个名字都保留,nlink 不变
    if (existing && existing.kind === 'dir' && existing.children.size > 0)
      throw new Error('ENOTEMPTY');
    if (existing) existing.nlink--;
    src.parent.children.delete(src.name);
    dstDir.children.set(name, src.node);
  }
  async link(from: string, to: string): Promise<void> {
    const src = this.resolve(from, false).node;
    const parts = this.comps(to);
    const name = parts.pop() as string;
    const dstDir = this.resolve('/' + parts.join('/'), true).node;
    if (dstDir.children.has(name)) throw new FsExistsError(to);
    src.nlink++;
    dstDir.children.set(name, src);
  }
  async unlink(p: string): Promise<void> {
    const r = this.resolve(p, false);
    if (r.node.kind === 'dir' || !r.parent) throw new Error('EISDIR');
    r.node.nlink--;
    r.parent.children.delete(r.name);
  }
  async mkdir(p: string, mode: number): Promise<void> {
    const parts = this.comps(p);
    const name = parts.pop() as string;
    const dir = this.resolve('/' + parts.join('/'), true).node;
    if (dir.children.has(name)) throw new FsExistsError(p);
    dir.children.set(name, this.mk('dir', mode, this.uid));
  }
  async rmdir(p: string): Promise<void> {
    const r = this.resolve(p, false);
    if (r.node.kind !== 'dir' || r.node.children.size > 0 || !r.parent)
      throw new Error('ENOTEMPTY');
    r.parent.children.delete(r.name);
  }
  async chmod(p: string, mode: number): Promise<void> {
    this.resolve(p, true).node.mode = mode;
  }
  async fsyncDir(p: string): Promise<void> {
    this.resolve(p, true);
  }
}
