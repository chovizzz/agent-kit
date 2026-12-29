/**
 * `createQuotaBudgetPort`(CONTRACT §19.24b,S5.2c-1b):真语料 build / eval 的额度端口真实现,与恒拒的 `denyAllBudgetPort` 并存;
 * 生产取值点 = `cli/real-gate.ts`(§19.26-wb 已换线,只给 build);另一个值导入者 `cli/real-eval-budget.ts` 属真评测装配(§25),从命令入口不可达。依赖闸钉住恰这两处。
 * `approve` 无副作用(**不占额度**;占用发生在逐笔预留,与「先预留再发送」一致),按序:
 *   0. 请求自洽:缺 `plan` -> `plan_unwired`;额度身份不等于确认记录推出的身份 -> `quota_unbound`;计划种类不等于请求种类 -> `plan_changed`;
 *   1. 计划重算一致:计划由自身字段重建后与请求字节全等(不可被调用方伪造 / 改小),`plan.digest` = 计划摘要 = 确认记录里的 `plan_sha256`,否则 `plan_changed`;
 *   2. 估算上界:build `plan.tokens.worst ≤ build_max_tokens`;eval `plan.tokens.worst_total ≤ eval_max_tokens`,否则 `estimate_exceeds`;
 *   3. 额度尚余:`remaining = cap − 已计额`(含未结算预留全额;build 取主账本,eval 取该额度的答题账本);
 *      `remaining < 一次最小调用`(build `min(output_caps.extract, output_caps.verify)`;eval `output_cap_tokens`:任一预留 n = 输入上界 + output_cap ≥ output_cap,是不会误拒的硬下界)
 *      或 `remaining < 一次 attempt 的需求`(build `worst`;eval `worst_per_attempt`)-> `quota_exhausted`(早拒:先于任何 attempt 登记,不会产生失联);
 *   4. 通过则返回(不写任何东西)。
 * 已计额取数失败(锁忙 / 损坏 / 目录异常)= `ledger_unreadable`(拒,不当 0)。额度数值只来自确认记录,本模块没有任何默认额度。
 * 本目录不引 `budget/`:已计额经注入的只读视图取得(`budget/quota-view.ts` 与 `budget/answer-daily.ts` 的视图满足它)。
 */
import type { BudgetPort, BudgetRequest } from './budget.js';
import { quotaIdentity } from './budget.js';
import { budgetFail } from './records.js';
import { buildPlanOf, evalPlanOf, planCanonical, planDigest } from './run-plan.js';
import type { BuildPlan, EvalPlan, RunPlan } from './run-plan.js';

/** 额度已计额的只读视图(含未结算预留全额)。 */
export interface QuotaUsedReader {
  charged(quotaId: string): Promise<number>;
}

const HEX64 = /^[0-9a-f]{64}$/;

/** 计划由自身字段重建:派生字段(per_pass / worst / ...)被改小 / 键集多余 -> 与原字节不等。 */
function rebuilt(plan: BuildPlan | EvalPlan): BuildPlan | EvalPlan {
  if (plan.kind === 'build')
    return buildPlanOf({
      corpus_lock_sha256: plan.corpus_lock_sha256,
      adapter: plan.adapter,
      protocol: plan.protocol,
      wire_version: plan.wire_version,
      models: plan.models,
      prompt_versions: plan.prompt_versions,
      templates_sha256: plan.templates_sha256,
      chunker_version: plan.chunker_version,
      output_caps: plan.output_caps,
      retry_max_attempts: plan.retry_max_attempts,
      calls: plan.calls,
      tokens: { extract: plan.tokens.extract, verify: plan.tokens.verify },
    });
  return evalPlanOf({
    build_plan_sha256: plan.build_plan_sha256,
    eval_lock_sha256: plan.eval_lock_sha256,
    arms: plan.arms,
    answer_model: plan.answer_model,
    wire_version: plan.wire_version,
    protocol: plan.protocol,
    answer_prompt_version: plan.answer_prompt_version,
    output_cap_tokens: plan.output_cap_tokens,
    output_max_bytes: plan.output_max_bytes,
    retry_max_attempts: plan.retry_max_attempts,
    sample_size: plan.sample_size,
    tokens: { answer_wiki: plan.tokens.answer_wiki, answer_control: plan.tokens.answer_control },
  });
}

export function createQuotaBudgetPort(deps: {
  /** build 额度的已计额(主账本)。 */
  main: QuotaUsedReader;
  /** eval 额度的已计额(该额度身份的答题账本)。 */
  answer: QuotaUsedReader;
}): BudgetPort {
  const main = deps.main;
  const answer = deps.answer;
  return {
    async approve(req: BudgetRequest): Promise<void> {
      // 入口一次性捕获(之后只用局部值,跨 await 不再读调用方持有的对象)
      const r = req as Partial<BudgetRequest> | null | undefined;
      const kind = r?.kind;
      const conf = r?.confirmation;
      const quotaId = r?.quotaId;
      const given = r?.plan;
      if (kind !== 'build' && kind !== 'eval') throw budgetFail('kind');
      if (conf === undefined || conf === null) throw budgetFail('quota_unbound');
      const confDigest = conf.plan_sha256;
      const confBuildMax = conf.build_max_tokens;
      const confEvalMax = conf.eval_max_tokens;
      // MUTATION-ANCHOR: M-QUOTA-PLAN-UNWIRED(缺 plan 仍放行 -> 没有重算也能通过,plan_unwired 用例红)
      if (given === undefined || given === null) throw budgetFail('plan_unwired');
      // MUTATION-ANCHOR: M-QUOTA-UNBOUND(额度身份与确认记录不符 / 缺失仍放行 -> 别的身份的账本被当作本额度,quota_unbound 用例红)
      if (
        typeof quotaId !== 'string' ||
        !HEX64.test(quotaId) ||
        typeof confDigest !== 'string' ||
        quotaId !== quotaIdentity(conf)
      )
        throw budgetFail('quota_unbound');
      const plan = given.value as RunPlan | undefined | null;
      const digest = given.digest;
      if (plan === undefined || plan === null || plan.kind !== kind)
        throw budgetFail('plan_changed');
      // 之后的数值一律取自「由自身字段重建且与请求字节全等」的副本
      let built: BuildPlan | EvalPlan;
      let same: boolean;
      try {
        built = rebuilt(plan as BuildPlan | EvalPlan);
        same = planCanonical(built) === planCanonical(plan);
      } catch {
        // 形状非法的计划(含非 KwError 的取值错误)一律按「计划不自洽」拒,不上抛原生异常
        throw budgetFail('plan_changed');
      }
      // MUTATION-ANCHOR: M-QUOTA-PLAN-REBUILT(不核计划自洽 -> 伪造的小计划(派生数值被改小)仍放行,plan_changed 用例红)
      if (!same || digest !== planDigest(built)) throw budgetFail('plan_changed');
      // MUTATION-ANCHOR: M-QUOTA-PLAN-RECOMPUTE(不比重算摘要与确认里的摘要 / 用确认里的摘要自比 -> 计划变更后旧确认仍有效,plan_changed 用例红)
      if (digest !== confDigest) throw budgetFail('plan_changed');

      const isBuild = built.kind === 'build';
      const cap = isBuild ? confBuildMax : confEvalMax;
      if (typeof cap !== 'number' || !Number.isSafeInteger(cap) || cap <= 0)
        throw budgetFail('quota_unbound');
      const worst = built.kind === 'build' ? built.tokens.worst : built.tokens.worst_total;
      // MUTATION-ANCHOR: M-QUOTA-ESTIMATE-LE-CAP(估算 > 确认额度仍放行 -> estimate_exceeds 用例红)
      if (!(worst <= cap)) throw budgetFail('estimate_exceeds');
      let charged: number;
      try {
        charged = await (isBuild ? main : answer).charged(quotaId);
      } catch {
        // MUTATION-ANCHOR: M-QUOTA-LEDGER-UNREADABLE(读取失败当 0 放行 -> ledger_unreadable 用例红)
        throw budgetFail('ledger_unreadable');
      }
      if (!Number.isSafeInteger(charged) || charged < 0) throw budgetFail('ledger_unreadable');
      const remaining = cap - charged;
      const nMin =
        built.kind === 'build'
          ? Math.min(built.output_caps.extract, built.output_caps.verify)
          : built.output_cap_tokens;
      const need = built.kind === 'build' ? built.tokens.worst : built.tokens.worst_per_attempt;
      // MUTATION-ANCHOR: M-QUOTA-MIN-CALL(n_min 取错(取 max / 取 0)-> 余量不足一笔最小调用的额度进入装配,P21 红)
      if (remaining < nMin) throw budgetFail('quota_exhausted');
      // MUTATION-ANCHOR: M-QUOTA-EXHAUSTED-EARLY(不足一次 attempt 的额度仍进入装配 -> quota_exhausted 用例红)
      if (remaining < need) throw budgetFail('quota_exhausted');
    },
  };
}
