import type { Approval } from '../config/types.js';
import { KwError } from '../ports/errors.js';
import { normalizeEndpoint } from '../util/endpoint.js';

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
