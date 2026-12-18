/**
 * 估算报告 `kw_estimate_report:1`(CONTRACT §19.21,S5.2b-1):`kw build --estimate --write-report` 落盘的字节。
 * **报告字节只由计划决定**:不含 `limits` / `over`(预算数值与超限判定只走 stdout;否则 owner 按报告改了预算数值后,
 * 同一计划摘要对应的字节会变,重跑撞 `report_exists_mismatch`)、不含端点事实与公开例外说明(静态文本一改即破坏幂等)、不含时间戳。
 * 文件名只由计划摘要决定:摘要 <-> 字节一一对应。纯函数,零 IO。
 */
import { canonicalJson } from '../util/hash.js';
import type { BuildPlan, RunPlan } from './run-plan.js';
import { planDigest } from './run-plan.js';

/**
 * 写端口(窄):由组合根注入;**不是** `EstimateEnv` 的成员(估算入口的五键能力面不变)。
 * `written:false` = 磁盘上已有逐字节相同的报告(零写入)。
 */
export interface ReportSink<P extends RunPlan = BuildPlan> {
  commit(plan: P): Promise<{ written: boolean }>;
}

export const estimateReportName = (kind: RunPlan['kind'], planSha: string): string =>
  `estimate-${kind}-${planSha}.json`;

export function renderEstimateReport(plan: RunPlan): Uint8Array {
  // eval 报告(§19.22):键集同 build,只有 `required` 的两个数不同;字节同样只由 plan 决定(预算数值 / 超限只走 stdout)
  if (plan.kind === 'eval') {
    // MUTATION-ANCHOR: M-EVALEST-REPORT-LIMITS-OUT(limits / over / eval_max_tokens 入落盘报告 -> 改预算数值后重跑不再幂等,用例红)
    const evalBody = {
      kw_estimate_report: 1,
      kind: plan.kind,
      plan_sha256: planDigest(plan),
      plan,
      required: {
        min_eval_max_tokens: plan.tokens.worst_total,
        per_attempt_max_tokens: plan.tokens.worst_per_attempt,
      },
      note: 'not_a_budget_confirmation',
    };
    return new TextEncoder().encode(`${canonicalJson(evalBody)}\n`);
  }
  const body = {
    kw_estimate_report: 1,
    kind: plan.kind,
    plan_sha256: planDigest(plan),
    plan,
    // MUTATION-ANCHOR: M-RUNPLAN-REPORT-LIMITS-OUT(limits / over 入落盘报告 -> 改预算数值后重跑不再幂等,P3 负例红)
    required:
      plan.kind === 'build'
        ? { min_build_max_tokens: plan.tokens.worst }
        : // 合成批(§19.25):同一规则,字节只由计划决定
          { min_max_tokens: plan.tokens.worst },
    note: 'not_a_budget_confirmation',
  };
  return new TextEncoder().encode(`${canonicalJson(body)}\n`);
}
