import { createHash } from 'node:crypto';
import type { DirEntryLite, DirHandle, FsKind, StatLite } from '../../src/ports/fs.js';
import { FsNotFoundError } from '../../src/ports/fs.js';
import { DirTooLargeError, type LeakFsPort } from '../../src/ports/leak-fs.js';
import {
  CompiledWords,
  compiledOf,
  DEFAULT_WORD_LIMITS,
  type LeakVocabulary,
  loadWordSources,
  type LoadWordSourcesOptions,
} from '../../src/leakscan/words.js';
import type { LeakRuleTable } from '../../src/leakscan/rules.js';
import type { WordClass } from '../../src/leakscan/types.js';

/** 运行时拼装的合成值:源码里没有任何字面量形态的密钥 / 敏感词(A10)。 */
export const synth = (tag: string, n = 12): string =>
  createHash('sha256').update(`leak-test:${tag}`).digest('hex').slice(0, n);
export const PROBE = `s${synth('secret', 14)}Q`;
export const SAMPLE_A = `Sam${synth('sample-a', 10)}`;
export const SAMPLE_B = `w${synth('sample-b', 9)}Zed`;
export const HOST = `h${synth('host', 8)}.example.invalid`;
/** 方案前缀由字符码拼出:源码里不出现 URL 字面量形态(A10)。 */
export const SCHEME = String.fromCharCode(104, 116, 116, 112, 115, 58, 47, 47);
export const ENDPOINT = `${SCHEME}${HOST}/v1`;
export const MARKER = `m${synth('marker', 10)}X`;

type Node = {
  id: number;
  kind: FsKind;
  mode: number;
  uid: number;
  data: Buffer;
  target: Buffer;
  children: Map<string, Node>;
  mtime: bigint;
  /** 状态变更时间:任何改动(含恢复 mtime、改权限)都前进;用户态不能设回(与真实文件系统一致)。 */
  ctime: bigint;
  nlink: number;
};

export type FsHooks = {
  /** 每次 readdir:返回要给出的名字(可隐去 / 追加)。`call` 从 0 起,按路径计。 */
  readdir?: (path: string, call: number, names: string[]) => string[];
  /** 独立枚举用的 `listdir`(与扫描遍历的 `opendir().readdir()` 是两条路径):同 `readdir` 的约定。 */
  listdir?: (path: string, call: number, names: string[]) => string[];
  /** 每次 read 之前。 */
  beforeRead?: (path: string, call: number) => void;
  /** 每次 read 返回的字节改写(返回更短的数据 = 短读 / 提前 EOF;`call` 与 `beforeRead` 同序)。 */
  readOut?: (path: string, call: number, out: Uint8Array) => Uint8Array;
  /** 每次 fstat 的结果改写(按路径与调用序号)。 */
  fstat?: (path: string, call: number, st: StatLite) => StatLite;
  /** 任意端口调用抛出的错误(带独有标记的异常传播测试)。 */
  throwOn?: (op: string, path: string) => Error | undefined;
};

/** 带符号链接 / 硬链接 / FIFO / 同名替换等能力的内存 LeakFsPort(测试夹具,按字符串路径)。 */
export class LeakMemFs implements LeakFsPort {
  readonly uid = 1000;
  hooks: FsHooks = {};
  /** realpath 改写(别名 / 祖先符号链接的模拟)。 */
  readonly aliases = new Map<string, string>();
  private nextId = 1;
  private clock = 1_000_000n;
  private readonly root: Node;
  private readonly fds = new Map<
    number,
    { node: Node; path: string; pos: number; reads: number; stats: number }
  >();
  private nextFd = 3;
  private readonly readdirCalls = new Map<string, number>();
  private readonly listdirCalls = new Map<string, number>();
  readonly opened: string[] = [];
  /** 每次 listdir 收到的条目上限。 */
  readonly listdirMax: number[] = [];
  /** 每次 read 的请求长度与实际返回字节(验证分块流式读,不整读)。 */
  readonly readLog: Array<{ path: string; len: number; got: number }> = [];
  openFds(): number {
    return this.fds.size;
  }

  constructor() {
    this.root = this.mk('dir', 0o755);
  }
  private mk(kind: FsKind, mode: number): Node {
    return {
      id: this.nextId++,
      kind,
      mode,
      uid: this.uid,
      data: Buffer.alloc(0),
      target: Buffer.alloc(0),
      children: new Map(),
      mtime: (this.clock += 1000n),
      ctime: this.clock,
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
  writeFile(p: string, data: Uint8Array | string, mode = 0o600): Node {
    const { dir, name } = this.parentOf(p);
    const n = this.mk('file', mode);
    n.data = Buffer.from(data);
    dir.children.set(name, n);
    return n;
  }
  /** 同长改写:内容变、size 不变,mtime 前进。 */
  overwrite(p: string, data: Uint8Array | string): void {
    const n = this.need(p);
    n.data = Buffer.from(data);
    n.mtime += 1000n;
    n.ctime = this.tick();
  }
  append(p: string, data: Uint8Array | string): void {
    const n = this.need(p);
    n.data = Buffer.concat([n.data, Buffer.from(data)]);
    n.mtime += 1000n;
    n.ctime = this.tick();
  }
  /** 换成另一个对象(新 ino)。 */
  replace(p: string, data: Uint8Array | string): void {
    this.remove(p);
    this.writeFile(p, data);
  }
  symlink(p: string, target: Uint8Array | string): void {
    const { dir, name } = this.parentOf(p);
    const n = this.mk('symlink', 0o777);
    n.target = Buffer.from(target);
    dir.children.set(name, n);
  }
  setTarget(p: string, target: string): void {
    const n = this.need(p);
    n.target = Buffer.from(target);
    n.mtime += 1000n;
    n.ctime = this.tick();
  }
  special(p: string, kind: 'fifo' | 'socket' | 'device'): void {
    const { dir, name } = this.parentOf(p);
    dir.children.set(name, this.mk(kind, 0o600));
  }
  hardlink(existing: string, p: string): void {
    const n = this.need(existing);
    const { dir, name } = this.parentOf(p);
    dir.children.set(name, n);
    n.nlink++;
    n.ctime = this.tick();
  }
  remove(p: string): void {
    const { dir, name } = this.parentOf(p);
    dir.children.delete(name);
  }
  setMode(p: string, mode: number): void {
    const n = this.need(p);
    n.mode = mode;
    n.ctime = this.tick();
  }
  setUid(p: string, uid: number): void {
    const n = this.need(p);
    n.uid = uid;
    n.ctime = this.tick();
  }
  touch(p: string): void {
    const n = this.need(p);
    n.mtime += 1000n;
    n.ctime = this.tick();
  }
  /** 把 mtime 设回给定值(`utimes` 式的恢复):mtime 回到旧值,但 ctime 照常前进。 */
  restoreMtime(p: string, mtimeNs: bigint): void {
    const n = this.need(p);
    n.mtime = mtimeNs;
    n.ctime = this.tick();
  }
  /** 当前 mtime(测试取旧值用)。 */
  mtimeOf(p: string): bigint {
    return this.need(p).mtime;
  }
  private tick(): bigint {
    return (this.clock += 1000n);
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
  private fail(op: string, p: string): void {
    const e = this.hooks.throwOn?.(op, p);
    if (e !== undefined) throw e;
  }

  lstat(p: string): Promise<StatLite> {
    return this.wrap(() => {
      this.fail('lstat', p);
      return this.stat(this.need(p));
    });
  }
  realpath(p: string): Promise<string> {
    return this.wrap(() => {
      this.fail('realpath', p);
      this.need(p);
      return this.aliases.get(p) ?? p;
    });
  }
  listdir(p: string, max: number): Promise<string[]> {
    return this.wrap(() => {
      this.fail('listdir', p);
      const n = this.need(p);
      if (n.kind !== 'dir') throw new Error('ENOTDIR');
      const call = this.listdirCalls.get(p) ?? 0;
      this.listdirCalls.set(p, call + 1);
      const names = [...n.children.keys()];
      this.listdirMax.push(max);
      const shown = this.hooks.listdir?.(p, call, names) ?? names;
      if (shown.length > max) throw new DirTooLargeError();
      return shown;
    });
  }
  opendir(p: string): Promise<DirHandle> {
    return this.wrap(() => {
      this.fail('opendir', p);
      const n = this.need(p);
      if (n.kind !== 'dir') throw new Error('ENOTDIR');
      return {
        identity: `1:${n.id}`,
        readdir: (): Promise<DirEntryLite[]> => {
          return this.wrap(() => {
            const call = this.readdirCalls.get(p) ?? 0;
            this.readdirCalls.set(p, call + 1);
            const names = [...n.children.keys()];
            const shown = this.hooks.readdir?.(p, call, names) ?? names;
            return shown.map((name) => ({
              name,
              kind: n.children.get(name)?.kind ?? ('file' as FsKind),
            }));
          });
        },
        close(): Promise<void> {
          return Promise.resolve();
        },
      };
    });
  }
  open(p: string): Promise<number> {
    return this.wrap(() => {
      this.fail('open', p);
      const n = this.need(p);
      if (n.kind === 'dir' || n.kind === 'symlink') throw new Error('ELOOP/EISDIR');
      const fd = this.nextFd++;
      this.fds.set(fd, { node: n, path: p, pos: 0, reads: 0, stats: 0 });
      this.opened.push(p);
      return fd;
    });
  }
  fstat(fd: number): Promise<StatLite> {
    return this.wrap(() => {
      const f = this.fds.get(fd);
      if (f === undefined) throw new Error('bad fd');
      this.fail('fstat', f.path);
      const st = this.stat(f.node);
      return this.hooks.fstat?.(f.path, f.stats++, st) ?? st;
    });
  }
  read(fd: number, len: number): Promise<Uint8Array> {
    return this.wrap(() => {
      const f = this.fds.get(fd);
      if (f === undefined) throw new Error('bad fd');
      this.fail('read', f.path);
      const call = f.reads++;
      this.hooks.beforeRead?.(f.path, call);
      const full = f.node.data.subarray(f.pos, f.pos + len);
      const out = this.hooks.readOut?.(f.path, call, full) ?? full;
      f.pos += out.length;
      this.readLog.push({ path: f.path, len, got: out.length });
      return new Uint8Array(out);
    });
  }
  close(fd: number): Promise<void> {
    return this.wrap(() => {
      this.fds.delete(fd);
    });
  }
  readlink(p: string): Promise<Uint8Array> {
    return this.wrap(() => {
      this.fail('readlink', p);
      const n = this.need(p);
      if (n.kind !== 'symlink') throw new Error('EINVAL');
      return new Uint8Array(n.target);
    });
  }
  private wrap<T>(f: () => T): Promise<T> {
    try {
      return Promise.resolve(f());
    } catch (e) {
      return Promise.reject(e);
    }
  }
}

/** 标准夹具:样本文件(合法 0600、无 .git 祖先)+ 六个本地频道根。 */
export const SAMPLES_PATH = '/home/u/words/samples.txt';
export const LOCAL_ROOTS = {
  data_dir: '/w/data',
  storage_root: '/w/store',
  external_out: '/w/out',
  proc_stdout: '/w/cap/stdout.txt',
  proc_stderr: '/w/cap/stderr.txt',
  logs: '/w/logs',
  error_output: '/w/cap/err.txt',
  batch_artifacts: '/w/batch',
  pr_draft: '/w/pr/draft.md',
  tool_worktree: '/repo',
} as const;
export const REMOTE_ROOTS = {
  remote_steps: '/w/rsteps.txt',
  remote_job_log: '/w/rjob.log',
} as const;

export function baseFs(make: () => LeakMemFs = () => new LeakMemFs()): LeakMemFs {
  const fs = make();
  fs.mkdirp('/home/u/words', 0o700);
  fs.writeFile(SAMPLES_PATH, `${SAMPLE_A}\n\n  ${SAMPLE_B}  \n`, 0o600);
  for (const d of [
    '/w/data',
    '/w/store',
    '/w/out',
    '/w/logs',
    '/w/batch',
    '/w/cap',
    '/w/pr',
    '/repo',
  ])
    fs.mkdirp(d);
  for (const f of [
    LOCAL_ROOTS.proc_stdout,
    LOCAL_ROOTS.proc_stderr,
    LOCAL_ROOTS.error_output,
    LOCAL_ROOTS.pr_draft,
    REMOTE_ROOTS.remote_steps,
    REMOTE_ROOTS.remote_job_log,
  ])
    fs.writeFile(f, 'clean text\n');
  return fs;
}

export function loadOpts(
  fs: LeakMemFs,
  o: Partial<LoadWordSourcesOptions> = {},
): LoadWordSourcesOptions {
  return {
    fs,
    samplesPath: SAMPLES_PATH,
    uid: fs.uid,
    keySource: () => PROBE,
    endpoint: ENDPOINT,
    ...o,
  };
}

export const vocabOf = (
  words: ReadonlyArray<{ cls: WordClass; text: string }>,
  ruleTable?: LeakRuleTable,
): CompiledWords => new CompiledWords(words, DEFAULT_WORD_LIMITS, ruleTable);

export const loadVocab = (
  fs: LeakMemFs,
  o: Partial<LoadWordSourcesOptions> = {},
): Promise<LeakVocabulary> => loadWordSources(loadOpts(fs, o));

/** 把字节按给定块大小序列切开(循环使用 sizes)。 */
export function chunked(buf: Uint8Array, sizes: readonly number[]): Uint8Array[] {
  const out: Uint8Array[] = [];
  let at = 0;
  let k = 0;
  while (at < buf.length) {
    const n = Math.max(1, sizes[k++ % sizes.length] as number);
    out.push(buf.subarray(at, at + n));
    at += n;
  }
  return out;
}

/** 用匹配器跑一条流,返回去重排序后的 `rule@offset` 列表。 */
export function runStream(
  vocab: CompiledWords | LeakVocabulary,
  chunks: readonly Uint8Array[],
  builtin = false,
): string[] {
  const seen = new Set<string>();
  const words = vocab instanceof CompiledWords ? vocab : compiledOf(vocab);
  if (words === undefined) throw new Error('not an issued vocabulary');
  const s = words.matcher().stream((id, off) => seen.add(`${id}@${off}`), builtin);
  for (const c of chunks) s.feed(c);
  s.end();
  return [...seen].sort();
}
export const runWhole = (
  vocab: CompiledWords | LeakVocabulary,
  buf: Uint8Array,
  builtin = false,
): string[] => runStream(vocab, [buf], builtin);
