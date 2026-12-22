/**
 * V1.5 块 d:模拟内核的共用类型与「模型边界」(docs/contracts.md R21-25.4 / R21-25.7)。纯类型与常量,无 I/O、无随机。
 * V1.5 校准用,**不接任何判定**;不得被 `assemble*`、`personal/**`、`canary/**`、`worker*`、`hook-entry.ts`、`l0/**` 引用。
 */
import type { RSI_CALIB_MODEL_BOUNDARIES } from '../../contracts/rsi.js';
import type { AnalysisAgent, Arm } from '../analysis/types.js';

/** 模拟里的一个被随机的、有完整观测的会话(取值 `null` = 该指标缺失 / 未测,不是 0) */
export interface SimSession {
  agent: AnalysisAgent;
  project: string;
  arm: Arm;
  /** 主判据:命中候选签名的事件数 */
  primary: number | null;
  /** C1:`tool_result_failed` 信号数 */
  c1: number | null;
  /** C3:显式教训 ∪ 用户纠正的信号数 */
  c3: number | null;
  /** C2 的会话标量 `retry_chain_max`(统计时取 log(1 + 值));`null` = 未测 / 不可比 */
  retry_chain_max: number | null;
  /** 工具调用数(降幅护栏用) */
  tool_calls: number | null;
  /** C6:关联完整(账行关联到恰 1 个标记的会话);`null` = 取不到 */
  complete: boolean | null;
}

/** 模型边界栏的条目(封闭枚举,取自契约常量) */
export type SimModelBoundary = (typeof RSI_CALIB_MODEL_BOUNDARIES)[number];

/**
 * 本模拟内核相对生产语义的显式简化(写进校准报告「模型边界」栏):
 *  - 静态监视只模拟 R21-8.4① 伤害检出与 R21-8.7 的 28 会话滚动控制图,不模拟「证实非劣效」;
 *  - 转前 / 转后不按 `background_fp_ex` 配对(整批转前会话同一背景);
 *  - 不模拟 codex(也就不模拟 codex 的延后渲染);
 *  - C5 在 V1.5 恒不可用,不参与正向判定。
 * 更细的简化(不进封闭枚举,只在此处与各模块头注登记):各指标按独立生成、每个会话一条 C6 账行、主判据按会话计数、资格恒成立。
 */
export const SIM_MODEL_BOUNDARIES: readonly SimModelBoundary[] = Object.freeze([
  'static_monitor_harm_and_chart_only',
  'no_background_fp_ex_pairing',
  'no_codex_deferred_render',
  'codex_not_simulated',
  'c5_unavailable',
]);

/** 模拟只覆盖 claude 与 pi(codex 不模拟) */
export const SIM_AGENTS: readonly AnalysisAgent[] = Object.freeze(['claude', 'pi']);
