/**
 * `createBatchQuotaBudgetPort`(CONTRACT §19.24a,S5.2c-1a):合成批(`judge_quality` / `smoke`)的额度端口真实现,与恒拒占位
 * `denyAllBatchBudgetPort` 并存;**生产不换线**:`src/` 内除本模块自身外没有导入者(依赖闸钉住,换线是 S5.6 前由 owner 确认预算数值后的单独提交)。
 * `approve` 无副作用(**不占额度**;占用发生在逐笔预留,与「先预留再发送」一致),四步:
 *   1. 请求自洽:计划由其自身字段重建后与请求字节全等(计划不可被调用方伪造 / 改小),`plan_sha256` = 计划摘要;
 *   2. 估算上界:`plan.tokens.worst ≤ max_tokens`,否则 `estimate_exceeds`;
 *   3. 额度尚余:`remaining = max_tokens − 已计额`(含未结算预留全额);`remaining < 一次最小调用(= output_cap)` 或 `< worst` -> `quota_exhausted`;
 *   4. 通过则返回(不写任何东西)。
 * 已计额取数失败(锁忙 / 损坏)= `ledger_unreadable`(拒,不当 0)。额度数值只来自调用方传入的确认值,本模块没有任何默认额度。
 * 本目录不引 `budget/`:已计额经注入的只读视图取得(`budget/quota-view.ts` 的实现满足它)。
 */
import type { BatchBudgetPort, BatchBudgetRequest } from './batch-budget.js';
import { budgetFail } from './records.js';
import { planCanonical, planDigest } from './run-plan.js';
import { qualityPlanOf, smokePlanOf } from './synthetic-plan.js';
import type { SyntheticPlan } from './synthetic-plan.js';

/** 额度已计额的只读视图(含未结算预留全额)。 */
export interface QuotaChargedReader {
  charged(quotaId: string): Promise<number>;
}

/** 合成批的额度请求:`BatchBudgetRequest` 加上已核对的额度身份与确认额度(缺任一 -> `quota_unbound`)。 */
export type BatchQuotaRequest = BatchBudgetRequest & { quota_id: string; max_tokens: number };

const HEX64 = /^[0-9a-f]{64}$/;

/** 计划由自身字段重建:派生字段(output / per_pass / worst)被改小 / 键集多余 -> 与原字节不等。 */
function rebuilt(plan: SyntheticPlan): SyntheticPlan {
  const input = {
    pairs_sha256: plan.pairs_sha256,
    wire_version: plan.wire_version,
    judge_prompt_version: plan.judge_prompt_version,
    model: plan.model,
    output_cap: plan.output_cap,
    retry_max_attempts: plan.retry_max_attempts,
    calls: plan.calls,
    input_tokens: plan.tokens.input,
  };
  return plan.kind === 'judge_quality' ? qualityPlanOf(input) : smokePlanOf(input);
}

export function createBatchQuotaBudgetPort(deps: { quota: QuotaChargedReader }): BatchBudgetPort {
  const reader = deps.quota;
  return {
    async approve(req: BatchBudgetRequest): Promise<void> {
      // 入口一次性捕获(之后只用局部值)
      const r = req as Partial<BatchQuotaRequest> | null | undefined;
      const kind = r?.kind;
      const plan = r?.plan;
      const planSha = r?.plan_sha256;
      const quotaId = r?.quota_id;
      const cap = r?.max_tokens;
      if (kind !== 'judge_quality' && kind !== 'smoke') throw budgetFail('kind');
      // MUTATION-ANCHOR: M-BATCHQUOTA-QUOTA-UNBOUND(额度身份 / 确认额度缺失或非法仍放行 / 取缺省值 -> quota_unbound 用例红)
      if (
        typeof quotaId !== 'string' ||
        !HEX64.test(quotaId) ||
        typeof cap !== 'number' ||
        !Number.isSafeInteger(cap) ||
        cap <= 0
      )
        throw budgetFail('quota_unbound');
      if (plan === undefined || plan === null || plan.kind !== kind)
        throw budgetFail('plan_changed');
      // 之后的数值一律取自「由自身字段重建且与请求字节全等」的副本(跨 await 不再读调用方持有的对象)
      let built: SyntheticPlan;
      let same: boolean;
      try {
        built = rebuilt(plan);
        same = planCanonical(built) === planCanonical(plan);
      } catch {
        // 形状非法的计划(含非 KwError 的取值错误)一律按「计划不自洽」拒,不上抛原生异常
        throw budgetFail('plan_changed');
      }
      // MUTATION-ANCHOR: M-BATCHQUOTA-PLAN-RECOMPUTE(不核计划自洽 / 不比摘要 -> 伪造的小计划或摘要不符仍放行,plan_changed 用例红)
      if (!same || planSha !== planDigest(plan)) throw budgetFail('plan_changed');
      // MUTATION-ANCHOR: M-BATCHQUOTA-ESTIMATE-LE-CAP(估算 > 确认额度仍放行 -> estimate_exceeds 用例红)
      if (!(built.tokens.worst <= cap)) throw budgetFail('estimate_exceeds');
      let charged: number;
      try {
        charged = await reader.charged(quotaId);
      } catch {
        // MUTATION-ANCHOR: M-BATCHQUOTA-LEDGER-UNREADABLE(读取失败当 0 放行 -> ledger_unreadable 用例红)
        throw budgetFail('ledger_unreadable');
      }
      if (!Number.isSafeInteger(charged) || charged < 0) throw budgetFail('ledger_unreadable');
      const remaining = cap - charged;
      // 一次最小调用:任一预留 n = 输入上界 + output_cap ≥ output_cap,余量低于它则任何一笔预留必被额度层拒(不会误拒的硬下界)
      // MUTATION-ANCHOR: M-BATCHQUOTA-MIN-CALL(n_min 取错 / approve 不判整批需求 -> 余量够一笔不够整批的额度进入装配,P21 红)
      const nMin = built.output_cap;
      if (remaining < nMin) throw budgetFail('quota_exhausted');
      // MUTATION-ANCHOR: M-BATCHQUOTA-EXHAUSTED-EARLY(已耗尽 / 不足整批的额度仍进入装配 -> quota_exhausted 用例红)
      if (remaining < built.tokens.worst) throw budgetFail('quota_exhausted');
    },
  };
}
