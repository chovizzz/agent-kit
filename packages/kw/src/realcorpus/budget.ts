/**
 * G9 预算闸(CONTRACT §19.2 / §19.14)。本段(S5.2)只做**记录绑定**:预算确认的带外摘要、键集、与 grant 的绑定、
 * 与配置预算的**相等**(不是「不超过」)。运行计划重算、估算上界核对、账本额度(额度身份、并发、崩溃全额入账)属 S5.2c,
 * 经 `BudgetPort` 接入;**生产接线给恒拒实现**(`denyAllBudgetPort`),故 S5.2c 落地前任何真语料 build / eval 都过不了 G9。
 * 缺省 = 拒:没有端口 / 端口未接线 / 值缺失一律 `E_REAL_BUDGET_UNCONFIRMED`,不取缺省值、不猜数值。
 */
import { deepFreeze } from '../eval/freeze.js';
import { readSmallFile } from '../fs/util.js';
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import { sha256Hex } from '../util/hash.js';
import type { RealKind } from './approvals.js';
import { parseBudgetConfirmation } from './records.js';
import type { BudgetConfirmation } from './records.js';

const unconfirmed = (part: string): KwError => new KwError('E_REAL_BUDGET_UNCONFIRMED', { part });

/** 额度身份 = `plan_sha256` + `grant_sha256`(§19.2 G9):**不含** `by` / `on`,改日期或复制确认文件不会得到新额度。 */
export const quotaIdentity = (
  c: Pick<BudgetConfirmation, 'plan_sha256' | 'grant_sha256'>,
): string =>
  // MUTATION-ANCHOR: M-RC-QUOTA-IDENTITY-NO-DATE(把 by / on 并入身份 -> 复制确认文件改日期即得新额度)
  sha256Hex(`${c.plan_sha256}\n${c.grant_sha256}`);

export type BudgetRequest = {
  kind: RealKind;
  confirmation: BudgetConfirmation;
  quotaId: string;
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
};
const issuedBudget = new WeakSet<object>();
export const isBudgetApproval = (x: unknown): x is BudgetApproval =>
  typeof x === 'object' && x !== null && issuedBudget.has(x);

export async function verifyBudget(i: {
  fs: FsPort;
  path: string;
  pin: string;
  kind: RealKind;
  grantSha256: string;
  /** 配置里的构建预算(`model.budget.build_max_tokens`)。 */
  configBuildMaxTokens: number;
  /** 评测预算:配置里尚无该字段,由调用方提供;eval 缺值 -> 拒(不取缺省)。 */
  configEvalMaxTokens: number | undefined;
  port: BudgetPort;
}): Promise<BudgetApproval> {
  let bytes: Uint8Array | null;
  try {
    bytes = await readSmallFile(i.fs, i.path, 64 * 1024);
  } catch {
    throw unconfirmed('unreadable');
  }
  if (bytes === null) throw unconfirmed('missing');
  const rec = parseBudgetConfirmation(bytes, i.pin, i.kind).value;
  // MUTATION-ANCHOR: M-RC-ATTESTATION-BOUND-BUDGET(确认不绑 grant -> 换授权后旧确认仍有效)
  if (rec.grant_sha256 !== i.grantSha256) throw unconfirmed('grant_binding');
  // MUTATION-ANCHOR: M-RC-BUDGET-BEFORE-CALL(相等改成「不超过」/ 不比 -> 配置预算与确认值脱钩)
  if (rec.build_max_tokens !== i.configBuildMaxTokens) throw unconfirmed('build_max_tokens');
  if (i.kind === 'eval') {
    if (i.configEvalMaxTokens === undefined) throw unconfirmed('eval_budget_unset');
    if (rec.eval_max_tokens !== i.configEvalMaxTokens) throw unconfirmed('eval_max_tokens');
  }
  const quotaId = quotaIdentity(rec);
  // 端口拿深冻结的副本(改不动);凭证只用调用前已核对并捕获的值签发
  const planSha = rec.plan_sha256;
  const grantSha = rec.grant_sha256;
  await i.port.approve({ kind: i.kind, confirmation: deepFreeze({ ...rec }), quotaId });
  const out = Object.freeze({
    kind: i.kind,
    quota_id: quotaId,
    plan_sha256: planSha,
    grant_sha256: grantSha,
  }) as unknown as BudgetApproval;
  issuedBudget.add(out);
  return out;
}
