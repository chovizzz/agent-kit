/** 相位常量所在文件(相对仓库根) */
export const PHASE_FILE: string;
/** 相位提升(+1)的 PR 里除 {@link PHASE_FILE} 外**唯一**允许出现的改动路径前缀 */
export const STEP_ALLOWED_PREFIXES: readonly string[];
export interface PhaseStepInput {
  /** 合并基点处 {@link PHASE_FILE} 的全文 */
  baseText?: string;
  /** 待检提交处 {@link PHASE_FILE} 的全文 */
  headText?: string;
  /** {@link PHASE_FILE} 在基点 / 待检提交的 git tree mode(如 `100644`);差值 +1 时必须两端一致且为普通文件,缺失 = 拒 */
  baseMode?: string;
  headMode?: string;
  /** 基点到待检提交的改动路径(重命名按删 + 增各列一次) */
  changed?: readonly string[];
}
/** 解析 `export const RSI_AUTO_PHASE = <n>;`:必须恰好一行匹配,否则 undefined */
export function parsePhaseConstant(text: unknown): number | undefined;
/** 返回违规行(`PHASE_STEP_*: …`);空 = 通过。永不抛异常,任何缺参 / 不可解析 = 拒 */
export function phaseStepViolations(input: PhaseStepInput | undefined): string[];
