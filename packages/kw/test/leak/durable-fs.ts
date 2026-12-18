import type {
  DirEntryLite,
  DirHandle,
  FsKind,
  FsPort,
  OpenMode,
  StatLite,
} from '../../src/ports/fs.js';
import { FsExistsError, FsNotFoundError } from '../../src/ports/fs.js';
import { DirTooLargeError, type LeakFsPort } from '../../src/ports/leak-fs.js';

/** 「杀进程」:该变更类操作起,本实例上的所有操作都抛它,且不生效(撕裂写除外)。 */
export class CrashError extends Error {
  constructor(readonly at: number) {
    super(`CRASH@${at}`);
    this.name = 'CrashError';
  }
}
/** 一次性的 I/O 失败(进程继续)。 */
export class InjectedIoError extends Error {
  constructor(readonly at: number) {
    super(`IO@${at}`);
    this.name = 'InjectedIoError';
  }
}

type Node = {
  id: number;
  kind: FsKind;
  mode: number;
  /** 持久化后的 mode(fsync 才更新)。 */
  dMode: number;
  uid: number;
  data: Buffer;
  /** 持久化后的数据(fsync 才更新)。 */
  dData: Buffer;
  target: Buffer;
  children: Map<string, Node>;
  /** 持久化后的目录项(fsyncDir 才更新)。 */
  dChildren: Map<string, Node>;
  mtime: bigint;
  /** 状态变更时间:任何改动(含恢复 mtime)都前进(工作树见证需要)。 */
  ctime: bigint;
  nlink: number;
};

export type FsEvent = {
  readonly op: string;
  readonly path: string;
  /** 变更类操作的序号(从 1 起);读类操作为 0。 */
  readonly n: number;
  readonly phase: 'before' | 'after';
};

/**
 * 能区分「可见」与「已持久化」的内存文件系统(封存测试用;同时实现 `FsPort` 与 `LeakFsPort`):
 * - 文件数据与 mode 只有 `fsync(fd)` 才持久化;目录项只有 `fsyncDir(dir)` 才持久化;
 * - `crash()` 返回「断电重启后」的新实例:丢弃一切未持久化的东西(未同步的数据 / mode、未同步的目录项);
 * - 变更类操作有序号;`crashAt` 在第 n 个变更起「杀进程」(`tear` 时 write 先落一半:默认只可见、断电即丢;`tearPersist` 时前缀同时已落盘);`failAt` 让第 n 个变更抛一次 I/O 错误;
 * - `hook` 在每个操作前后同步调用(可在其中篡改现场;抛错 = 该操作失败)。
 * 路径按字符串;不跟随符号链接(只在末级出现);`bind` 可把同一目录对象挂到另一个名字下(模拟挂载别名)。
 */
export class DurableFs implements FsPort, LeakFsPort {
  readonly uid = 1000;
  readonly aliases = new Map<string, string>();
  hook: ((e: FsEvent) => void) | null = null;
  crashAt: number | null = null;
  /** 撕裂写:崩溃点是 write 时,前一半字节先进入「可见」数据(未同步,断电后丢失;「全丢」分支)。 */
  tear = false;
  /** 与 `tear` 同用:撕裂的前一半字节同时已落盘(断电重启后仍在;「写入前缀已落盘」分支)。 */
  tearPersist = false;
  failAt: number | null = null;
  dead = false;
  n = 0;
  readonly trace: Array<{ n: number; op: string; path: string }> = [];
  private nextId = 1;
  private clock = 1_000_000n;
  root: Node;
  private readonly fds = new Map<number, { node: Node; path: string; pos: number }>();
  private nextFd = 3;

  constructor() {
    this.root = this.mk('dir', 0o755);
    this.root.dMode = 0o755;
  }

  // ------------------------------------------------------------ 内部
  private tick(): bigint {
    this.clock += 1000n;
    return this.clock;
  }
  private mk(kind: FsKind, mode: number): Node {
    return {
      id: this.nextId++,
      kind,
      mode,
      dMode: mode,
      uid: this.uid,
      data: Buffer.alloc(0),
      dData: Buffer.alloc(0),
      target: Buffer.alloc(0),
      children: new Map(),
      dChildren: new Map(),
      mtime: this.tick(),
      ctime: this.tick(),
      nlink: 1,
    };
  }
  private parts(p: string): string[] {
    return p.split('/').filter((c) => c.length > 0);
  }
  private find(p: string): Node | undefined {
    let cur: Node = this.root;
    for (const c of this.parts(p)) {
      if (cur.kind !== 'dir') return undefined;
      const n = cur.children.get(c);
      if (n === undefined) return undefined;
      cur = n;
    }
    return cur;
  }
  private need(p: string): Node {
    const n = this.find(p);
    if (n === undefined) throw new FsNotFoundError(p);
    return n;
  }
  private parentOf(p: string): { dir: Node; name: string } {
    const ps = this.parts(p);
    const name = ps.pop() as string;
    const dir = this.find('/' + ps.join('/'));
    if (dir === undefined || dir.kind !== 'dir') throw new FsNotFoundError(p);
    return { dir, name };
  }
  private stat(n: Node): StatLite {
    return {
      dev: '1',
      ino: String(n.id),
      kind: n.kind,
      mode: n.mode,
      uid: n.uid,
      size: n.kind === 'file' ? n.data.length : n.kind === 'symlink' ? n.target.length : 0,
      mtimeNs: n.mtime,
      ctimeNs: n.ctime,
      nlink: n.nlink,
    };
  }
  /** 读类操作。 */
  private rd<T>(op: string, path: string, f: () => T): Promise<T> {
    try {
      if (this.dead) throw new CrashError(this.n);
      this.hook?.({ op, path, n: 0, phase: 'before' });
      const r = f();
      this.hook?.({ op, path, n: 0, phase: 'after' });
      return Promise.resolve(r);
    } catch (e) {
      return Promise.reject(e);
    }
  }
  /** 变更类操作:序号、崩溃、一次性 I/O 失败、钩子。 */
  private mut<T>(op: string, path: string, apply: () => T, tearApply?: () => void): Promise<T> {
    try {
      if (this.dead) throw new CrashError(this.n);
      const n = ++this.n;
      this.trace.push({ n, op, path });
      this.hook?.({ op, path, n, phase: 'before' });
      if (this.crashAt === n) {
        this.dead = true;
        if (this.tear) tearApply?.();
        throw new CrashError(n);
      }
      if (this.failAt === n) {
        this.failAt = null;
        throw new InjectedIoError(n);
      }
      const r = apply();
      this.hook?.({ op, path, n, phase: 'after' });
      return Promise.resolve(r);
    } catch (e) {
      return Promise.reject(e);
    }
  }

  // ------------------------------------------------------------ 端口:读
  lstat(p: string): Promise<StatLite> {
    return this.rd('lstat', p, () => this.stat(this.need(p)));
  }
  realpath(p: string): Promise<string> {
    return this.rd('realpath', p, () => {
      this.need(p);
      return this.aliases.get(p) ?? p;
    });
  }
  opendir(p: string): Promise<DirHandle> {
    return this.rd('opendir', p, () => {
      const n = this.need(p);
      if (n.kind !== 'dir') throw new Error('ENOTDIR');
      return {
        identity: `1:${n.id}`,
        readdir: (): Promise<DirEntryLite[]> =>
          this.rd('readdir', p, () =>
            [...n.children.entries()].map(([name, c]) => ({ name, kind: c.kind })),
          ),
        close: (): Promise<void> => Promise.resolve(),
      };
    });
  }
  listdir(p: string, max: number): Promise<string[]> {
    return this.rd('listdir', p, () => {
      const n = this.need(p);
      if (n.kind !== 'dir') throw new Error('ENOTDIR');
      const names = [...n.children.keys()];
      if (names.length > max) throw new DirTooLargeError();
      return names;
    });
  }
  readlink(p: string): Promise<Uint8Array> {
    return this.rd('readlink', p, () => {
      const n = this.need(p);
      if (n.kind !== 'symlink') throw new Error('EINVAL');
      return new Uint8Array(n.target);
    });
  }
  fstat(fd: number): Promise<StatLite> {
    const f = this.fds.get(fd);
    return this.rd('fstat', f?.path ?? '?', () => {
      if (f === undefined) throw new Error('bad fd');
      return this.stat(f.node);
    });
  }
  read(fd: number, len: number): Promise<Uint8Array> {
    const f = this.fds.get(fd);
    return this.rd('read', f?.path ?? '?', () => {
      if (f === undefined) throw new Error('bad fd');
      const out = f.node.data.subarray(f.pos, f.pos + len);
      f.pos += out.length;
      return new Uint8Array(out);
    });
  }
  close(fd: number): Promise<void> {
    this.fds.delete(fd); // 关闭不计数、不受崩溃影响(finally 里的清理不应掩盖原始错误)
    return Promise.resolve();
  }

  // ------------------------------------------------------------ 端口:变更
  open(p: string, mode: OpenMode, perm = 0o600): Promise<number> {
    if (mode === 'read') {
      return this.rd('open:read', p, () => {
        const n = this.need(p);
        if (n.kind !== 'file') throw new Error('ELOOP/EISDIR');
        const fd = this.nextFd++;
        this.fds.set(fd, { node: n, path: p, pos: 0 });
        return fd;
      });
    }
    if (mode === 'append') {
      return this.mut('open:append', p, () => {
        const n = this.need(p);
        if (n.kind !== 'file') throw new Error('ELOOP/EISDIR');
        const fd = this.nextFd++;
        this.fds.set(fd, { node: n, path: p, pos: n.data.length });
        return fd;
      });
    }
    return this.mut('open:create_excl', p, () => {
      const { dir, name } = this.parentOf(p);
      if (dir.children.has(name)) throw new FsExistsError(p);
      const n = this.mk('file', perm);
      dir.children.set(name, n);
      dir.mtime = dir.ctime = this.tick();
      const fd = this.nextFd++;
      this.fds.set(fd, { node: n, path: p, pos: 0 });
      return fd;
    });
  }
  write(fd: number, data: Uint8Array): Promise<void> {
    const f = this.fds.get(fd);
    return this.mut(
      'write',
      f?.path ?? '?',
      () => {
        if (f === undefined) throw new Error('bad fd');
        f.node.data = Buffer.concat([f.node.data, data]);
        f.node.mtime = f.node.ctime = this.tick();
      },
      () => {
        if (f === undefined) return;
        f.node.data = Buffer.concat([f.node.data, data.subarray(0, Math.floor(data.length / 2))]);
        if (this.tearPersist) f.node.dData = Buffer.from(f.node.data);
      },
    );
  }
  fsync(fd: number): Promise<void> {
    const f = this.fds.get(fd);
    return this.mut('fsync', f?.path ?? '?', () => {
      if (f === undefined) throw new Error('bad fd');
      f.node.dData = Buffer.from(f.node.data);
      f.node.dMode = f.node.mode;
    });
  }
  ftruncate(fd: number, len: number): Promise<void> {
    const f = this.fds.get(fd);
    return this.mut('ftruncate', f?.path ?? '?', () => {
      if (f === undefined) throw new Error('bad fd');
      f.node.data = f.node.data.subarray(0, len);
      f.node.mtime = f.node.ctime = this.tick();
    });
  }
  rename(from: string, to: string): Promise<void> {
    return this.mut('rename', to, () => {
      const a = this.parentOf(from);
      const node = a.dir.children.get(a.name);
      if (node === undefined) throw new FsNotFoundError(from);
      const b = this.parentOf(to);
      a.dir.children.delete(a.name);
      b.dir.children.set(b.name, node);
      a.dir.mtime = a.dir.ctime = this.tick();
      b.dir.mtime = b.dir.ctime = this.tick();
    });
  }
  link(from: string, to: string): Promise<void> {
    return this.mut('link', to, () => {
      const node = this.need(from);
      const { dir, name } = this.parentOf(to);
      if (dir.children.has(name)) throw new FsExistsError(to);
      node.nlink++;
      dir.children.set(name, node);
      dir.mtime = dir.ctime = this.tick();
    });
  }
  unlink(p: string): Promise<void> {
    return this.mut('unlink', p, () => {
      const { dir, name } = this.parentOf(p);
      const node = dir.children.get(name);
      if (node === undefined) throw new FsNotFoundError(p);
      node.nlink--;
      dir.children.delete(name);
      dir.mtime = dir.ctime = this.tick();
    });
  }
  mkdir(p: string, mode: number): Promise<void> {
    return this.mut('mkdir', p, () => {
      const { dir, name } = this.parentOf(p);
      if (dir.children.has(name)) throw new FsExistsError(p);
      dir.children.set(name, this.mk('dir', mode));
      dir.mtime = dir.ctime = this.tick();
    });
  }
  rmdir(p: string): Promise<void> {
    return this.mut('rmdir', p, () => {
      const { dir, name } = this.parentOf(p);
      const node = dir.children.get(name);
      if (node === undefined) throw new FsNotFoundError(p);
      if (node.kind !== 'dir' || node.children.size > 0) throw new Error('ENOTEMPTY');
      dir.children.delete(name);
      dir.mtime = dir.ctime = this.tick();
    });
  }
  chmod(p: string, mode: number): Promise<void> {
    return this.mut('chmod', p, () => {
      const n = this.need(p);
      n.mode = mode;
      n.ctime = this.tick();
    });
  }
  fsyncDir(p: string): Promise<void> {
    return this.mut('fsyncDir', p, () => {
      const n = this.need(p);
      if (n.kind !== 'dir') throw new Error('ENOTDIR');
      n.dChildren = new Map(n.children);
    });
  }

  // ------------------------------------------------------------ 测试辅助(不计数、不触发钩子、立即生效但「未持久化」)
  mkdirp(p: string, mode = 0o755): void {
    let cur: Node = this.root;
    for (const c of this.parts(p)) {
      let n = cur.children.get(c);
      if (n === undefined) {
        n = this.mk('dir', mode);
        cur.children.set(c, n);
      }
      cur = n;
    }
  }
  writeFile(p: string, data: Uint8Array | string, mode = 0o600): void {
    const ps = this.parts(p);
    ps.pop();
    this.mkdirp('/' + ps.join('/'));
    const { dir, name } = this.parentOf(p);
    const n = this.mk('file', mode);
    n.data = Buffer.from(data);
    dir.children.set(name, n);
  }
  /** 同长(或任意长)改写:`keepMtime` 时恢复 mtime(模拟「改完把时间改回去」)。 */
  overwrite(p: string, data: Uint8Array | string, keepMtime = false): void {
    const n = this.need(p);
    const m = n.mtime;
    n.data = Buffer.from(data);
    n.mtime = keepMtime ? m : this.tick();
    n.ctime = this.tick();
  }
  append(p: string, data: Uint8Array | string): void {
    const n = this.need(p);
    n.data = Buffer.concat([n.data, Buffer.from(data)]);
    n.mtime = n.ctime = this.tick();
  }
  /** 换成另一个对象(新 ino)。 */
  replace(p: string, data: Uint8Array | string, mode = 0o600): void {
    this.remove(p);
    this.writeFile(p, data, mode);
  }
  remove(p: string): void {
    const { dir, name } = this.parentOf(p);
    const node = dir.children.get(name);
    if (node !== undefined) node.nlink--;
    dir.children.delete(name);
    dir.mtime = dir.ctime = this.tick();
  }
  renameNow(from: string, to: string): void {
    const a = this.parentOf(from);
    const node = a.dir.children.get(a.name);
    if (node === undefined) throw new FsNotFoundError(from);
    const b = this.parentOf(to);
    a.dir.children.delete(a.name);
    b.dir.children.set(b.name, node);
    a.dir.mtime = a.dir.ctime = this.tick();
    b.dir.mtime = b.dir.ctime = this.tick();
  }
  symlink(p: string, target: string): void {
    const { dir, name } = this.parentOf(p);
    const n = this.mk('symlink', 0o777);
    n.target = Buffer.from(target);
    dir.children.set(name, n);
  }
  /** 把已有对象挂到另一个名字下(目录别名 / 硬链接),不复制。 */
  bind(existing: string, p: string): void {
    const node = this.need(existing);
    const { dir, name } = this.parentOf(p);
    dir.children.set(name, node);
    node.nlink++;
  }
  setMode(p: string, mode: number): void {
    const n = this.need(p);
    n.mode = mode;
    n.dMode = mode;
    n.ctime = this.tick();
  }
  setUid(p: string, uid: number): void {
    this.need(p).uid = uid;
  }
  mtimeOf(p: string): bigint {
    return this.need(p).mtime;
  }
  setMtime(p: string, m: bigint): void {
    const n = this.need(p);
    n.mtime = m;
    n.ctime = this.tick();
  }
  exists(p: string): boolean {
    return this.find(p) !== undefined;
  }
  kindOf(p: string): FsKind | undefined {
    return this.find(p)?.kind;
  }
  bytes(p: string): Buffer {
    return Buffer.from(this.need(p).data);
  }
  text(p: string): string {
    return this.bytes(p).toString('utf8');
  }
  modeOf(p: string): number {
    return this.need(p).mode;
  }
  names(p: string): string[] {
    const n = this.need(p);
    return [...n.children.keys()].sort();
  }
  /** 递归列出 p 下的全部条目(相对名;目录带 `/` 后缀),排序。 */
  walk(p: string): string[] {
    const out: string[] = [];
    const rec = (n: Node, prefix: string): void => {
      for (const [k, v] of [...n.children.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
        if (v.kind === 'dir') {
          out.push(`${prefix}${k}/`);
          rec(v, `${prefix}${k}/`);
        } else out.push(`${prefix}${k}`);
      }
    };
    rec(this.need(p), '');
    return out;
  }

  /** 把当前可见状态全部标为已持久化(搭建场景之后调用)。 */
  commit(): void {
    const seen = new Set<Node>();
    const rec = (n: Node): void => {
      if (seen.has(n)) return;
      seen.add(n);
      n.dData = Buffer.from(n.data);
      n.dMode = n.mode;
      n.dChildren = new Map(n.children);
      for (const c of n.children.values()) rec(c);
    };
    rec(this.root);
  }

  /** 可见状态与已持久化状态不一致的路径(空数组 = 此刻断电也不丢任何东西)。 */
  undurable(): string[] {
    const out: string[] = [];
    const seen = new Set<Node>();
    const rec = (n: Node, path: string): void => {
      if (seen.has(n)) return;
      seen.add(n);
      if (n.kind === 'file') {
        if (!n.data.equals(n.dData)) out.push(`${path}#data`);
        if (n.mode !== n.dMode) out.push(`${path}#mode`);
        return;
      }
      if (n.kind !== 'dir') return;
      const vis = [...n.children.keys()].sort().join('\0');
      const dur = [...n.dChildren.keys()].sort().join('\0');
      const same = [...n.children].every(([k, v]) => n.dChildren.get(k) === v);
      if (vis !== dur || !same) out.push(`${path}/#entries`);
      for (const [k, v] of n.children) rec(v, `${path}/${k}`);
    };
    rec(this.root, '');
    return out;
  }

  /** 断电重启:只保留已持久化的东西(新实例,计数 / 钩子 / 崩溃设置清零)。 */
  crash(): DurableFs {
    const next = new DurableFs();
    next.nextId = this.nextId;
    next.clock = this.clock;
    const map = new Map<Node, Node>();
    const refs = new Map<Node, number>();
    const clone = (n: Node): Node => {
      const hit = map.get(n);
      if (hit !== undefined) return hit;
      const c: Node = {
        ...n,
        data: Buffer.from(n.dData),
        dData: Buffer.from(n.dData),
        mode: n.dMode,
        children: new Map(),
        dChildren: new Map(),
      };
      map.set(n, c);
      if (n.kind === 'dir') {
        for (const [k, v] of n.dChildren) {
          const cc = clone(v);
          refs.set(cc, (refs.get(cc) ?? 0) + 1);
          c.children.set(k, cc);
          c.dChildren.set(k, cc);
        }
      }
      return c;
    };
    next.root = clone(this.root);
    for (const [c, k] of refs) c.nlink = k;
    return next;
  }
}
