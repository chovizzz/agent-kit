/**
 * 审计账的只读分类读口,供 `auto-view.json` 写者用(经 `assemble-personal.ts` 引出):**纯读**,不修尾、不解码水位线;
 * 与追加器共用 `classifyAuditFile`。文件缺失 = 空账;不安全的文件 = `null`;I/O 失败原样抛出。
 * 放在 `store/` 里:账文件名与读口径只归存储核。
 */
import * as path from 'node:path';
import { RSI_AUDIT_FILE, RSI_AUDIT_READ_MAX_BYTES } from '../../contracts/rsi-store.js';
import { readFileSafe } from '../../io/read-fs.js';
import { RSI_FILE_OWNER } from '../lock-read.js';
import { classifyAuditFile, type AuditClass } from './audit-classify.js';

export async function readViewAudit(rsiDir: string): Promise<AuditClass | null> {
  const audit = await readFileSafe(path.join(rsiDir, RSI_AUDIT_FILE), {
    maxBytes: RSI_AUDIT_READ_MAX_BYTES,
    owner: RSI_FILE_OWNER,
  });
  if (audit.kind === 'unsafe') return null;
  return classifyAuditFile(audit.kind === 'ok' ? audit.bytes.toString('utf8') : '');
}
