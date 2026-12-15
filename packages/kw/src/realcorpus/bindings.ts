/**
 * G1b 绑定(CONTRACT §19.2):`OwnerGrant` 逐字段对**已验证的锁**;验收核对记录对 grant。
 * 比较的两侧都必须已通过各自的带外摘要核对(本模块不读文件、不信任未验证的输入)。
 */
import type { RealCorpusLock } from '../corpus/lock.js';
import { KwError } from '../ports/errors.js';
import { sha256Canonical } from '../util/hash.js';
import type { AcceptanceRecord, OwnerGrant } from './records.js';

/** 锁 `files` 的规范 JSON 摘要(= grant 的 `files_manifest_sha256`)。 */
export const lockFilesDigest = (lock: RealCorpusLock): string => sha256Canonical(lock.files);
/** 锁 `whitelist` 的规范 JSON 摘要(= grant 的 `whitelist_sha256`)。 */
export const lockWhitelistDigest = (lock: RealCorpusLock): string =>
  sha256Canonical(lock.whitelist);

const attest = (part: string): KwError =>
  new KwError('E_REAL_CORPUS_GATE', { reason: 'attestation', part });

/** 授权对锁:仓库标识、提交、文件清单、白名单、类别逐项相等;任一不等 -> `attestation{part:<字段>}`。 */
export function assertGrantBoundToLock(grant: OwnerGrant, lock: RealCorpusLock): void {
  // MUTATION-ANCHOR: M-RC-ATTESTATION-BOUND(漏比任一字段 -> 绑定对象一变 grant 仍放行)
  if (grant.repo_id !== lock.repo_id) throw attest('repo_id');
  if (grant.commit_sha !== lock.commit_sha) throw attest('commit_sha');
  if (grant.files_manifest_sha256 !== lockFilesDigest(lock)) throw attest('files_manifest');
  if (grant.whitelist_sha256 !== lockWhitelistDigest(lock)) throw attest('whitelist');
  if (grant.category !== lock.category) throw attest('category');
}

/** 验收记录对 grant:绑定的 grant 摘要 = grant 原始字节摘要,可达核对记录摘要两侧相等。 */
export function assertAcceptanceBoundToGrant(
  acc: AcceptanceRecord,
  grant: OwnerGrant,
  grantSha256: string,
): void {
  if (acc.grant_sha256 !== grantSha256) throw attest('acceptance_grant');
  if (acc.reachability_evidence_sha256 !== grant.reachability_evidence_sha256)
    throw attest('reachability');
}

/** G8b:grant 的 eval 块对**已验证的题集锁**(题集摘要、题集锁摘要);无 eval 块 -> 拒。 */
export function assertGrantEvalBound(
  grant: OwnerGrant,
  questionsSha256: string,
  evalLockSha256: string,
): void {
  const e = grant.eval;
  if (e === undefined) throw attest('eval_missing');
  if (e.questions_sha256 !== questionsSha256) throw attest('eval_questions');
  if (e.eval_lock_sha256 !== evalLockSha256) throw attest('eval_lock');
}
