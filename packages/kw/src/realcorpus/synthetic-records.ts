/**
 * 合成批两份受控记录的解析与额度身份(CONTRACT §19.24a,S5.2c-1a):合成验收记录与合成预算确认。
 * 口径同 `records.ts`(带外摘要核对 -> 严格 UTF-8 -> 规范 JSON 往返字节全等 -> 键集严格相等 -> 字段形状);失败一律
 * `E_REAL_BUDGET_UNCONFIRMED{part}`(合成批没有 grant,整条路径都在预算确认语义下 fail-closed)。
 * 工具只验绑定,不验谁提供(同 §19.2 诚实边界)。**预算数值只来自确认记录的 `max_tokens`**,代码里没有任何额度默认值。
 */
import { isLabel } from '../corpus/lock.js';
import { sha256Hex } from '../util/hash.js';
import { budgetFail, isDate, isHex, openRecord, posInt } from './records.js';
import type { Parsed } from './records.js';

/** 合成验收记录:绑定冻结对集(`PAIRS.sha256` 的摘要)与两份计划摘要。 */
export type SyntheticAcceptance = {
  accepted_by: string;
  accepted_on: string;
  pairs_sha256: string;
  quality_plan_sha256: string;
  smoke_plan_sha256: string;
};

/** 合成预算确认:绑定计划摘要与验收记录原始字节的摘要;`max_tokens` = 该额度身份的确认额度。 */
export type SyntheticBudgetConfirmation = {
  by: string;
  on: string;
  plan_sha256: string;
  acceptance_sha256: string;
  max_tokens: number;
};

export function parseSyntheticAcceptance(
  bytes: Uint8Array,
  pin: string,
): Parsed<SyntheticAcceptance> {
  const o = openRecord(
    bytes,
    pin,
    'synth_acceptance',
    ['accepted_by', 'accepted_on', 'pairs_sha256', 'quality_plan_sha256', 'smoke_plan_sha256'],
    [],
    budgetFail,
  );
  // MUTATION-ANCHOR: M-BATCHQUOTA-ACC-SHAPE(字段形状放宽 / 漏检任一字段 -> 半成品验收记录放行)
  if (
    !isLabel(o['accepted_by']) ||
    !isDate(o['accepted_on']) ||
    !isHex(o['pairs_sha256']) ||
    !isHex(o['quality_plan_sha256']) ||
    !isHex(o['smoke_plan_sha256'])
  )
    throw budgetFail('synth_acceptance_shape');
  return {
    sha256: pin,
    value: {
      accepted_by: o['accepted_by'],
      accepted_on: o['accepted_on'],
      pairs_sha256: o['pairs_sha256'],
      quality_plan_sha256: o['quality_plan_sha256'],
      smoke_plan_sha256: o['smoke_plan_sha256'],
    },
  };
}

export function parseSyntheticBudget(
  bytes: Uint8Array,
  pin: string,
): Parsed<SyntheticBudgetConfirmation> {
  const o = openRecord(
    bytes,
    pin,
    'synth_budget',
    ['by', 'on', 'plan_sha256', 'acceptance_sha256', 'max_tokens'],
    [],
    budgetFail,
  );
  // MUTATION-ANCHOR: M-BATCHQUOTA-BUDGET-SHAPE(字段形状放宽 / max_tokens 不要求正安全整数 -> 半成品 / 零额度确认放行)
  if (
    !isLabel(o['by']) ||
    !isDate(o['on']) ||
    !isHex(o['plan_sha256']) ||
    !isHex(o['acceptance_sha256']) ||
    !posInt(o['max_tokens'])
  )
    throw budgetFail('synth_budget_shape');
  return {
    sha256: pin,
    value: {
      by: o['by'],
      on: o['on'],
      plan_sha256: o['plan_sha256'],
      acceptance_sha256: o['acceptance_sha256'],
      max_tokens: o['max_tokens'],
    },
  };
}

/** 合成批额度身份 = `sha256(plan_sha256 + "\n" + acceptance_sha256)`(§19.2 G9):不含 `by` / `on` / `max_tokens`,改日期或复制确认文件不得到新额度。 */
export const batchQuotaIdentity = (
  c: Pick<SyntheticBudgetConfirmation, 'plan_sha256' | 'acceptance_sha256'>,
): string =>
  // MUTATION-ANCHOR: M-BATCHQUOTA-IDENTITY-NO-DATE(把 by / on / max_tokens 并入身份 -> 改日期 / 额度数值即得新额度)
  sha256Hex(`${c.plan_sha256}\n${c.acceptance_sha256}`);
