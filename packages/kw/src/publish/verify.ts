import { readSmallFile } from '../fs/util.js';
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import type { RenderedRelease, ReleaseJson } from '../render/types.js';
import { canonicalJson, sha256Hex, utf8 } from '../util/hash.js';
import { isSafeRelPath, parseReleaseJson, recomputeReleaseSha } from './release-json.js';
import type { VerifiedRelease } from './types.js';

const tampered = (reason: string): KwError => new KwError('E_RELEASE_TAMPERED', { reason });
const inconsistent = (reason: string): KwError => new KwError('E_RENDER_INCONSISTENT', { reason });

/** PRECHECK ④:渲染产物自洽(RELEASE.json.files 与待写文件集合恰好相同、摘要与字节数复算相等、自身摘要复算相等)。 */
export function checkRendered(r: RenderedRelease): void {
  const byPath = new Map<string, Uint8Array>();
  for (const f of r.files) {
    if (!isSafeRelPath(f.path) || byPath.has(f.path)) throw inconsistent('path');
    byPath.set(f.path, f.bytes);
  }
  const relBytes = byPath.get('RELEASE.json');
  if (relBytes === undefined) throw inconsistent('no_release_json');
  const dirs = new Set<string>();
  for (const p of byPath.keys()) {
    const parts = p.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
  }
  for (const p of byPath.keys()) if (dirs.has(p)) throw inconsistent('file_dir_clash');
  const rel = r.release;
  const listed = new Set(rel.files.map((f) => f.path));
  if (listed.size !== rel.files.length || listed.has('RELEASE.json'))
    throw inconsistent('files_dup');
  if (listed.size + 1 !== byPath.size) throw inconsistent('file_set');
  for (const e of rel.files) {
    const b = byPath.get(e.path);
    if (b === undefined) throw inconsistent('file_missing');
    if (b.length !== e.bytes || sha256Hex(b) !== e.sha256) throw inconsistent('file_digest');
  }
  if (recomputeReleaseSha(rel) !== rel.release_sha256) throw inconsistent('release_sha256');
  if (new TextDecoder().decode(relBytes) !== canonicalJson(rel))
    throw inconsistent('release_json_bytes');
}

async function walk(
  fs: FsPort,
  root: string,
  rel: string,
  out: Map<string, 'file' | 'dir'>,
): Promise<void> {
  const dh = await fs.opendir(rel === '' ? root : `${root}/${rel}`);
  let ents;
  try {
    ents = await dh.readdir();
  } finally {
    await dh.close();
  }
  for (const e of ents) {
    const p = rel === '' ? e.name : `${rel}/${e.name}`;
    if (e.kind === 'dir') {
      out.set(p, 'dir');
      await walk(fs, root, p, out);
    } else if (e.kind === 'file') out.set(p, 'file');
    else throw tampered('non_regular_entry');
  }
}

/** 证明的私有元数据(KW1h #10):只有 verifyPrefix 能登记;compareAndSet 据此核对「证明属于哪个目标」。 */
export type ProofMeta = Readonly<{
  dir: string;
  release_id: string;
  release_sha256: string;
  generation: number;
  revision: number;
}>;
const issued = new WeakMap<object, ProofMeta>();

/** 取证明的签发元数据;不是 verifyPrefix 签发的对象(含手工强转)-> undefined。 */
export function proofMetaOf(proof: VerifiedRelease): ProofMeta | undefined {
  // MUTATION-ANCHOR: M-PROOF-ISSUED
  return typeof proof === 'object' && proof !== null ? issued.get(proof) : undefined;
}

function mkVerified(dir: string, rel: ReleaseJson): VerifiedRelease {
  const proof = Object.freeze({
    release_id: rel.release_id,
    release_sha256: rel.release_sha256,
  }) as unknown as VerifiedRelease;
  issued.set(proof, {
    dir,
    release_id: rel.release_id,
    release_sha256: rel.release_sha256,
    generation: rel.generation,
    revision: rel.revision,
  });
  return proof;
}

/**
 * VERIFIED(§11.3):从磁盘重读版本目录:文件集合恰好等于 RELEASE.json.files(+ RELEASE.json 自身)、每个摘要与字节数相等、
 * release_sha256 复算相等且等于请求声明值。通过才签发 VerifiedRelease(compareAndSet 的前置证明)。
 */
export async function verifyPrefix(
  fs: FsPort,
  dir: string,
  expected: ReleaseJson,
): Promise<VerifiedRelease> {
  // MUTATION-ANCHOR: M-PUB-ORDER
  const found = new Map<string, 'file' | 'dir'>();
  await walk(fs, dir, '', found);
  const relBytes = await readSmallFile(fs, `${dir}/RELEASE.json`);
  if (relBytes === null) throw tampered('no_release_json');
  const disk = parseReleaseJson(relBytes);
  if (recomputeReleaseSha(disk) !== disk.release_sha256) throw tampered('release_sha256_self');
  if (disk.release_sha256 !== expected.release_sha256 || disk.release_id !== expected.release_id) {
    throw tampered('release_sha256_mismatch');
  }
  const want = new Set<string>(['RELEASE.json', ...disk.files.map((f) => f.path)]);
  const gotFiles = new Set([...found].filter(([, k]) => k === 'file').map(([p]) => p));
  if (gotFiles.size !== want.size || [...want].some((p) => !gotFiles.has(p)))
    throw tampered('file_set');
  for (const e of disk.files) {
    const b = await readSmallFile(fs, `${dir}/${e.path}`);
    if (b === null || b.length !== e.bytes || sha256Hex(b) !== e.sha256)
      throw tampered('file_digest');
  }
  return mkVerified(dir, disk);
}

/** 版本目录设只读:文件 0444,目录自下而上 0555(根目录最后)。 */
export async function sealReadOnly(fs: FsPort, dir: string): Promise<void> {
  const found = new Map<string, 'file' | 'dir'>();
  await walk(fs, dir, '', found);
  for (const [p, k] of found) if (k === 'file') await fs.chmod(`${dir}/${p}`, 0o444);
  const dirs = [...found].filter(([, k]) => k === 'dir').map(([p]) => p);
  dirs.sort((a, b) => b.split('/').length - a.split('/').length);
  for (const p of dirs) await fs.chmod(`${dir}/${p}`, 0o555);
  await fs.chmod(dir, 0o555);
}

export const releaseBytesOf = (rel: ReleaseJson): Uint8Array => utf8(canonicalJson(rel));
