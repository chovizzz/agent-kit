/**
 * `rsi calibrate [--write]`(contracts R21-25.5;写类命令)。缺省干跑:小规模预览、零写入;`--write` 才按契约规模完整计算,
 * 全部算完后一次原子写入(中断不留半个报告)。进度走 stderr,只有固定词与计数。依赖全部注入(端口见 {@link CalibrateDeps})。
 */
import { canonicalJsonLine } from '../../../io/canonical-json.js';
import { renderCalibText } from '../../calib/render.js';
import {
  FULL_SCALE,
  PREVIEW_SCALE,
  buildCalibReport,
  type CalibInputs,
  type CalibScale,
} from '../../calib/report.js';
import { emitLines, forbiddenPaths } from '../../output.js';
import type { RsiEarlyContext } from '../../types.js';
import { notRun, usage } from './common.js';
import type { WriteHandler } from './ports.js';

export interface CalibrateDeps {
  /** `[rsi]` 是否可用(配置不可信由装配抛 fail-closed) */
  rsiOn: boolean;
  /** 报告的生成时刻:组装处取一次时钟,与取数窗口同一时刻(`write/**` 不取时钟) */
  generatedAt: Date;
  /** 只读取数;读不到的部分记 `null`,绝不用缺省值冒充 */
  load(): Promise<CalibInputs>;
  /** 原子写 `.state/rsi/calibration/report.json`;只有 `--write` 路径调用 */
  write(text: string): Promise<void>;
  outputForbidden: readonly string[];
}

export function makeCalibrateHandler(
  deps: (ctx: RsiEarlyContext) => Promise<CalibrateDeps>,
  scales: { full: CalibScale; preview: CalibScale } = { full: FULL_SCALE, preview: PREVIEW_SCALE },
): WriteHandler {
  return async (ctx, rest) => {
    if (rest.length > 1 || (rest.length === 1 && rest[0] !== '--write'))
      return usage(ctx, 'unknown_arg');
    const write = rest.length === 1;
    const d = await deps(ctx);
    if (!d.rsiOn) return notRun(ctx, 'off');
    const inputs = await d.load();
    const report = buildCalibReport(inputs, {
      now: d.generatedAt,
      scale: write ? scales.full : scales.preview,
      progress: (line) => ctx.stderr(`calibrate: ${line}\n`),
    });
    // MUTATION-ANCHOR: calibrate_dry_run_writes
    if (write) await d.write(canonicalJsonLine(report));
    const lines = [
      ...renderCalibText(report),
      write ? 'written=true' : 'dry_run=true(小规模预览,未写入;完整计算用 --write)',
    ];
    return emitLines(
      ctx,
      lines.map((head) => ({ head })),
      await forbiddenPaths(ctx.env, d.outputForbidden),
    );
  };
}
