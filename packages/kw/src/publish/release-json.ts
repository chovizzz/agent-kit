import { KwError } from '../ports/errors.js';
import type { ReleaseJson } from '../render/types.js';
import type { Anchor } from './types.js';
import { canonicalJson, sha256Hex } from '../util/hash.js';
import { isReadableContractVersion } from '../util/versions.js';

const SHA = /^[0-9a-f]{64}$/;
const isNat = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const tampered = (reason: string): KwError => new KwError('E_RELEASE_TAMPERED', { reason });

/** 相对路径只允许非空、非 `.` / `..` 的段,无反斜杠 / NUL / 前导斜杠(逻辑 id,禁止路径逃逸)。 */
export function isSafeRelPath(p: string): boolean {
  if (p === '' || p.startsWith('/') || p.includes('\\') || p.includes('\0')) return false;
  return p.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
}

/** 跨信任边界(磁盘字节)解析 RELEASE.json:形状运行时校验;校验通过的对象即后续唯一使用的那份。 */
export function parseReleaseJson(bytes: Uint8Array): ReleaseJson {
  let j: unknown;
  try {
    j = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw tampered('release_json_unparsable');
  }
  const o = j as Record<string, unknown> | null;
  if (o === null || typeof o !== 'object') throw tampered('release_json_shape');
  const str = (k: string): string => {
    const v = o[k];
    if (typeof v !== 'string') throw tampered(`release_json_${k}`);
    return v;
  };
  const nat = (k: string): number => {
    const v = o[k];
    if (!isNat(v)) throw tampered(`release_json_${k}`);
    return v;
  };
  const contract = o['kw_contract'];
  if (!isReadableContractVersion(contract)) throw tampered('release_json_kw_contract');
  const filesRaw = o['files'];
  if (!Array.isArray(filesRaw)) throw tampered('release_json_files');
  const seen = new Set<string>();
  const files = filesRaw.map((f: unknown) => {
    const e = f as Record<string, unknown> | null;
    if (
      e === null ||
      typeof e !== 'object' ||
      typeof e['path'] !== 'string' ||
      !isSafeRelPath(e['path']) ||
      e['path'] === 'RELEASE.json' ||
      typeof e['sha256'] !== 'string' ||
      !SHA.test(e['sha256']) ||
      !isNat(e['bytes']) ||
      seen.has(e['path'])
    ) {
      throw tampered('release_json_file_entry');
    }
    seen.add(e['path']);
    return { path: e['path'], sha256: e['sha256'], bytes: e['bytes'] };
  });
  const c = o['counts'] as Record<string, unknown> | null;
  if (
    c === null ||
    typeof c !== 'object' ||
    !(['facts', 'current', 'conflict', 'unconfirmed', 'superseded'] as const).every((k) =>
      isNat(c[k]),
    )
  ) {
    throw tampered('release_json_counts');
  }
  const sha = str('release_sha256');
  if (!SHA.test(sha)) throw tampered('release_json_release_sha256');
  return {
    kw_contract: contract,
    release_id: str('release_id'),
    snapshot_id: str('snapshot_id'),
    generation: nat('generation'),
    revision: nat('revision'),
    snapshot_created_at: str('snapshot_created_at'),
    merger_version: str('merger_version'),
    renderer_version: str('renderer_version'),
    files,
    counts: c as ReleaseJson['counts'],
    release_sha256: sha,
  };
}

/** 清单自身的摘要复算:`sha256(canonical(RELEASE.json 去掉 release_sha256))`。 */
export function recomputeReleaseSha(rel: ReleaseJson): string {
  const { release_sha256: _drop, ...body } = rel;
  void _drop;
  return sha256Hex(canonicalJson(body));
}

/** 清单与元组(信任锚 / 指针 / CAS 的 next)逐字段相等:Reader、X1、CAS 锁内复算共用这一个比较。 */
export function sameReleaseTuple(rel: ReleaseJson, a: Anchor): boolean {
  return (
    rel.release_id === a.release_id &&
    rel.generation === a.generation &&
    rel.revision === a.revision &&
    rel.release_sha256 === a.release_sha256
  );
}
