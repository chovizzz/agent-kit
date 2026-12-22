import type { Approval } from '../config/types.js';
import { KwError } from '../ports/errors.js';
import { normalizeEndpoint, normalizeStorageEndpoint } from '../util/endpoint.js';

export type Destination = { adapter: string; endpoint: string; account: string };
export type Purpose = Approval['purpose'];

export type ApprovalResult =
  | { ok: true; approval_id: string }
  | { ok: false; code: 'E_APPROVAL_MISSING' | 'E_APPROVAL_DESTINATION' };

/** 规范化 origin:`scheme://host:port`,小写,缺省端口补全。`file:` / `none:` 原样(小写)。 */
export function normalizeOrigin(endpoint: string): string | null {
  const e = endpoint.trim().toLowerCase();
  if (e === 'file:' || e === 'none:') return e;
  let u: URL;
  try {
    u = new URL(e);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const port = u.port !== '' ? u.port : u.protocol === 'https:' ? '443' : '80';
  return `${u.protocol}//${u.hostname}:${port}`;
}

/**
 * ApprovalGate.check(纯判定,CONTRACT §1.5):通过当且仅当存在一条 Approval 同时满足
 * purpose 相等、adapter 相等、endpoint 相等(origin + base_path,规范化后逐字;同 origin 换路径不等)、account 相等、categories ⊇ 请求类别、now < expires_at。
 * 没有任何审批记录 -> E_APPROVAL_MISSING;有记录但无一满足 -> E_APPROVAL_DESTINATION。
 */
export function checkApproval(
  approvals: readonly Approval[],
  dest: Destination,
  categories: readonly string[],
  purpose: Purpose,
  now: Date,
): ApprovalResult {
  // MUTATION-ANCHOR: M-APPROVAL-CHECK
  if (approvals.length === 0) return { ok: false, code: 'E_APPROVAL_MISSING' };
  const want = normalizeEndpoint(dest.endpoint);
  for (const a of approvals) {
    const have = normalizeEndpoint(a.endpoint);
    if (a.purpose !== purpose) continue;
    if (a.adapter !== dest.adapter) continue;
    if (want === null || have === null || want !== have) continue;
    if (a.account !== dest.account) continue;
    if (!categories.every((c) => a.categories.includes(c))) continue;
    if (!(now.getTime() < Date.parse(a.expires_at))) continue;
    return { ok: true, approval_id: a.id };
  }
  return { ok: false, code: 'E_APPROVAL_DESTINATION' };
}

export function assertApproved(
  approvals: readonly Approval[],
  dest: Destination,
  categories: readonly string[],
  purpose: Purpose,
  now: Date,
): void {
  const r = checkApproval(approvals, dest, categories, purpose, now);
  if (!r.ok) throw new KwError(r.code, { purpose });
}

/**
 * KW6 §20.9 存放审批:**先**按配置里该后端的 `approval_id` 取出唯一记录,**再**只对这一条做 §1.5 判定
 * (不先任意匹配再看编号;两条同目的地记录换序结果不变)。没有该编号(或编号不唯一)-> `E_APPROVAL_MISSING`;
 * 用途不是 `storage`、后端名 / 目的地 / 账号不符、类别不覆盖、已过期 -> `E_APPROVAL_DESTINATION`。
 * 目的地按 `normalizeStorageEndpoint` 比较(ssh:// 与 https origin + /桶)。纯函数。
 */
export function checkStorageApproval(
  approvals: readonly Approval[],
  approvalId: string,
  dest: Destination,
  categories: readonly string[],
  now: Date,
): ApprovalResult {
  // MUTATION-ANCHOR: M-APPR-ID-BOUND
  const hits = approvals.filter((a) => a.id === approvalId);
  const a = hits.length === 1 ? hits[0] : undefined;
  if (a === undefined) return { ok: false, code: 'E_APPROVAL_MISSING' };
  const deny = { ok: false, code: 'E_APPROVAL_DESTINATION' } as const;
  // MUTATION-ANCHOR: M-APPR-PURPOSE
  if (a.purpose !== 'storage') return deny;
  if (a.adapter !== dest.adapter || a.account !== dest.account) return deny;
  const want = normalizeStorageEndpoint(dest.endpoint);
  const have = normalizeStorageEndpoint(a.endpoint);
  if (want === null || have === null || want !== have) return deny;
  // MUTATION-ANCHOR: M-APPR-CATEGORIES
  if (!categories.every((c) => a.categories.includes(c))) return deny;
  if (!(now.getTime() < Date.parse(a.expires_at))) return deny;
  return { ok: true, approval_id: a.id };
}
