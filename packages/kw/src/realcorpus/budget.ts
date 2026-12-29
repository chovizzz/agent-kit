/**
 * G9 预算闸(CONTRACT §19.2 / §19.14)。本段(S5.2)只做**记录绑定**:预算确认的带外摘要、键集、与 grant 的绑定、
 * 与配置预算的**相等**(不是「不超过」)。运行计划重算、估算上界核对、账本额度(额度身份、并发、崩溃全额入账)属 S5.2c,
 * 经 `BudgetPort` 接入;**生产接线给恒拒实现**(`denyAllBudgetPort`),故 S5.2c 落地前任何真语料 build / eval 都过不了 G9。
 * 缺省 = 拒:没有端口 / 端口未接线 / 值缺失一律 `E_REAL_BUDGET_UNCONFIRMED`,不取缺省值、不猜数值。
 */
import type { ValidatedConfig } from '../config/types.js';
import { deepFreeze } from '../eval/freeze.js';
import type { Frozen } from '../eval/freeze.js';
import { KwError } from '../ports/errors.js';
import type { ControlRead } from './locations.js';
import { sha256Hex } from '../util/hash.js';
import type { RealKind } from './approvals.js';
import { parseBudgetConfirmation } from './records.js';
import type { BudgetConfirmation, TestedRelease } from './records.js';
import type { RunPlan } from './run-plan.js';
import type { VerifiedCorpus } from './verified-corpus.js';

const unconfirmed = (part: string): KwError => new KwError('E_REAL_BUDGET_UNCONFIRMED', { part });

/** 额度身份 = `plan_sha256` + `grant_sha256`(§19.2 G9):**不含** `by` / `on`,改日期或复制确认文件不会得到新额度。 */
export const quotaIdentity = (
  c: Pick<BudgetConfirmation, 'plan_sha256' | 'grant_sha256'>,
): string =>
  // MUTATION-ANCHOR: M-RC-QUOTA-IDENTITY-NO-DATE(把 by / on 并入身份 -> 复制确认文件改日期即得新额度)
  sha256Hex(`${c.plan_sha256}\n${c.grant_sha256}`);

/** 重算出的运行计划与它的摘要(摘要 = `planDigest(value)`;由注入的 `PlanRecomputer` 给出,端口自己再核一遍)。 */
export type RecomputedPlan = { digest: string; value: RunPlan };
/**
 * 运行计划重算端口(CONTRACT §19.24b,S5.2c-1b):闸在 G9 位置、从**已验证**的语料 / 冻结物重算运行计划,**不读**确认文件里的任何数值。
 * `realcorpus/` 不得引 `pipeline/` / `source/`(依赖闸),所以重算实现(`cli/real-plan.ts`)经本端口注入;它与 `kw build|eval --estimate` 的落盘报告走同一个计划构造(同源)。
 */
export type PlanRecomputer = (ctx: {
  kind: RealKind;
  cfg: ValidatedConfig;
  corpus: VerifiedCorpus;
  frozen?: Frozen;
}) => Promise<RecomputedPlan>;

export type BudgetRequest = {
  kind: RealKind;
  confirmation: BudgetConfirmation;
  quotaId: string;
  /**
   * 只增(S5.2c-1b):闸注入了 `PlanRecomputer` 时带上重算结果(深冻结副本);不注入则缺省 = 现状。
   * 缺 `plan` 的请求交给真额度端口 -> `plan_unwired`(fail-closed:没有重算就没有「计划与确认一致」)。
   */
  plan?: RecomputedPlan;
};
/** 额度端口(S5.2c 实现):重算运行计划并核 `plan_sha256`、估算上界 ≤ 确认值、额度未被占用。不满足 -> 抛 `E_REAL_BUDGET_UNCONFIRMED`。 */
export interface BudgetPort {
  approve(req: BudgetRequest): Promise<void>;
}
/** 生产接线(S5.2):恒拒。S5.2c 之前没有任何路径能满足 G9。 */
export const denyAllBudgetPort: BudgetPort = {
  approve: () => Promise.reject(unconfirmed('port_not_wired')),
};

/** 通过 G9 的凭证(品牌化:只由 `verifyBudget` 签发)。 */
declare const BUDGET_APPROVAL: unique symbol;
export type BudgetApproval = {
  readonly [BUDGET_APPROVAL]: true;
  readonly kind: RealKind;
  readonly quota_id: string;
  readonly plan_sha256: string;
  readonly grant_sha256: string;
  /** 确认额度(build = `build_max_tokens`,eval = `eval_max_tokens`;均已核等于配置值):供装配期传给额度依赖(`quota.maxTokens` / 答题闸 `evalMaxTokens`)。 */
  readonly cap_tokens: number;
  /**
   * 预算确认原始字节的摘要(= 已被 `parseBudgetConfirmation` 核对相等的带外 pin;只增,KW5 W9):供 attempt `start` 的 `budget_confirmation_ref`。
   * 取自解析函数返回的摘要,不重读文件、不另算。
   */
  readonly confirmation_sha256: string;
  /** 被批准的发布版(CONTRACT §26 第 1 条):kind `eval` 必有,build 没有。**不进**额度身份:换发布版重签,已计额照旧累计。 */
  readonly tested_release?: TestedRelease;
};
const issuedBudget = new WeakSet<object>();
export const isBudgetApproval = (x: unknown): x is BudgetApproval =>
  typeof x === 'object' && x !== null && issuedBudget.has(x);

/** 评测的确认必须写明批准的是哪一个发布版;1 版记录(没有这两个键)一律拒,不当「未绑定」放行。 */
function testedReleaseOf(kind: RealKind, rec: BudgetConfirmation): TestedRelease | undefined {
  if (kind !== 'eval') return undefined;
  const { release_id, release_sha256 } = rec;
  // MUTATION-ANCHOR: M-EVALBIND-V1-DENY(1 版确认放行 -> 评测一个没有写进批准的发布版)
  if (release_id === undefined || release_sha256 === undefined)
    throw unconfirmed('release_unbound');
  return Object.freeze({ release_id, release_sha256 });
}

/** 从通过物取批准绑定的发布版;没有 = 拒(防御纵深:`verifyBudget` 签发的 eval 批准必有)。 */
export function approvedReleaseOf(b: BudgetApproval): TestedRelease {
  if (b.tested_release === undefined) throw unconfirmed('release_unbound');
  return b.tested_release;
}
/** 要测的 id 必须是被批准的 id(打开发布版之前比)。 */
export function assertApprovedReleaseId(approved: TestedRelease, release_id: string): void {
  // MUTATION-ANCHOR: M-EVALBIND-ID(不比 -> 命令行换一个发布版 id 仍打开并评测)
  if (approved.release_id !== release_id) throw unconfirmed('release_id');
}
/** 打开的发布版的信任锚摘要必须是被批准的摘要(登记之前比;id 相同内容不同的发布版在此拒)。 */
export function assertApprovedReleaseSha(approved: TestedRelease, release_sha256: string): void {
  // MUTATION-ANCHOR: M-EVALBIND-SHA(不比 -> 批准的 id 不变、内容换过的发布版仍被评测)
  if (approved.release_sha256 !== release_sha256) throw unconfirmed('release_sha256');
}

export async function verifyBudget(i: {
  /** G8 受控读取(打开后复核)的结果;本函数不再按路径打开文件。 */
  read: ControlRead;
  pin: string;
  kind: RealKind;
  grantSha256: string;
  /** 配置里的构建预算(`model.budget.build_max_tokens`)。 */
  configBuildMaxTokens: number;
  /** 评测预算:配置里尚无该字段,由调用方提供;eval 缺值 -> 拒(不取缺省)。 */
  configEvalMaxTokens: number | undefined;
  port: BudgetPort;
  /** 计划重算(闸在 G9 位置闭包 `PlanRecomputer`;缺省 = 不带 `plan`)。在全部本地核对通过之后、端口之前调用一次。 */
  recompute?: () => Promise<RecomputedPlan>;
}): Promise<BudgetApproval> {
  // 入口一次性捕获并校验 kind:之后的分支、端口请求与签发只用这个局部值(不重读可变入参)
  const kind: RealKind = i.kind;
  if (kind !== 'build' && kind !== 'eval') throw unconfirmed('kind');
  if (!i.read.ok) throw unconfirmed(i.read.why);
  const parsed = parseBudgetConfirmation(i.read.bytes, i.pin, kind);
  const rec = parsed.value;
  const confirmationSha = parsed.sha256;
  const tested = testedReleaseOf(kind, rec);
  // MUTATION-ANCHOR: M-RC-ATTESTATION-BOUND-BUDGET(确认不绑 grant -> 换授权后旧确认仍有效)
  if (rec.grant_sha256 !== i.grantSha256) throw unconfirmed('grant_binding');
  // MUTATION-ANCHOR: M-RC-BUDGET-BEFORE-CALL(相等改成「不超过」/ 不比 -> 配置预算与确认值脱钩)
  if (rec.build_max_tokens !== i.configBuildMaxTokens) throw unconfirmed('build_max_tokens');
  if (kind === 'eval') {
    if (i.configEvalMaxTokens === undefined) throw unconfirmed('eval_budget_unset');
    if (rec.eval_max_tokens !== i.configEvalMaxTokens) throw unconfirmed('eval_max_tokens');
  }
  const quotaId = quotaIdentity(rec);
  const cap = kind === 'eval' ? (rec.eval_max_tokens as number) : rec.build_max_tokens;
  // 端口拿深冻结的副本(改不动);凭证只用调用前已核对并捕获的值签发
  const planSha = rec.plan_sha256;
  const grantSha = rec.grant_sha256;
  const recompute = i.recompute;
  let plan: RecomputedPlan | undefined;
  if (recompute !== undefined) {
    const got = await recompute();
    // 重算结果过信任边界:形状在此核(摘要是 64 位小写十六进制、值是对象),之后只用深冻结的副本
    if (
      typeof got !== 'object' ||
      got === null ||
      typeof got.digest !== 'string' ||
      !/^[0-9a-f]{64}$/.test(got.digest) ||
      typeof got.value !== 'object' ||
      got.value === null
    )
      throw unconfirmed('plan_recompute');
    plan = deepFreeze({ digest: got.digest, value: structuredClone(got.value) });
  }
  await i.port.approve({
    kind,
    confirmation: deepFreeze({ ...rec }),
    quotaId,
    ...(plan !== undefined ? { plan } : {}),
  });
  const out = Object.freeze({
    kind,
    quota_id: quotaId,
    plan_sha256: planSha,
    grant_sha256: grantSha,
    cap_tokens: cap,
    confirmation_sha256: confirmationSha,
    ...(tested !== undefined ? { tested_release: tested } : {}),
  }) as unknown as BudgetApproval;
  issuedBudget.add(out);
  return out;
}
