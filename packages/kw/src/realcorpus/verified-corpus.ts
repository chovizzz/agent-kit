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
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly source: ValidatedConfig['sources'][number];
  readonly outDir: string;
};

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
  const { cfg, fs } = i;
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
  const lock = deepFreeze(parseLock(lockBytes, i.lockPin));
  await hooks.afterLock?.(lock);

  // ---- G3:语料根位置 ----
  // MUTATION-ANCHOR: M-RC-SINGLE-ROOT(允许多个 root -> 同相对路径在集合比较里折叠)
  if (cfg.sources.length !== 1) throw gate('root_count');
  const src = cfg.sources[0] as ValidatedConfig['sources'][number];
  await assertRootLocation({
    fs,
    uid: i.uid,
    toolRepoRoot: i.toolRepoRoot,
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
  const verified = await verifyExportDir({ fs, outDir, pin: i.lockPin });
  if (src.category !== lock.category || !src.allowed) throw gate('category');
  assertSourceExpansion(src, lock, verified.files);
  await hooks.afterFiles?.(lock);

  // ---- G7:全量扫描(路径 + 内容,同一份字节,先于任何装配) ----
  scanCorpus(cfg.egress.scan, verified.files);
  return { lock, lockSha256: verified.lockSha256, files: verified.files, source: src, outDir };
}
