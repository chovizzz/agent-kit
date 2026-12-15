/** 相位常量所在文件(相对仓库根) */
export const PHASE_FILE: string;
/** 相位提升(+1)的 PR 里除 {@link PHASE_FILE} 外**唯一**允许出现的改动路径前缀 */
export const STEP_ALLOWED_PREFIXES: readonly string[];
export interface PhaseStepInput {
  /** 合并基点处 {@link PHASE_FILE} 的全文 */
  baseText?: string;
  /** 待检提交处 {@link PHASE_FILE} 的全文 */
  headText?: string;
  /** {@link PHASE_FILE} 在基点 / 待检提交的 git tree mode(如 `100644`);两端都必须是普通文件(`100644` / `100755`;任何比较之前先核,差值 0 也一样),缺失 / 符号链接 / 子模块 = `PHASE_STEP_SCOPE`;差值 +1 时另要求前后一致 */
  baseMode?: string;
  headMode?: string;
  /** 基点到待检提交的改动路径(重命名按删 + 增各列一次) */
  changed?: readonly string[];
}
/** 解析顶层 `export const RSI_AUTO_PHASE = <n>;`:经 TS 语法树定位(顶层唯一一处、`export const`、无类型标注、规范十进制整数字面量);文本有任何语法诊断、形状不符或不唯一 → undefined */
export function parsePhaseConstant(text: unknown): number | undefined;
/** 返回违规行(`PHASE_STEP_*: …`);空 = 通过。永不抛异常,任何缺参 / 不可解析 = 拒 */
export function phaseStepViolations(input: PhaseStepInput | undefined): string[];
