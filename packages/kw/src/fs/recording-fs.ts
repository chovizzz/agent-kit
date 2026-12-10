import type { DirHandle, FsPort, OpenMode, StatLite } from '../ports/fs.js';

export type FsEvent = {
  op: string;
  path: string; // 请求路径(fd 类操作为其打开时的路径)
  /** open / opendir 之后记录被打开对象的身份(dev:ino),供「未打开外部对象」断言。 */
  identity?: string;
  /** read 返回的字节数。 */
  bytes?: number;
};

export type FsHook = (ev: { phase: 'before' | 'after'; op: string; path: string }) => Promise<void>;

/**
 * RecordingFs:任意 FsPort 的包装(CONTRACT §3.1)。记录每一次调用的请求路径、被打开对象的身份与读字节数,
 * 并提供钩子供测试在任意操作前后换文件 / 注入失败。记录只在包装层,不改变被包装端口的行为。
 */
export class RecordingFs implements FsPort {
  readonly events: FsEvent[] = [];
  bytesRead = 0;
  private hook: FsHook | undefined;
  private readonly fdPath = new Map<number, string>();

  constructor(private readonly inner: FsPort) {}

  setHook(h: FsHook | undefined): void {
    this.hook = h;
  }
  clear(): void {
    this.events.length = 0;
    this.bytesRead = 0;
  }
  ops(op: string): FsEvent[] {
    return this.events.filter((e) => e.op === op);
  }
  /** 请求路径位于 prefix 之下(或等于)的全部事件。 */
  touching(prefix: string): FsEvent[] {
    return this.events.filter((e) => e.path === prefix || e.path.startsWith(prefix + '/'));
  }
  identitiesOpened(): string[] {
    return this.events
      .filter((e) => (e.op === 'open' || e.op === 'opendir') && e.identity !== undefined)
      .map((e) => e.identity as string);
  }

  private async around<T>(op: string, path: string, f: () => Promise<T>): Promise<T> {
    if (this.hook) await this.hook({ phase: 'before', op, path });
    const r = await f();
    if (this.hook) await this.hook({ phase: 'after', op, path });
    return r;
  }

  lstat(p: string): Promise<StatLite> {
    this.events.push({ op: 'lstat', path: p });
    return this.around('lstat', p, () => this.inner.lstat(p));
  }
  realpath(p: string): Promise<string> {
    this.events.push({ op: 'realpath', path: p });
    return this.around('realpath', p, () => this.inner.realpath(p));
  }
  async opendir(p: string): Promise<DirHandle> {
    const ev: FsEvent = { op: 'opendir', path: p };
    this.events.push(ev);
    // 身份在「after」钩子之前入账;钩子注入失败时关掉调用方拿不到的句柄(与 open 对齐)
    let opened: DirHandle | undefined;
    try {
      return await this.around('opendir', p, async () => {
        const h = await this.inner.opendir(p);
        opened = h;
        ev.identity = h.identity;
        return {
          identity: h.identity,
          readdir: async () => {
            this.events.push({ op: 'readdir', path: p, identity: h.identity });
            return this.around('readdir', p, () => h.readdir());
          },
          close: () => h.close(),
        };
      });
    } catch (e) {
      if (opened !== undefined) await opened.close().catch(() => undefined);
      throw e;
    }
  }
  async open(p: string, mode: OpenMode, perm?: number): Promise<number> {
    const ev: FsEvent = { op: 'open', path: p };
    this.events.push(ev);
    // 身份在「after」钩子之前入账:钩子注入失败时,已发生的 open 仍可被「未打开外部对象」断言看到
    let opened: number | undefined;
    try {
      return await this.around('open', p, async () => {
        const fd = await this.inner.open(p, mode, perm);
        opened = fd;
        this.fdPath.set(fd, p);
        const st = await this.inner.fstat(fd);
        ev.identity = `${st.dev}:${st.ino}`;
        return fd;
      });
    } catch (e) {
      if (opened !== undefined) {
        // 调用方拿不到这个句柄:关掉,避免泄漏
        this.fdPath.delete(opened);
        await this.inner.close(opened).catch(() => undefined);
      }
      throw e;
    }
  }
  fstat(fd: number): Promise<StatLite> {
    const p = this.fdPath.get(fd) ?? `fd:${fd}`;
    this.events.push({ op: 'fstat', path: p });
    return this.around('fstat', p, () => this.inner.fstat(fd));
  }
  async read(fd: number, len: number): Promise<Uint8Array> {
    const p = this.fdPath.get(fd) ?? `fd:${fd}`;
    // 字节数在「after」钩子之前入账(同 open)
    return this.around('read', p, async () => {
      const r = await this.inner.read(fd, len);
      this.bytesRead += r.length;
      this.events.push({ op: 'read', path: p, bytes: r.length });
      return r;
    });
  }
  async close(fd: number): Promise<void> {
    const p = this.fdPath.get(fd) ?? `fd:${fd}`;
    this.events.push({ op: 'close', path: p });
    await this.around('close', p, () => this.inner.close(fd));
    this.fdPath.delete(fd);
  }
  write(fd: number, data: Uint8Array): Promise<void> {
    const p = this.fdPath.get(fd) ?? `fd:${fd}`;
    this.events.push({ op: 'write', path: p, bytes: data.length });
    return this.around('write', p, () => this.inner.write(fd, data));
  }
  fsync(fd: number): Promise<void> {
    const p = this.fdPath.get(fd) ?? `fd:${fd}`;
    this.events.push({ op: 'fsync', path: p });
    return this.around('fsync', p, () => this.inner.fsync(fd));
  }
  ftruncate(fd: number, len: number): Promise<void> {
    const p = this.fdPath.get(fd) ?? `fd:${fd}`;
    this.events.push({ op: 'ftruncate', path: p, bytes: len });
    return this.around('ftruncate', p, () => this.inner.ftruncate(fd, len));
  }
  rename(from: string, to: string): Promise<void> {
    this.events.push({ op: 'rename', path: from });
    return this.around('rename', from, () => this.inner.rename(from, to));
  }
  link(from: string, to: string): Promise<void> {
    this.events.push({ op: 'link', path: to });
    return this.around('link', to, () => this.inner.link(from, to));
  }
  unlink(p: string): Promise<void> {
    this.events.push({ op: 'unlink', path: p });
    return this.around('unlink', p, () => this.inner.unlink(p));
  }
  mkdir(p: string, mode: number): Promise<void> {
    this.events.push({ op: 'mkdir', path: p });
    return this.around('mkdir', p, () => this.inner.mkdir(p, mode));
  }
  rmdir(p: string): Promise<void> {
    this.events.push({ op: 'rmdir', path: p });
    return this.around('rmdir', p, () => this.inner.rmdir(p));
  }
  chmod(p: string, mode: number): Promise<void> {
    this.events.push({ op: 'chmod', path: p });
    return this.around('chmod', p, () => this.inner.chmod(p, mode));
  }
  fsyncDir(p: string): Promise<void> {
    this.events.push({ op: 'fsyncDir', path: p });
    return this.around('fsyncDir', p, () => this.inner.fsyncDir(p));
  }
}
