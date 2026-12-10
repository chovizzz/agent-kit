/**
 * 候选证据摘要(W0-43 第 1 条):创建时写入权威记录 `evidence_sha256`、之后不可变。
 * **纯函数,无 I/O、无时钟**。摘要 = `sha256(canonicalJson(证据列表))`,列表只取 `{sig, excerpt}`,
 * 按 `(sig, excerpt)` 的 UTF-16 码元序**二级排序**(全序,与提案里证据的书写顺序无关;重复条目保留,不去重)。
 * 不含 `project_key`:它不影响候选语义,且被信号库另行核对。
 */
import { createHash } from 'node:crypto';
import { canonicalJson } from '../../io/canonical-json.js';

export interface EvidenceDigestItem {
  sig: string;
  excerpt: string;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function evidenceDigestOf(evidence: readonly EvidenceDigestItem[]): string {
  const items = evidence
    .map((e) => ({ sig: e.sig, excerpt: e.excerpt }))
    .sort((a, b) => cmp(a.sig, b.sig) || cmp(a.excerpt, b.excerpt));
  return createHash('sha256').update(canonicalJson(items), 'utf8').digest('hex');
}

/** 记录摘要与暂存提案证据重算值的比对:`absent` = 旧版记录(无摘要键) */
export type EvidenceDigestVerdict = 'match' | 'mismatch' | 'absent';

export function evidenceDigestVerdict(
  rec: { evidence_sha256?: string | undefined },
  evidence: readonly EvidenceDigestItem[],
): EvidenceDigestVerdict {
  if (rec.evidence_sha256 === undefined) return 'absent';
  return rec.evidence_sha256 === evidenceDigestOf(evidence) ? 'match' : 'mismatch';
}
