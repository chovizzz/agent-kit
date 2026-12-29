/**
 * eval 估算报告的**纯核对**(CONTRACT §26 第 6 条;与 `build-report-check.ts` 同一判据,只是种类为 eval)。零 IO。
 * ① 字节 = 用报告里的 `plan` 经 `evalPlanOf`(重算派生值)与 `renderEstimateReport` 重新渲染的字节;② 计划摘要 = 参数摘要;
 * ③ 计划绑定的 build 计划 = 给出的 build 计划。任一不符 -> `E_REFUSED{eval_plan_mismatch}`。
 */
import { KwError } from '../ports/errors.js';
import { decodeStrict } from '../util/hash.js';
import { renderEstimateReport } from './estimate-report.js';
import { evalPlanOf, planDigest } from './run-plan.js';
import type { EvalPlan, EvalPlanInput } from './run-plan.js';

const mismatch = (): KwError => new KwError('E_REFUSED', { reason: 'eval_plan_mismatch' });

export function verifyEvalReport(i: {
  bytes: Uint8Array;
  planSha256: string;
  buildPlanSha256: string;
}): EvalPlan {
  let plan: EvalPlan;
  try {
    const j = JSON.parse(decodeStrict(i.bytes)) as { kind?: unknown; plan?: EvalPlanInput };
    if (j.kind !== 'eval' || j.plan === undefined) throw mismatch();
    plan = evalPlanOf(j.plan);
  } catch {
    throw mismatch();
  }
  const want = renderEstimateReport(plan);
  // MUTATION-ANCHOR: M-BUDGETTOTAL-EVAL-REPORT(不比字节 / 不核摘要 / 不核 build 绑定 -> 改小过的报告进了签字用的合计)
  if (
    i.bytes.length !== want.length ||
    i.bytes.some((b, k) => b !== want[k]) ||
    planDigest(plan) !== i.planSha256 ||
    plan.build_plan_sha256 !== i.buildPlanSha256
  )
    throw mismatch();
  return plan;
}
