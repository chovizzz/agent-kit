/**
 * 导出目录核对(CONTRACT §19.4 / §19.2 G2、G4、§19.13):语料根内的 `(相对路径, sha256)` 集合与锁的 `files` **精确相等**;
 * 多一个、少一个、改一字节、多一个空目录、任何非普通文件(符号链接 / FIFO / 设备 / 套接字)都拒。每个文件读一次,身份复核。
 */
import { readSmallFile, SmallFileError, withClose } from '../fs/util.js';
import { KwError } from '../ports/errors.js';
import { FsNotFoundError, identityOf } from '../ports/fs.js';
import type { DirEntryLite, FsPort } from '../ports/fs.js';
import { sha256Hex } from '../util/hash.js';
import { DIGEST_FILE_NAME, LOCK_FILE_NAME, parseLock } from './lock.js';
import type { RealCorpusLock } from './lock.js';
import { MAX_FILE_BYTES } from './tree.js';

export type VerifiedCorpusFiles = {
  lock: RealCorpusLock;
  lockSha256: string;
  files: ReadonlyMap<string, Uint8Array>;
};

const gate = (reason: string): KwError => new KwError('E_REAL_CORPUS_GATE', { reason });
const LOCK_MAX = 64 * 1024;

type Walked = { files: string[]; dirs: string[] };

/** 枚举语料根(只经目录句柄;句柄身份与 lstat 核对;任何非 file / dir 的条目 -> entry_kind)。 */
async function walk(
  fs: FsPort,
  root: string,
  wantFiles: ReadonlySet<string>,
  wantDirs: ReadonlySet<string>,
): Promise<Walked> {
  const out: Walked = { files: [], dirs: [] };
  const rec = async (abs: string, rel: string): Promise<void> => {
    const st = await fs.lstat(abs);
    if (st.kind !== 'dir') throw gate('entry_kind');
    const h = await fs.opendir(abs);
    const entries = await withClose(
      async () => {
        if (h.identity !== identityOf(st)) throw gate('identity');
        return h.readdir();
      },
      () => h.close(),
    );
    for (const e of entries) {
      const r = rel === '' ? e.name : `${rel}/${e.name}`;
      if (e.kind !== 'dir' && e.kind !== 'file') throw gate('entry_kind');
      // 期望集合在遍历前已由已校验的锁确定:意外的条目立即拒,不进入(不 opendir)意外的子树
      if (e.kind === 'dir') {
        if (!wantDirs.has(r)) throw gate('files_mismatch');
        out.dirs.push(r);
        await rec(`${abs}/${e.name}`, r);
      } else {
        if (!wantFiles.has(r)) throw gate('files_mismatch');
        out.files.push(r);
      }
    }
  };
  await rec(root, '');
  return out;
}

const parentsOf = (paths: readonly string[]): string[] => {
  const s = new Set<string>();
  for (const p of paths) {
    const c = p.split('/');
    for (let k = 1; k < c.length; k++) s.add(c.slice(0, k).join('/'));
  }
  return [...s].sort();
};

export async function verifyCorpusDir(d: {
  fs: FsPort;
  corpusRoot: string;
  lockBytes: Uint8Array;
  pin: string;
}): Promise<VerifiedCorpusFiles> {
  const lock = parseLock(d.lockBytes, d.pin);
  let w: Walked;
  try {
    w = await walk(
      d.fs,
      d.corpusRoot,
      new Set(lock.files.map((f) => f.path)),
      new Set(parentsOf(lock.files.map((f) => f.path))),
    );
  } catch (e) {
    if (e instanceof FsNotFoundError) throw gate('files_mismatch');
    throw e;
  }
  // 目录集合也必须精确(多一个空目录也是「多一个」)
  const wantDirs = parentsOf(lock.files.map((f) => f.path));
  // MUTATION-ANCHOR: M-RC-FILES-EXACT
  const gotFiles = [...w.files].sort();
  const wantFiles = lock.files.map((f) => f.path);
  const same = (a: readonly string[], b: readonly string[]): boolean =>
    a.length === b.length && a.every((x, i) => x === b[i]);
  if (!same(gotFiles, wantFiles) || !same([...w.dirs].sort(), wantDirs))
    throw gate('files_mismatch');
  const files = new Map<string, Uint8Array>();
  let total = 0;
  for (const f of lock.files) {
    let bytes: Uint8Array | null;
    try {
      bytes = await readSmallFile(d.fs, `${d.corpusRoot}/${f.path}`, MAX_FILE_BYTES);
    } catch (e) {
      throw readFailure(e);
    }
    if (bytes === null || sha256Hex(bytes) !== f.sha256) throw gate('files_mismatch');
    total += bytes.length;
    files.set(f.path, bytes);
  }
  if (total !== lock.total_bytes) throw gate('files_mismatch');
  return { lock, lockSha256: d.pin, files };
}

/** 导出目录布局:`<out>/corpus/**`、`<out>/REALCORPUS.lock.json`、`<out>/REALCORPUS.lock.sha256`,恰这三项。 */
export async function verifyExportDir(d: {
  fs: FsPort;
  outDir: string;
  pin: string;
}): Promise<VerifiedCorpusFiles> {
  let entries: DirEntryLite[];
  try {
    const st = await d.fs.lstat(d.outDir);
    if (st.kind !== 'dir') throw gate('entry_kind');
    const h = await d.fs.opendir(d.outDir);
    entries = await withClose(
      async () => {
        if (h.identity !== identityOf(st)) throw gate('identity');
        return h.readdir();
      },
      () => h.close(),
    );
  } catch (e) {
    if (e instanceof FsNotFoundError) throw gate('files_mismatch');
    throw e;
  }
  const want = new Map([
    ['corpus', 'dir'],
    [LOCK_FILE_NAME, 'file'],
    [DIGEST_FILE_NAME, 'file'],
  ]);
  // 先看种类(链接 / FIFO 等 -> entry_kind),再看集合(多 / 少 -> files_mismatch)
  for (const e of entries) {
    if (e.kind !== 'dir' && e.kind !== 'file') throw gate('entry_kind');
    const k = want.get(e.name);
    if (k !== undefined && k !== e.kind) throw gate('entry_kind');
  }
  if (entries.length !== want.size || entries.some((e) => !want.has(e.name)))
    throw gate('files_mismatch');
  const lockBytes = await readOrGate(d.fs, `${d.outDir}/${LOCK_FILE_NAME}`);
  const digest = await readOrGate(d.fs, `${d.outDir}/${DIGEST_FILE_NAME}`);
  const v = await verifyCorpusDir({
    fs: d.fs,
    corpusRoot: `${d.outDir}/corpus`,
    lockBytes,
    pin: d.pin,
  });
  // 摘要文件只是旁边的副本,不是信任根;但它必须与带外 pin 一致,否则说明目录被动过
  const wantDigest = new TextEncoder().encode(`${d.pin}  ${LOCK_FILE_NAME}\n`);
  if (digest.length !== wantDigest.length || digest.some((b, k) => b !== wantDigest[k]))
    throw gate('lock_pin');
  return v;
}

/** 小文件读取失败 -> 拒绝原因:按带类型错误判断(不比对消息);非常规文件 `entry_kind`,身份被持续换掉 `identity`(与目录身份不符同码),其余 `files_mismatch`。 */
function readFailure(e: unknown): KwError {
  if (e instanceof KwError) return e;
  if (e instanceof SmallFileError)
    return gate(
      e.reason === 'not_regular'
        ? 'entry_kind'
        : e.reason === 'identity_changed'
          ? 'identity'
          : 'files_mismatch',
    );
  return gate('files_mismatch');
}

async function readOrGate(fs: FsPort, path: string): Promise<Uint8Array> {
  try {
    const b = await readSmallFile(fs, path, LOCK_MAX);
    if (b === null) throw gate('files_mismatch');
    return b;
  } catch (e) {
    throw readFailure(e);
  }
}
