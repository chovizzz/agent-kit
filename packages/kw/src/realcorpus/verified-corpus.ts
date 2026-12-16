/**
 * `VerifiedCorpus`(CONTRACT §19.2:G2–G5、G7;S5.2):语料锁 + 导出目录 + 全量扫描,**不含**授权、预算、凭据、传输。
 * `kw build --estimate`(S5.2b)只接入这一层:本函数的入参里没有授权材料 / 预算端口 / 凭据 / 传输工厂(类型层拿不到)。
 * 完整闸 `assertRealCorpusGate` 通过 `hooks` 在 G2 之后插入 G1b、在 G4 之后插入 G6,以保持契约的 G10 顺序。
 * 读一次的字节随返回值交给调用方(`files`),校验与扫描不重开文件。
 */
import type { ValidatedConfig } from '../config/types.js';
import { LOCK_FILE_NAME, parseLock } from '../corpus/lock.js';
import type { RealCorpusLock } from '../corpus/lock.js';
import { verifyExportDir } from '../corpus/verify.js';
import { deepFreeze } from '../eval/freeze.js';
import { readSmallFile } from '../fs/util.js';
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import { matchGlob, splitGlob } from '../source/glob.js';
import { assertRootLocation } from './locations.js';
import { scanCorpus } from './scan.js';

export type VerifiedCorpus = {
  readonly lock: RealCorpusLock;
  /** 锁原始字节的 SHA-256(= 带外 pin,已核)。 */
  readonly lockSha256: string;
  /** 路径 -> 字节(读一次;后续扫描 / 切块 / 题集核对都用它)。 */
  readonly files: SealedFileView;
  readonly source: ValidatedConfig['sources'][number];
  readonly outDir: string;
};

/** 已扫描字节的只读视图(见 `SealedFiles`):读出的字节都是副本。 */
export interface SealedFileView extends Iterable<[string, Uint8Array]> {
  readonly size: number;
  get(path: string): Uint8Array | undefined;
  has(path: string): boolean;
  keys(): Iterable<string>;
  entries(): Iterable<[string, Uint8Array]>;
  values(): Iterable<Uint8Array>;
}

export type CorpusInput = {
  cfg: ValidatedConfig;
  fs: FsPort;
  uid: number;
  toolRepoRoot: string;
  /** 语料锁的带外摘要(环境变量 / 命令行)。 */
  lockPin: string;
};

export type CorpusHooks = {
  /** G2 通过后、G3 之前(完整闸在此做 G1b 绑定)。 */
  afterLock?: (lock: RealCorpusLock) => void | Promise<void>;
  /** G4 通过后、G7 之前(完整闸在此做 G6 审批)。 */
  afterFiles?: (lock: RealCorpusLock) => void | Promise<void>;
};

/**
 * 已扫描字节的只读视图:内部 Map 私有持有,读出(get / values / entries / forEach / 迭代)的每个 `Uint8Array` 都是**副本**,
 * 写入类方法不存在;消费者改读出的字节、也拿不到被扫描的那一份。
 */
class SealedFiles implements SealedFileView {
  readonly #m: Map<string, Uint8Array>;
  constructor(m: ReadonlyMap<string, Uint8Array>) {
    this.#m = new Map([...m].map(([k, v]) => [k, v.slice()]));
    Object.freeze(this);
  }
  get size(): number {
    return this.#m.size;
  }
  get(k: string): Uint8Array | undefined {
    return this.#m.get(k)?.slice();
  }
  has(k: string): boolean {
    return this.#m.has(k);
  }
  keys(): Iterable<string> {
    return this.#m.keys();
  }
  *entries(): Iterable<[string, Uint8Array]> {
    for (const [k, v] of this.#m) yield [k, v.slice()];
  }
  *values(): Iterable<Uint8Array> {
    for (const v of this.#m.values()) yield v.slice();
  }
  [Symbol.iterator](): Iterator<[string, Uint8Array]> {
    return this.entries()[Symbol.iterator]();
  }
}

const gate = (reason: string): KwError => new KwError('E_REAL_CORPUS_GATE', { reason });
const LOCK_MAX = 64 * 1024;

/** 源配置(include / exclude)在已验证的文件集合上的展开必须恰为锁的 `files`(G4)。 */
function assertSourceExpansion(
  src: ValidatedConfig['sources'][number],
  lock: RealCorpusLock,
  files: ReadonlyMap<string, Uint8Array>,
): void {
  const inc = src.include.map((g) => splitGlob(g));
  const exc = src.exclude.map((g) => splitGlob(g));
  if (inc.some((g) => g === null) || exc.some((g) => g === null)) throw gate('source_files');
  let matched = 0;
  for (const f of lock.files) {
    const comps = f.path.split('/');
    if (
      inc.some((g) => matchGlob(g as string[], comps)) &&
      !exc.some((g) => matchGlob(g as string[], comps))
    )
      matched++;
    const bytes = files.get(f.path);
    if (bytes !== undefined && bytes.length > src.max_file_bytes) throw gate('source_files');
  }
  // MUTATION-ANCHOR: M-RC-SOURCE-EXPANSION-EXACT(展开多 / 少于锁 -> 工具会读到锁外文件或漏读锁内文件)
  if (matched !== lock.files.length) throw gate('source_files');
}

export async function verifyRealCorpus(
  i: CorpusInput,
  hooks: CorpusHooks = {},
): Promise<VerifiedCorpus> {
  // 入口(第一个 await 之前)一次性快照:配置深拷贝并深冻结、带外摘要、uid、工具仓库根;
  // G2–G7 全程只用这些局部值(独立的估算入口同样不受等待期间改写调用方入参的影响,M-RC-ENTRY-SNAPSHOT)
  const fs = i.fs;
  const uid = i.uid;
  const toolRepoRoot = i.toolRepoRoot;
  const lockPin = i.lockPin;
  const cfg: ValidatedConfig = deepFreeze(structuredClone(i.cfg));
  const rc = cfg.egress.real_corpus;
  if (cfg.project.corpus !== 'real') throw gate('corpus');
  // 无块:与 X2 一致,不进入闸
  if (rc === undefined) throw new KwError('E_CORPUS_REAL_UNAVAILABLE');

  // ---- G2(含 G5 白名单谓词与内置拒收集合:`parseLock` 不可拆) ----
  const slash = rc.lock.path.lastIndexOf('/');
  const outDir = rc.lock.path.slice(0, slash);
  if (rc.lock.path.slice(slash + 1) !== LOCK_FILE_NAME || outDir === '') throw gate('lock_path');
  let lockBytes: Uint8Array | null;
  try {
    lockBytes = await readSmallFile(fs, rc.lock.path, LOCK_MAX);
  } catch {
    throw gate('lock_unreadable');
  }
  if (lockBytes === null) throw gate('lock_missing');
  // MUTATION-ANCHOR: M-RC-LOCK-PIN-GATE(闸不核锁的带外摘要 -> 被改过的锁与自洽 grant 放行)
  // 深冻结:钩子只读,返回的锁与 lockSha256、文件集合始终对应
  const lock = deepFreeze(parseLock(lockBytes, lockPin));
  await hooks.afterLock?.(lock);

  // ---- G3:语料根位置 ----
  // MUTATION-ANCHOR: M-RC-SINGLE-ROOT(允许多个 root -> 同相对路径在集合比较里折叠)
  if (cfg.sources.length !== 1) throw gate('root_count');
  // 源配置在 G3 首次使用前就快照并冻结:G3 / G4 / 扫描 / 签发 / G8 都用同一份(等待期间改调用方配置不生效)
  const src = deepFreeze(structuredClone(cfg.sources[0] as ValidatedConfig['sources'][number]));
  await assertRootLocation({
    fs,
    uid,
    toolRepoRoot,
    root: src.root,
    dataDir: cfg.paths.data_dir,
    storageRoot: cfg.storage.local.root,
  });

  // ---- G4:导出目录与锁精确相等(唯一的 source root 必须就是 `<out>/corpus`) ----
  let realCorpusRoot: string;
  try {
    realCorpusRoot = await fs.realpath(`${outDir}/corpus`);
  } catch {
    throw gate('files_mismatch');
  }
  // MUTATION-ANCHOR: M-RC-ROOT-BINDING(不核 source root 与导出目录的同一性 -> 核过的目录与实际读取的目录可以不是同一个)
  if (realCorpusRoot !== src.root) throw gate('root_binding');
  const verified = await verifyExportDir({ fs, outDir, pin: lockPin });
  if (src.category !== lock.category || !src.allowed) throw gate('category');
  assertSourceExpansion(src, lock, verified.files);
  await hooks.afterFiles?.(lock);

  // ---- G7:全量扫描(路径 + 内容,同一份字节,先于任何装配) ----
  scanCorpus(cfg.egress.scan, verified.files);
  // 签发的是**快照**:源配置是 G3 前就拍下的冻结副本,字节是私有持有的副本视图
  return Object.freeze({
    lock,
    lockSha256: verified.lockSha256,
    files: new SealedFiles(verified.files),
    source: src,
    outDir,
  });
}
