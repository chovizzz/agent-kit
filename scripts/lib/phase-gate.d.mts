export interface PackFile {
  path: string;
  bytes: Uint8Array;
}
/** 运行期读数:`ok=true` 且 `phase` 为非负安全整数才算读到;其余一律视为读不到 */
export interface RuntimePhase {
  ok?: boolean;
  phase?: unknown;
}
export interface PhaseGateInput {
  /** 产物里提取到的哨兵原始值(每出现一次一项) */
  sentinels?: readonly string[];
  /** `RSI_AUTO_PHASE_ORDER.length`(来自同一检出的 tsc 构建产物;取不到 = 拒) */
  phaseCount?: number;
  /** `RSI_AUTO_PHASE`(同上来源,独立于 tarball);哨兵必须等于它,取不到 = 拒 */
  expectedPhase?: number;
  /** 哨兵 ≥ 2 时才读;缺失 = 拒 */
  runtime?: RuntimePhase;
}
/** 违规行的稳定码前缀 */
export const REL_PHASE_CODES: readonly string[];
/** 规范十进制非负整数(`0` 或无前导零、至多 9 位);其余返回 undefined */
export function parseCanonicalPhase(raw: unknown): number | undefined;
/** 从 tarball 文件清单提取相位哨兵(只扫 `dist/` 下的 `.js/.mjs/.cjs`;`.map`、`.d.ts` 与其它路径不计);形态不明的条目产出一个非法占位值(使闸拒绝) */
export function extractPhaseSentinels(files: readonly PackFile[] | undefined): string[];
/** 返回违规行(每行以 `REL_PHASE_*:` 开头);空数组 = 通过。永不抛异常,任何缺参 / 非法输入 = 拒 */
export function phaseGateViolations(input: PhaseGateInput | undefined): string[];
/**
 * 静态判定(不执行包内代码):`violations` 非空 = 已足以拒绝,调用方不得启动任何包内探针;
 * 为空且 `needsRuntime` = 哨兵 ≥ 2,还须带 `runtime` 调 {@link phaseGateViolations} 复判。永不抛异常。
 */
export function phaseStaticAssess(input: PhaseGateInput | undefined): {
  violations: string[];
  needsRuntime: boolean;
};
