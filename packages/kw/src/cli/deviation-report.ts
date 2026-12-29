/**
 * 偏差报告落盘(CONTRACT §16.7,组合根层):读本构建账本 -> `deviationOf` -> `D/eval/estimate-deviation-<build_id>.json`(0600)。
 * 尽力而为:任何失败返回 null,绝不盖掉构建本身的结果 / 错误码。
 */
import { deviationOf } from '../budget/deviation.js';
import type { Deviation } from '../budget/deviation.js';
import { replayBytes } from '../budget/ledger-core.js';
import type { Estimate } from '../budget/types.js';
import type { ValidatedConfig } from '../config/types.js';
import { readSmallFile, writeNewFile } from '../fs/util.js';
import { canonicalJson, utf8 } from '../util/hash.js';
import { guardOf } from './compose.js';
import type { CliHost } from './host.js';

export async function writeDeviationReport(
  host: CliHost,
  cfg: ValidatedConfig,
  buildId: string,
  est: Estimate,
  cacheHits: number,
): Promise<{ file: string; report: Deviation } | null> {
  try {
    const D = cfg.paths.data_dir;
    const bytes = await readSmallFile(host.fs, `${D}/ledger/usage.jsonl`);
    const rows = bytes === null ? [] : replayBytes(bytes).state.rows;
    const report = deviationOf(rows, buildId, est, cacheHits);
    const guard = guardOf(cfg, host);
    await guard.createPrivateDir(`${D}/eval`);
    const file = `eval/estimate-deviation-${buildId}.json`;
    const path = `${D}/${file}`;
    const tmp = `${path}.tmp-${host.proc.newNonce()}`;
    await writeNewFile(host.fs, tmp, utf8(canonicalJson(report) + '\n'));
    await host.fs.rename(tmp, path);
    // 只回相对 data_dir 的路径:绝对路径带本机目录名,进 stdout 会被真语料运行的泄漏扫描判命中(§19.26-dp)
    // MUTATION-ANCHOR: M-DEV-REPORT-RELPATH
    return { file, report };
  } catch {
    return null;
  }
}

export const summaryOf = (r: Deviation): string =>
  `estimated=${r.estimated.total} actual=${r.actual.total} ratio=${Number(r.ratio.toFixed(4))}`;
