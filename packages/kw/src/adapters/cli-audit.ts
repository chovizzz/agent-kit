/**
 * claude-cli 真语料验收的审计判定(CONTRACT §16.8)。本块**不接受任何证据格式**:真读取审计手段
 * (沙箱 / 文件访问审计)本机不可得,因此 `verifyCliAudit` 对任何输入都返回 not ok,`ready` 恒为 false。
 * 将来接入审计证据时,新增一个版本化的判定函数,而不是放宽本函数。
 */
export type CliAuditVerdict = { ok: false; reason: 'no_audit_format_accepted' };

export function verifyCliAudit(evidence: unknown): CliAuditVerdict {
  void evidence; // 本块不接受任何证据格式
  // MUTATION-ANCHOR: M-CLI-EXPERIMENTAL(任何放行 -> claude-cli 被当成可进真语料验收)
  return { ok: false, reason: 'no_audit_format_accepted' };
}

export function claudeCliRealCorpusReady(evidence?: unknown): boolean {
  return verifyCliAudit(evidence).ok;
}
