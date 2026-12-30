/**
 * `verifyBatchBudget`(CONTRACT §19.24a,S5.2c-1a):合成批(`judge_quality` / `smoke`)在 G9 位置的预算核对,与 `realcorpus/budget.ts` 的 `verifyBudget`
 * 平行,**无 grant 绑定,有验收记录绑定**。它在函数内**直接从冻结对集重算** `QualityPlan` / `SmokePlan`(与 `kw eval-judge --estimate` 同一函数,
 * `cli/synthetic-plans.ts`),不经 `PlanRecomputer` 端口(真语料的 `PlanRecomputer` 归 S5.2c-1b)。顺序:
 *   位置校验 + 受控读取两份记录 -> 摘要 / 形状(带外摘要核对)-> 验收记录与预算确认互相绑定 -> 冻结对集重算计划 ->
 *   `acceptance.pairs_sha256` = 对集摘要、`acceptance.<kind>_plan_sha256` = 重算摘要、`confirmation.plan_sha256` = 重算摘要 -> `port.approve` -> 签发凭证。
 * 额度身份 = `sha256(plan_sha256 + "\n" + acceptance_sha256)`;额度数值只来自确认记录的 `max_tokens`(凭证带 `cap_tokens`,供装配期传给主账本 `quota` 依赖)。
 * 调用者只有 `cli/synthetic-gate.ts`(依赖闸钉住);生产端口取值见 §19.26-ws。
 */
import type { ValidatedConfig } from '../config/types.js';
import { deepFreeze } from '../eval/freeze.js';
import { fsPortOfReadOnly, readOnlyFsOf } from '../fs/read-only.js';
import type { ReadOnlyFs } from '../fs/read-only.js';
import type { BatchBudgetPort } from '../realcorpus/batch-budget.js';
import type { BatchQuotaRequest } from '../realcorpus/batch-budget-port.js';
import { budgetFail } from '../realcorpus/records.js';
import { planDigest } from '../realcorpus/run-plan.js';
import { readSyntheticRecords } from '../realcorpus/synthetic-paths.js';
import {
  batchQuotaIdentity,
  parseSyntheticAcceptance,
  parseSyntheticBudget,
} from '../realcorpus/synthetic-records.js';
import type { SyntheticKind } from '../realcorpus/synthetic-plan.js';
import { loadFrozenPairs } from './judge-pairs-load.js';
import { syntheticPlansOf, syntheticWireOf } from './synthetic-plans.js';
import { declaresSubject } from '../util/source-subject.js';

/** 通过合成批预算核对的凭证(品牌化:只由 `verifyBatchBudget` 签发)。 */
declare const BATCH_BUDGET_APPROVAL: unique symbol;
export type BatchBudgetApproval = {
  readonly [BATCH_BUDGET_APPROVAL]: true;
  readonly kind: SyntheticKind;
  readonly quota_id: string;
  readonly plan_sha256: string;
  readonly acceptance_sha256: string;
  /** 确认额度(= 确认记录的 `max_tokens`),装配期传给主账本 `quota.maxTokens`。 */
  readonly cap_tokens: number;
  /**
   * 以下五个字段只增(CONTRACT §19.26-w6):让凭证能约束**装配**——受闸入口 `approveForSyntheticBatch` 核「协议版本 / 判定模型名 / 重试上限」
   * 与验证时一致(`synth_identity`),登记 `start` 的来源字段(对集摘要、预算确认摘要)也取自这里,不重读文件。
   */
  readonly wire_version: string;
  readonly model: string;
  readonly retry_max_attempts: number;
  readonly pairs_sha256: string;
  /** 预算确认原始字节的摘要(= 带外 pin,已被 `parseSyntheticBudget` 核对相等)。 */
  readonly confirmation_sha256: string;
};
const issued = new WeakSet<object>();
export const isBatchBudgetApproval = (x: unknown): x is BatchBudgetApproval =>
  typeof x === 'object' && x !== null && issued.has(x);

export type VerifyBatchBudgetInput = {
  kind: SyntheticKind;
  /** 只取 `model` / `egress.{synthetic_batch,real_corpus}` / `sources[].root`;入口一次性深拷贝冻结。 */
  cfg: Pick<ValidatedConfig, 'model' | 'sources'> & {
    egress: Pick<ValidatedConfig['egress'], 'synthetic_batch' | 'real_corpus'>;
  };
  fs: ReadOnlyFs;
  /** 冻结对集所在的夹具根(`<根>/judge-quality/…`)。 */
  fixtureRoot: string;
  /** 带外摘要(调用方经环境变量 / 命令行给出,本函数不读环境)。 */
  pins: { acceptance: string; budget: string };
  port: BatchBudgetPort;
};

export async function verifyBatchBudget(i: VerifyBatchBudgetInput): Promise<BatchBudgetApproval> {
  // 入口一次性捕获并校验:之后只用局部值,不重读可变入参
  const kind: SyntheticKind = i.kind;
  if (kind !== 'judge_quality' && kind !== 'smoke') throw budgetFail('kind');
  const pins = { acceptance: i.pins.acceptance, budget: i.pins.budget };
  const port = i.port;
  const fixtureRoot = i.fixtureRoot;
  const fs = fsPortOfReadOnly(readOnlyFsOf(i.fs));
  const cfg = deepFreeze(
    structuredClone({
      model: i.cfg.model,
      sources: i.cfg.sources.map((s) => ({ root: s.root })),
      subject: declaresSubject(i.cfg.sources),
      synthetic: i.cfg.egress.synthetic_batch,
      real: i.cfg.egress.real_corpus,
    }),
  );
  // MUTATION-ANCHOR: M-BATCHQUOTA-NO-GRANT(合成路径借用真语料块 / 要求 grant -> 独立入口用例红)
  if (cfg.synthetic === undefined) throw budgetFail('synth_unconfigured');
  // 先核配置与模型(不读文件)
  const w = syntheticWireOf(cfg.model);
  // 位置规则与受控读取在同一处(互异 / 互不包含 / 不在语料根之下)
  const reads = await readSyntheticRecords({
    fs,
    synthetic: {
      acceptance_record: cfg.synthetic.acceptance_record.path,
      budget_confirmation: cfg.synthetic.budget_confirmation.path,
    },
    realCorpus: cfg.real,
    roots: cfg.sources.map((s) => s.root),
  });
  if (!reads.acceptance.ok) throw budgetFail(`synth_acceptance_${reads.acceptance.why}`);
  if (!reads.budget.ok) throw budgetFail(`synth_budget_${reads.budget.why}`);
  const acc = parseSyntheticAcceptance(reads.acceptance.bytes, pins.acceptance);
  const conf = parseSyntheticBudget(reads.budget.bytes, pins.budget);
  // MUTATION-ANCHOR: M-BATCHQUOTA-ACC-BOUND(确认不绑验收记录 -> 换验收记录后旧确认仍有效)
  if (conf.value.acceptance_sha256 !== acc.sha256) throw budgetFail('acceptance_binding');
  // 从冻结对集直接重算计划(与 `eval-judge --estimate` 同一函数;本函数不接受调用方给的计划)
  const { freeze, pairs } = await loadFrozenPairs({ fs, fixtureRoot }, cfg.subject);
  // MUTATION-ANCHOR: M-BATCHQUOTA-PAIRS-BOUND(验收记录不绑对集摘要 -> 换对集后旧验收仍有效)
  if (acc.value.pairs_sha256 !== freeze.pairs_sha256) throw budgetFail('pairs_binding');
  const plans = syntheticPlansOf({ ...w, pairs_sha256: freeze.pairs_sha256, pairs });
  const plan = kind === 'judge_quality' ? plans.quality : plans.smoke;
  const digest = planDigest(plan);
  const accPlan =
    kind === 'judge_quality' ? acc.value.quality_plan_sha256 : acc.value.smoke_plan_sha256;
  if (accPlan !== digest) throw budgetFail('plan_binding');
  // MUTATION-ANCHOR: M-BATCHQUOTA-PLAN-SAME-SOURCE(重算与估算报告用两套函数 / 取确认里的摘要自比 -> 计划变更用例红)
  if (conf.value.plan_sha256 !== digest) throw budgetFail('plan_changed');
  const quotaId = batchQuotaIdentity(conf.value);
  const cap = conf.value.max_tokens;
  const req: BatchQuotaRequest = deepFreeze({
    kind,
    plan,
    plan_sha256: digest,
    quota_id: quotaId,
    max_tokens: cap,
  });
  await port.approve(req);
  const out = Object.freeze({
    kind,
    quota_id: quotaId,
    plan_sha256: digest,
    acceptance_sha256: acc.sha256,
    cap_tokens: cap,
    wire_version: w.wire,
    model: w.verifyModel,
    retry_max_attempts: w.retryMax,
    pairs_sha256: freeze.pairs_sha256,
    confirmation_sha256: conf.sha256,
  }) as unknown as BatchBudgetApproval;
  issued.add(out);
  return out;
}
