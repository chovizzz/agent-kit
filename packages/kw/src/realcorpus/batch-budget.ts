/**
 * 合成批额度端口(CONTRACT §19.25,S5.2c-2):**只有类型与恒拒占位**。
 * `BatchBudgetRequest` 与 `BudgetRequest` 平行(**不扩 `RealKind`**,避免波及 grant 路径);`denyAllBatchBudgetPort` 恒返回
 * `E_REAL_BUDGET_UNCONFIRMED{part:'port_not_wired'}`。本块**没有任何调用者**(无 `verifyBatchBudget`、无真发送路径),
 * `src/` 内除本模块自身外也没有导入者(依赖闸钉住);真实现 `createBatchQuotaBudgetPort` 与记账归 S5.2c-1。
 */
import { KwError } from '../ports/errors.js';
import type { SyntheticKind, SyntheticPlan } from './synthetic-plan.js';

export type BatchBudgetRequest = {
  kind: SyntheticKind;
  plan: SyntheticPlan;
  plan_sha256: string;
};

export interface BatchBudgetPort {
  approve(req: BatchBudgetRequest): Promise<void>;
}

/** 生产 / 测试装配恒为它:S5.2c-1 才有真实现,换线是 S5.6 前由 owner 确认预算后的单独提交。 */
export const denyAllBatchBudgetPort: BatchBudgetPort = {
  // MUTATION-ANCHOR: M-SYNBATCH-DENYALL(占位改为放行 / 按请求内容放行 -> 恒拒属性红)
  approve: () =>
    Promise.reject(new KwError('E_REAL_BUDGET_UNCONFIRMED', { part: 'port_not_wired' })),
};
