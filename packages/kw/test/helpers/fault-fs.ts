import type { DirHandle, FsPort, OpenMode, StatLite } from '../../src/ports/fs.js';

export class CrashError extends Error {
  constructor(readonly at: number) {
    super(`CRASH@${at}`);
    this.name = 'CrashError';
  }
}
export class InjectedIoError extends Error {
  constructor(readonly at: number) {
    super(`IO@${at}`);
    this.name = 'InjectedIoError';
  }
}

/** `before` 钩子自己抛错:视作崩溃(置 dead、该操作未执行),错误保留 cause,且登记到全局待查表。 */
export class FaultHookError extends Error {
  constructor(
    readonly at: number,
    override readonly cause: unknown,
  ) {
    super(`HOOK@${at}: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'FaultHookError';
  }
}

const pendingHookErrors: FaultHookError[] = [];
/** 取走(并清空)待查的钩子错误;只有专门测钩子行为的用例该调用它。 */
export function drainHookErrors(): FaultHookError[] {
  return pendingHookErrors.splice(0);
}
/** 全局 afterEach(test/setup/fault-hooks.ts)调用:有未取走的钩子错误 -> 抛出,业务代码 catch 吞掉也逃不掉。 */
export function assertNoPendingHookErrors(): void {
  const e = drainHookErrors();
  if (e.length > 0)
    throw new AggregateError(e, `FaultFs before hook threw ${e.length} time(s): ${e[0]?.message}`);
}

const MUTATING = new Set([
  'open:create_excl',
  'open:append',
  'write',
  'fsync',
  'ftruncate',
  'rename',
  'link',
  'unlink',
  'mkdir',
  'rmdir',
  'chmod',
  'fsyncDir',
]);

/**
 * 故障注入包装(两种模式,不可混用):
 *  - `crashAt(n, tear?)`:「杀进程」。第 n 个变更类操作起,本包装上的**所有**操作(含 finally 里的清理)都抛 CrashError、不生效;
 *    tear=true 且该操作是 write 时,先写入前一半字节再死(撕裂行)。
 *  - `failWhen(pred)`:「I/O 失败」。命中时抛一次 InjectedIoError,进程继续(finally 清理照跑)。
 */
export class FaultFs implements FsPort {
  count = 0;
  readonly trace: Array<{ n: number; op: string; path: string }> = [];
  private crashN: number | null = null;
  private tear = false;
  dead = false;
  private crashPred: ((op: string, path: string) => boolean) | null = null;
  private failPred: ((op: string, path: string) => boolean) | null = null;
  private readonly fdPath = new Map<number, string>();
  /** 每个变更类操作之前的钩子(测试用来在特定点篡改现场)。 */
  before: ((op: string, path: string) => void | Promise<void>) | null = null;
  /** 钩子抛过错则记在这里(与全局待查表同一个对象)。 */
  hookError: FaultHookError | null = null;

  constructor(readonly inner: FsPort) {}

  /** 钩子抛过错 -> 抛出它(并把它从全局待查表移除,避免重复报红)。 */
  assertNoHookError(): void {
    const he = this.hookError;
    if (he === null) return;
    const i = pendingHookErrors.indexOf(he);
    if (i >= 0) pendingHookErrors.splice(i, 1);
    throw he;
  }

  crashAt(n: number, tear = false): void {
    this.crashN = n;
    this.tear = tear;
  }
  /** 「杀进程」:谓词首次命中的那一次操作起死亡(该操作不生效)。 */
  crashWhen(pred: (op: string, path: string) => boolean): void {
    this.crashPred = pred;
  }
  failWhen(pred: (op: string, path: string) => boolean): void {
    this.failPred = pred;
  }

  private async gate(op: string, path: string, mode?: string): Promise<{ tearNow: boolean }> {
    if (this.dead) throw new CrashError(-1);
    const key = mode === undefined ? op : `${op}:${mode}`;
    if (!MUTATING.has(key)) return { tearNow: false };
    const n = this.count++;
    this.trace.push({ n, op, path });
    if (this.before) {
      try {
        await this.before(op, path);
      } catch (e) {
        // 钩子自己出错 = 测试夹具缺陷:按崩溃处理(该操作未执行),错误登记后由 assertNoHookError / 全局 afterEach 报红
        const he = new FaultHookError(n, e);
        this.dead = true;
        this.hookError ??= he;
        pendingHookErrors.push(he);
        throw he;
      }
    }
    if (this.crashPred && this.crashPred(op, path)) {
      this.dead = true;
      throw new CrashError(n);
    }
    if (this.failPred && this.failPred(op, path)) {
      this.failPred = null;
      throw new InjectedIoError(n);
    }
    if (this.crashN !== null && n >= this.crashN) {
      if (this.tear && op === 'write' && n === this.crashN) return { tearNow: true };
      this.dead = true;
      throw new CrashError(n);
    }
    return { tearNow: false };
  }

  async lstat(p: string): Promise<StatLite> {
    await this.gate('lstat', p);
    return this.inner.lstat(p);
  }
  async realpath(p: string): Promise<string> {
    await this.gate('realpath', p);
    return this.inner.realpath(p);
  }
  async opendir(p: string): Promise<DirHandle> {
    await this.gate('opendir', p);
    return this.inner.opendir(p);
  }
  async open(p: string, mode: OpenMode, perm?: number): Promise<number> {
    await this.gate('open', p, mode);
    const fd = await this.inner.open(p, mode, perm);
    this.fdPath.set(fd, p);
    return fd;
  }
  async fstat(fd: number): Promise<StatLite> {
    if (this.dead) throw new CrashError(-1);
    return this.inner.fstat(fd);
  }
  async read(fd: number, len: number): Promise<Uint8Array> {
    if (this.dead) throw new CrashError(-1);
    return this.inner.read(fd, len);
  }
  async close(fd: number): Promise<void> {
    if (this.dead) throw new CrashError(-1);
    return this.inner.close(fd);
  }
  async write(fd: number, data: Uint8Array): Promise<void> {
    const g = await this.gate('write', this.fdPath.get(fd) ?? '?');
    if (g.tearNow) {
      await this.inner.write(fd, data.slice(0, Math.max(1, Math.floor(data.length / 2))));
      this.dead = true;
      throw new CrashError(this.count - 1);
    }
    return this.inner.write(fd, data);
  }
  async fsync(fd: number): Promise<void> {
    await this.gate('fsync', this.fdPath.get(fd) ?? '?');
    return this.inner.fsync(fd);
  }
  async ftruncate(fd: number, len: number): Promise<void> {
    await this.gate('ftruncate', this.fdPath.get(fd) ?? '?');
    return this.inner.ftruncate(fd, len);
  }
  async rename(a: string, b: string): Promise<void> {
    await this.gate('rename', `${a} -> ${b}`);
    return this.inner.rename(a, b);
  }
  async link(a: string, b: string): Promise<void> {
    await this.gate('link', `${a} -> ${b}`);
    return this.inner.link(a, b);
  }
  async unlink(p: string): Promise<void> {
    await this.gate('unlink', p);
    return this.inner.unlink(p);
  }
  async mkdir(p: string, mode: number): Promise<void> {
    await this.gate('mkdir', p);
    return this.inner.mkdir(p, mode);
  }
  async rmdir(p: string): Promise<void> {
    await this.gate('rmdir', p);
    return this.inner.rmdir(p);
  }
  async chmod(p: string, mode: number): Promise<void> {
    await this.gate('chmod', p);
    return this.inner.chmod(p, mode);
  }
  async fsyncDir(p: string): Promise<void> {
    await this.gate('fsyncDir', p);
    return this.inner.fsyncDir(p);
  }
}
