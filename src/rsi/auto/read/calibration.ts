/**
 * `rsi report --calibration [--json]`(contracts R21-25.5;只读、零写入):显示最近一次已生成的校准结果,不计算、不写。
 * 读到的报告要过两层:`RsiCalibReportSchema`,再用结论引擎从明细重算判据(R21-25.4:schema 不交叉核对,读取侧负责再核);
 * 任一层不过 = 退 3 `state_invalid`,stdout 零字节。
 */
import { ExitCode } from '../../../contracts/exit-codes.js';
import { RsiCalibReportSchema, type RsiCalibReport } from '../../../contracts/rsi.js';
import { canonicalJson } from '../../../io/canonical-json.js';
import { renderCalibText } from '../../calib/render.js';
import { crossCheck } from '../../calib/verdict.js';
import { emitLines, jsonLines, type OutputSink } from '../../output.js';
import type { AutoReadPorts } from './ports.js';

export const CALIB_ABSENT_LINE = '没有校准结果;先运行 agent-kit rsi calibrate --write 生成';

/** 原文 → 报告;不合规(含明细不支持判据)= `null` */
export function parseCalibReport(text: string): RsiCalibReport | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  const p = RsiCalibReportSchema.safeParse(raw);
  if (!p.success) return null;
  // MUTATION-ANCHOR: calib_read_skips_cross_check
  return crossCheck(p.data).length === 0 ? p.data : null;
}

export async function runCalibrationReport(
  p: Pick<AutoReadPorts, 'calibration'>,
  o: { json: boolean; forbidden: readonly string[] },
  sink: OutputSink,
): Promise<number> {
  const raw = await p.calibration();
  if (raw.kind === 'absent') {
    const lines = o.json
      ? jsonLines(canonicalJson({ calibration: null }))
      : [{ head: CALIB_ABSENT_LINE }];
    return emitLines(sink, lines, o.forbidden);
  }
  const report = raw.kind === 'ok' ? parseCalibReport(raw.text) : null;
  if (report === null) {
    sink.stderr('RSI_FAIL_CLOSED reason=state_invalid\n');
    return ExitCode.FAIL_CLOSED;
  }
  const lines = o.json
    ? jsonLines(canonicalJson(report))
    : renderCalibText(report).map((head) => ({ head }));
  return emitLines(sink, lines, o.forbidden);
}
