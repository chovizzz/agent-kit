/**
 * 评估日志的文件绑定(R21-25.1:`.state/rsi/eval-journal.jsonl`,0600,只追加)。只有装配处注入;
 * 读用 `readFileSafe`(不跟随链接、属主与权限校验、有界),追加用 `noFollow`。
 */
import * as path from 'node:path';
import { RSI_EVAL_JOURNAL_FILE, RSI_FILE_MODE } from '../../contracts/rsi.js';
import type { IoContext } from '../../io/paths.js';
import { readFileSafe } from '../../io/read-fs.js';
import { appendFile } from '../../io/safe-fs.js';
import { RSI_FILE_OWNER } from '../lock-read.js';
import type { JournalFilePort } from './journal.js';

/** 读上限:超过 = 不安全,读口抛错(不把超大文件读进内存) */
export const JOURNAL_READ_MAX_BYTES = 16 * 1024 * 1024;

export function makeJournalFilePort(io: IoContext, rsiDir: string): JournalFilePort {
  const file = path.join(rsiDir, RSI_EVAL_JOURNAL_FILE);
  return {
    async read() {
      const r = await readFileSafe(file, {
        maxBytes: JOURNAL_READ_MAX_BYTES,
        owner: RSI_FILE_OWNER,
      });
      if (r.kind === 'missing') return { kind: 'missing' };
      if (r.kind === 'unsafe') throw new Error(`journal_unsafe:${r.why}`);
      return { kind: 'ok', text: r.bytes.toString('utf8') };
    },
    async append(text) {
      await appendFile(io, file, text, { mode: RSI_FILE_MODE, noFollow: true });
    },
  };
}
