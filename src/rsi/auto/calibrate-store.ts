/**
 * `calibration/report.json` 的唯一写出口(V1.5 块 h)。与取数(`calibrate-source.ts`,只读、会提到状态文件名)分文件:
 * `test/rsi/store/inert.test.ts` 要求提到账 / 审计文件名的源码里没有写调用。
 */
import * as path from 'node:path';
import { RSI_CALIB_REPORT_FILE, RSI_DIR_MODE, RSI_FILE_MODE } from '../../contracts/rsi.js';
import type { IoContext } from '../../io/paths.js';
import { lstat } from '../../io/read-fs.js';
import { createExclusive, mkdirp, remove, rename } from '../../io/safe-fs.js';
import { rsiDir } from '../rsi-dir.js';
import { RsiFailClosedError } from '../types.js';

/** `calibration/report.json` 的原子写:独占建临时文件(0600)→ `rename`(提交点);失败删临时文件 */
export async function writeCalibReport(io: IoContext, text: string): Promise<void> {
  const base = await rsiDir(io);
  const dest = path.join(base, ...RSI_CALIB_REPORT_FILE.split('/'));
  const dir = path.dirname(dest);
  const pre = await lstat(dir).catch(() => undefined);
  if (pre !== undefined && (pre.isSymbolicLink() || !pre.isDirectory()))
    throw new RsiFailClosedError('state_dir_unsafe');
  await mkdirp(io, dir, RSI_DIR_MODE);
  const tmp = `${dest}.${process.pid}.tmp`;
  await remove(io, tmp);
  try {
    await createExclusive(io, tmp, text, RSI_FILE_MODE);
    await rename(io, tmp, dest);
  } catch (e) {
    await remove(io, tmp).catch(() => undefined);
    throw e;
  }
}
