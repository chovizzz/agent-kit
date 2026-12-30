import { KwError } from '../ports/errors.js';
import type { FsKind, FsPort } from '../ports/fs.js';
import { FsExistsError, FsNotFoundError, identityOf } from '../ports/fs.js';
import type { SealedSnapshot } from '../ports/snapshot.js';
import type { Manifest } from '../ports/types.js';
import { canonicalJson, sha256Canonical, sha256Hex, utf8 } from '../util/hash.js';
import { isReadableManifestVersion } from '../util/versions.js';
import { assertManifestCurrency, manifestVersionFor } from './currency.js';
import { assertManifestSubjects } from './subject.js';
import { isParseShapeOk } from './parse-params.js';

const MANIFEST = 'MANIFEST.json';
const PRIVATE_HASHES = 'source-hashes.json';

export function pad8(n: number): string {
  return String(n).padStart(8, '0');
}

/** manifest_sha256:覆盖除 snapshot_id 与自身外的全部字段(§3.5)。 */
export function manifestDigest(m: Omit<Manifest, 'snapshot_id' | 'manifest_sha256'>): string {
  return sha256Canonical(m);
}

export function snapshotIdOf(generation: number, manifestSha: string): string {
  return `g${pad8(generation)}-${manifestSha.slice(0, 8)}`;
}

export function buildManifest(
  body: Omit<Manifest, 'snapshot_id' | 'manifest_sha256' | 'kw_contract'>,
): Manifest {
  // MUTATION-ANCHOR: M-CONTRACT-WRITE-2
  const base = { kw_contract: manifestVersionFor(body.sources), ...body };
  // 写出前按读回同一套规则自核:不产出读端必拒的清单(估算的内存快照不经 verifySnapshot,也在这里核)
  assertManifestSubjects(base);
  assertManifestCurrency(base);
  const sha = manifestDigest(base);
  return { ...base, snapshot_id: snapshotIdOf(body.generation, sha), manifest_sha256: sha };
}

export type SealPayload = {
  manifest: Manifest;
  /** logical path -> 冻结字节(已脱敏)。 */
  files: Map<string, Uint8Array>;
  /** private/source-hashes.json 的字节。 */
  privateHashes: Uint8Array;
};

async function writeNew(fs: FsPort, path: string, data: Uint8Array): Promise<void> {
  const fd = await fs.open(path, 'create_excl', 0o600);
  try {
    await fs.write(fd, data);
    await fs.fsync(fd);
  } finally {
    await fs.close(fd);
  }
}

async function ensureDir(fs: FsPort, path: string, mode: number): Promise<void> {
  try {
    await fs.mkdir(path, mode);
  } catch (e) {
    if (!(e instanceof FsExistsError)) throw e;
  }
}

/** 封存 = 把 `.partial` 目录整体重命名为最终名(子目录与文件之前已封好,根目录改名后封)。§3.4 */
export async function sealSnapshot(
  fs: FsPort,
  stagedRoot: string,
  p: SealPayload,
): Promise<string> {
  // MUTATION-ANCHOR: M-SNAP-SEAL
  const id = p.manifest.snapshot_id;
  const partial = `${stagedRoot}/${id}.partial`;
  const final = `${stagedRoot}/${id}`;
  await fs.mkdir(partial, 0o700);
  await fs.mkdir(`${partial}/files`, 0o700);
  await fs.mkdir(`${partial}/private`, 0o700);
  const dirs = new Set<string>([`${partial}/files`, `${partial}/private`]);
  const order = [...p.files.keys()].sort();
  for (const logical of order) {
    const parts = logical.split('/');
    let d = `${partial}/files`;
    for (const seg of parts.slice(0, -1)) {
      d = `${d}/${seg}`;
      if (!dirs.has(d)) {
        await ensureDir(fs, d, 0o700);
        dirs.add(d);
      }
    }
    await writeNew(fs, `${partial}/files/${logical}`, p.files.get(logical) as Uint8Array);
  }
  await writeNew(fs, `${partial}/private/${PRIVATE_HASHES}`, p.privateHashes);
  await writeNew(fs, `${partial}/${MANIFEST}`, utf8(canonicalJson(p.manifest)));
  // 重命名之前封好文件 0400 与根以下各级目录 0500(子先父后);根目录在改名之后封(见下)
  for (const logical of order) await fs.chmod(`${partial}/files/${logical}`, 0o400);
  await fs.chmod(`${partial}/private/${PRIVATE_HASHES}`, 0o400);
  await fs.chmod(`${partial}/${MANIFEST}`, 0o400);
  for (const d of [...dirs].sort((a, b) => b.length - a.length)) {
    await fs.fsyncDir(d);
    await fs.chmod(d, 0o500);
  }
  await fs.fsyncDir(partial);
  // 根目录在改名**之后**才封 0500:macOS(APFS / HFS+)不允许重命名没有写权限的目录(要改写它的 `..`),
  // 先封再改名在真实文件系统上恒为 EACCES。子目录与文件仍在改名前封好;改名与封根之间崩溃只会留下根 0700 的快照,
  // 读取侧按内容摘要核验,不依赖根目录权限;这种残留不会被自动补封(只读语义靠子目录与文件)。
  // MUTATION-ANCHOR: M-SNAP-SEAL-ROOT-AFTER-RENAME(根目录改回改名前封 -> 真实文件系统用例在 macOS 上红)
  await fs.rename(partial, final);
  await fs.chmod(final, 0o500);
  await fs.fsyncDir(stagedRoot);
  return final;
}

async function readChecked(
  fs: FsPort,
  path: string,
  what: 'manifest' | 'file',
): Promise<Uint8Array> {
  let st;
  try {
    st = await fs.lstat(path);
  } catch (e) {
    if (e instanceof FsNotFoundError) {
      throw new KwError(what === 'manifest' ? 'E_SNAPSHOT_UNSEALED' : 'E_SNAPSHOT_MISSING_FILE');
    }
    throw e;
  }
  if (st.kind !== 'file') throw new KwError('E_SNAPSHOT_MISMATCH', { reason: 'not_regular' });
  const fd = await fs.open(path, 'read');
  try {
    const fst = await fs.fstat(fd);
    if (identityOf(fst) !== identityOf(st))
      throw new KwError('E_SNAPSHOT_MISMATCH', { reason: 'identity' });
    const parts: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const b = await fs.read(fd, 65536);
      if (b.length === 0) break;
      parts.push(b);
      total += b.length;
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const b of parts) {
      out.set(b, off);
      off += b.length;
    }
    return out;
  } finally {
    await fs.close(fd);
  }
}

type Tree = { files: string[]; dirs: string[]; bad: string[] };

async function walkTree(fs: FsPort, root: string): Promise<Tree> {
  const t: Tree = { files: [], dirs: [], bad: [] };
  const rec = async (path: string, rel: string): Promise<void> => {
    const dh = await fs.opendir(path);
    let entries;
    try {
      entries = await dh.readdir();
    } finally {
      await dh.close();
    }
    for (const e of entries) {
      const r = rel === '' ? e.name : `${rel}/${e.name}`;
      if (e.kind === 'file') t.files.push(r);
      else if (e.kind === 'dir') {
        t.dirs.push(r);
        await rec(`${path}/${e.name}`, r);
      } else t.bad.push(r);
    }
  };
  await rec(root, '');
  return t;
}

/** sources[].parse 的形状校验(1b 新增):存在时必须与该源 format 匹配;缺失不在此拒(1a 产物仍可核对,由 parseParamsOf 在读取处拒)。 */
function sourcesParseShapeOk(m: Manifest): boolean {
  const srcs: unknown = m.sources;
  if (!Array.isArray(srcs)) return false;
  return srcs.every((s: unknown) => {
    if (typeof s !== 'object' || s === null) return false;
    const o = s as { format?: unknown; parse?: unknown };
    if (o.parse === undefined) return true;
    return isParseShapeOk(o.format as Manifest['sources'][number]['format'], o.parse);
  });
}

function isManifestShape(m: unknown): m is Manifest {
  if (typeof m !== 'object' || m === null) return false;
  const o = m as Record<string, unknown>;
  return (
    isReadableManifestVersion(o['kw_contract']) &&
    typeof o['snapshot_id'] === 'string' &&
    typeof o['generation'] === 'number' &&
    typeof o['manifest_sha256'] === 'string' &&
    typeof o['private_sha256'] === 'string' &&
    Array.isArray(o['files'])
  );
}

/**
 * 封存后整体核对(§3.5):目录内文件集合 == manifest.files 集合(多 / 少都拒)、逐文件摘要与字节数、
 * manifest_sha256 复算、snapshot_id 与目录名 / 代际一致、private/ 恰好一个文件。不降级、不自动修复。
 */
export async function verifySnapshot(dir: string, fs: FsPort): Promise<Manifest> {
  // MUTATION-ANCHOR: M-SNAP-VERIFY
  if (dir.endsWith('.partial')) throw new KwError('E_SNAPSHOT_UNSEALED');
  let dst;
  try {
    dst = await fs.lstat(dir);
  } catch (e) {
    if (e instanceof FsNotFoundError) throw new KwError('E_SNAPSHOT_UNSEALED');
    throw e;
  }
  if (dst.kind !== 'dir') throw new KwError('E_SNAPSHOT_MISMATCH', { reason: 'root_not_dir' });

  const top = await walkTopLevel(fs, dir);
  if (!top.has(MANIFEST)) throw new KwError('E_SNAPSHOT_UNSEALED');
  const raw = await readChecked(fs, `${dir}/${MANIFEST}`, 'manifest');
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    throw new KwError('E_SNAPSHOT_MISMATCH', { reason: 'manifest_unparsable' });
  }
  if (!isManifestShape(parsed))
    throw new KwError('E_SNAPSHOT_MISMATCH', { reason: 'manifest_shape' });
  const m = parsed;
  if (!sourcesParseShapeOk(m)) throw new KwError('E_SNAPSHOT_MISMATCH', { reason: 'parse_shape' });
  // MUTATION-ANCHOR: M-CUR-VERIFY-CALLED(去掉 -> 版本与 currency 键的配对、版本 4 的加核都不执行)
  // MUTATION-ANCHOR: M-SUBJ-VERIFY-CALLED(去掉 -> 读回时不核主体声明的版本配对与形状)
  assertManifestSubjects(m);
  assertManifestCurrency(m);
  const { snapshot_id: _sid, manifest_sha256: _msha, ...rest } = m;
  void _sid;
  void _msha;
  const digest = sha256Canonical(rest);
  if (digest !== m.manifest_sha256)
    throw new KwError('E_SNAPSHOT_MISMATCH', { reason: 'manifest_sha' });
  if (m.snapshot_id !== snapshotIdOf(m.generation, digest)) {
    throw new KwError('E_SNAPSHOT_MISMATCH', { reason: 'snapshot_id' });
  }
  const base = dir.slice(dir.lastIndexOf('/') + 1);
  if (base !== m.snapshot_id) throw new KwError('E_SNAPSHOT_MISMATCH', { reason: 'dir_name' });

  // 顶层 exact-set
  // MUTATION-ANCHOR: M-SNAP-EXTRA
  for (const name of top.keys()) {
    if (name !== MANIFEST && name !== 'files' && name !== 'private') {
      throw new KwError('E_SNAPSHOT_EXTRA_FILE', { path: name });
    }
  }
  if (!top.has('files') || !top.has('private'))
    throw new KwError('E_SNAPSHOT_MISSING_FILE', { path: 'top' });
  // 顶层对象类型:MANIFEST.json 必须是常规文件,files/ private/ 必须是目录
  if (top.get(MANIFEST) !== 'file' || top.get('files') !== 'dir' || top.get('private') !== 'dir')
    throw new KwError('E_SNAPSHOT_MISMATCH', { reason: 'top_kind' });

  // private/ 恰好一个文件
  const priv = await walkTree(fs, `${dir}/private`);
  if (priv.bad.length > 0 || priv.dirs.length > 0)
    throw new KwError('E_SNAPSHOT_EXTRA_FILE', { path: 'private' });
  if (priv.files.length === 0) throw new KwError('E_SNAPSHOT_MISSING_FILE', { path: 'private' });
  if (priv.files.length !== 1 || priv.files[0] !== PRIVATE_HASHES) {
    throw new KwError('E_SNAPSHOT_EXTRA_FILE', { path: 'private' });
  }
  const privBytes = await readChecked(fs, `${dir}/private/${PRIVATE_HASHES}`, 'file');
  if (sha256Hex(privBytes) !== m.private_sha256)
    throw new KwError('E_SNAPSHOT_MISMATCH', { reason: 'private_sha' });

  // files/ exact-set
  const tree = await walkTree(fs, `${dir}/files`);
  if (tree.bad.length > 0) throw new KwError('E_SNAPSHOT_MISMATCH', { reason: 'non_regular' });
  const want = new Set(m.files.map((f) => f.path));
  const have = new Set(tree.files);
  for (const f of have) if (!want.has(f)) throw new KwError('E_SNAPSHOT_EXTRA_FILE', { path: f });
  for (const f of want) if (!have.has(f)) throw new KwError('E_SNAPSHOT_MISSING_FILE', { path: f });
  const ancestors = new Set<string>();
  for (const f of want) {
    const parts = f.split('/');
    for (let i = 1; i < parts.length; i++) ancestors.add(parts.slice(0, i).join('/'));
  }
  for (const d of tree.dirs)
    if (!ancestors.has(d)) throw new KwError('E_SNAPSHOT_EXTRA_FILE', { path: d + '/' });

  for (const f of m.files) {
    const bytes = await readChecked(fs, `${dir}/files/${f.path}`, 'file');
    if (bytes.length !== f.bytes || sha256Hex(bytes) !== f.frozen_sha256) {
      throw new KwError('E_SNAPSHOT_MISMATCH', { path: f.path });
    }
  }
  return m;
}

async function walkTopLevel(fs: FsPort, dir: string): Promise<Map<string, FsKind>> {
  const dh = await fs.opendir(dir);
  try {
    return new Map((await dh.readdir()).map((e) => [e.name, e.kind] as const));
  } finally {
    await dh.close();
  }
}

/** 先 verifySnapshot,再给出只能经 readVerified 取字节的快照句柄。 */
export async function openSealed(dir: string, fs: FsPort): Promise<SealedSnapshot> {
  const manifest = await verifySnapshot(dir, fs);
  const byPath = new Map(manifest.files.map((f) => [f.path, f]));
  return {
    dir,
    manifest,
    async readVerified(path: string): Promise<Uint8Array> {
      const f = byPath.get(path);
      if (!f) throw new KwError('E_SNAPSHOT_MISSING_FILE', { path });
      const bytes = await readChecked(fs, `${dir}/files/${path}`, 'file');
      if (bytes.length !== f.bytes || sha256Hex(bytes) !== f.frozen_sha256) {
        throw new KwError('E_SNAPSHOT_MISMATCH', { path });
      }
      return bytes;
    },
  };
}
