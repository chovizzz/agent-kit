/**
 * V1.5 块 b:评估日志的真实文件绑定(`journal-file.ts`)——临时目录里的真实文件系统。
 * 缺失 = missing;追加建 0600 文件;末级符号链接拒写(O_NOFOLLOW)、拒读;权限宽于 0600 的文件读口拒绝;超上限拒绝;
 * 经 sink 端到端:同键只一行、撕裂尾续写不粘行。
 */
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { RSI_EVAL_JOURNAL_FILE } from '../../../src/contracts/rsi.js';
import * as safe from '../../../src/io/safe-fs.js';
import { exists, readText, stat } from '../../../src/io/read-fs.js';
import {
  makeJournalFilePort,
  JOURNAL_READ_MAX_BYTES,
} from '../../../src/rsi/analysis/journal-file.js';
import { makeJournalSink, readJournal } from '../../../src/rsi/analysis/journal.js';
import type { AnalysisOutcome } from '../../../src/rsi/analysis/run.js';
import { makeTempDir } from '../../helpers/tmp.js';
import type { IoContext } from '../../../src/io/paths.js';

const dirs: Array<{ ctx: IoContext; dir: string }> = [];
afterAll(async () => {
  for (const t of dirs) await safe.remove(t.ctx, t.dir);
});
async function fresh() {
  const t = await makeTempDir('journal-file-');
  dirs.push(t);
  return { ...t, file: path.join(t.dir, RSI_EVAL_JOURNAL_FILE) };
}
const noop = { journalWriteFailed: () => undefined };
const OUTCOME = {
  kind: 'no_harm',
  analysis: {
    kind: 'no_harm',
    plan_version: 1,
    looks: [
      {
        k: 1,
        observed: 20,
        control_observed: 10,
        t: 0.2,
        valid: true,
        arms: { treat: { sessions: 10, events: 1 }, control: { sessions: 10, events: 2 } },
        metrics: ['c1', 'c2', 'c3', 'c6'].map((metric) => ({
          metric,
          status: 'tested',
          p: 0.4,
          boundary: 0.01,
        })),
      },
    ],
    sensitivity: [],
    treat_observed: 10,
    control_observed: 10,
    primary: { treat_events: 1, control_events: 2 },
  },
  audit: {},
} as unknown as AnalysisOutcome;
const CID = 'ra_0123456789ab';

describe('journal-file(真实文件系统)', () => {
  it('不存在 = missing;经 sink 写入后 0600、同键只一行、只读口读得回', async () => {
    const t = await fresh();
    const port = makeJournalFilePort(t.ctx, t.dir);
    expect(await port.read()).toEqual({ kind: 'missing' });
    const sink = makeJournalSink(port, noop);
    await sink.record(CID, OUTCOME);
    await sink.record(CID, OUTCOME);
    expect(await exists(t.file)).toBe(true);
    expect((await stat(t.file)).mode & 0o777).toBe(0o600);
    const r = await readJournal(port);
    expect(r.bad).toBe(0);
    expect(r.lines).toHaveLength(1);
    expect((await readText(t.file)).split('\n').filter((l) => l !== '')).toHaveLength(1);
  });

  it('撕裂尾:真实文件上续写不粘行', async () => {
    const t = await fresh();
    await safe.writeFile(t.ctx, t.file, '{"schema_version":1,"cand', { mode: 0o600 });
    const port = makeJournalFilePort(t.ctx, t.dir);
    await makeJournalSink(port, noop).record(CID, OUTCOME);
    const r = await readJournal(port);
    expect(r.lines).toHaveLength(1);
    expect(r.bad).toBe(1);
  });

  it('末级是符号链接:追加被拒(ELOOP)、读被拒;sink 吞掉并记 journal_write_failed,链接目标不被写', async () => {
    const t = await fresh();
    const target = path.join(t.dir, 'elsewhere.txt');
    await safe.writeFile(t.ctx, target, '', { mode: 0o600 });
    await safe.symlink(t.ctx, target, t.file);
    const port = makeJournalFilePort(t.ctx, t.dir);
    await expect(port.append('x\n')).rejects.toThrow();
    await expect(port.read()).rejects.toThrow(/journal_unsafe/);
    const failed: string[] = [];
    let err: unknown;
    try {
      await makeJournalSink(port, {
        journalWriteFailed: (i) => void failed.push(i.cause),
      }).record(CID, OUTCOME);
    } catch (e) {
      err = e;
    }
    expect(err).toBeUndefined();
    expect(failed).toEqual(['read']);
    expect(await readText(target)).toBe('');
  });

  it('权限宽于 0600 的文件:读口拒绝(不静默读、不收紧)', async () => {
    const t = await fresh();
    await safe.writeFile(t.ctx, t.file, '', { mode: 0o600 });
    await safe.chmod(t.ctx, t.file, 0o644);
    await expect(makeJournalFilePort(t.ctx, t.dir).read()).rejects.toThrow(/journal_unsafe/);
    expect((await stat(t.file)).mode & 0o777).toBe(0o644);
  });

  it('超过读上限:读口拒绝', async () => {
    const t = await fresh();
    await safe.writeFile(t.ctx, t.file, Buffer.alloc(JOURNAL_READ_MAX_BYTES + 1, 0x0a), {
      mode: 0o600,
    });
    await expect(makeJournalFilePort(t.ctx, t.dir).read()).rejects.toThrow(/journal_unsafe/);
  });
});
