import type { Freeze, JudgePair } from './judge-pairs.js';
import { KwError } from '../ports/errors.js';
import { isUtcTimestamp } from '../util/utc.js';

/**
 * 语义判定质量报告的判定(CONTRACT §16.6)。纯函数,不调模型、不读文件。
 * PASS 当且仅当:真适配器(gateway / claude-api)+ 远端来源 + 与冻结一致 + 比率由计数**重算**且过线 + 自报 verdict 与重算一致。
 * `endpoint_kind` 是自报字段,不可独证:验收另核该报告所在提交与网关登记(本函数只挡住自报为回环 / fake 的)。
 */
export type QualityReport = {
  adapter: string;
  model: string;
  endpoint_kind: 'remote' | 'loopback';
  endpoint_origin_sha256: string;
  prompt_version: string;
  wire_version: string;
  pairs_sha256: string;
  n_unsupported: number;
  n_supported: number;
  missed: number;
  false_rejected: number;
  recall: number;
  false_reject: number;
  thresholds: { unsupported_recall_min: number; supported_false_reject_max: number };
  tokens_charged: number;
  run_at: string;
  verdict: 'PASS' | 'FAIL';
};

export type QualityVerdict = { ok: true } | { ok: false; reasons: string[] };

const KEYS = [
  'adapter',
  'model',
  'endpoint_kind',
  'endpoint_origin_sha256',
  'prompt_version',
  'wire_version',
  'pairs_sha256',
  'n_unsupported',
  'n_supported',
  'missed',
  'false_rejected',
  'recall',
  'false_reject',
  'thresholds',
  'tokens_charged',
  'run_at',
  'verdict',
] as const;
const REAL_ADAPTERS: readonly string[] = ['gateway', 'claude-api'];
const HEX64 = /^[0-9a-f]{64}$/;
const EPS = 1e-12;

const isObj = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);
const isNonNegInt = (x: unknown): x is number =>
  typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
const isStr = (x: unknown): x is string => typeof x === 'string' && x !== '';

/**
 * 由逐对「是否被拒」结果计 missed / false_rejected。缺结果的对 fail-closed:
 * unsupported 记漏(没证明抓到)、supported 记误拒(没证明放行)。结果里有对集之外的 id -> 抛错。
 */
export function scorePairs(
  pairs: readonly JudgePair[],
  rejected: ReadonlyMap<string, boolean>,
): { missed: number; false_rejected: number } {
  const known = new Set(pairs.map((p) => p.id));
  for (const id of rejected.keys()) {
    if (!known.has(id)) throw new KwError('E_EVAL_JUDGE_PAIRS', { reason: 'unknown_pair_result' });
  }
  let missed = 0;
  let falseRejected = 0;
  for (const p of pairs) {
    const r = rejected.get(p.id);
    if (p.label === 'unsupported' && r !== true) missed++;
    if (p.label === 'supported' && r !== false) falseRejected++;
  }
  return { missed, false_rejected: falseRejected };
}

export function verifyQualityReport(
  report: unknown,
  freeze: Freeze,
  counts: { n_unsupported: number; n_supported: number },
): QualityVerdict {
  if (!isObj(report)) return { ok: false, reasons: ['shape'] };
  const reasons: string[] = [];
  const keys = Object.keys(report).sort().join();
  if (keys !== [...KEYS].sort().join()) return { ok: false, reasons: ['shape:keys'] };
  const r = report;

  for (const k of ['model', 'prompt_version', 'wire_version', 'adapter'] as const)
    if (!isStr(r[k])) reasons.push(`${k}_shape`);
  if (r['endpoint_kind'] !== 'remote' && r['endpoint_kind'] !== 'loopback')
    reasons.push('endpoint_kind_shape');
  else if (r['endpoint_kind'] !== 'remote') reasons.push('endpoint_kind_not_remote');
  // MUTATION-ANCHOR: M-QG-FAKE-OK(接受 fake / 非真适配器来源 -> 放行线 4 被假数据满足)
  if (typeof r['adapter'] === 'string' && !REAL_ADAPTERS.includes(r['adapter']))
    reasons.push('adapter_not_real');
  if (typeof r['endpoint_origin_sha256'] !== 'string' || !HEX64.test(r['endpoint_origin_sha256']))
    reasons.push('endpoint_origin_sha256_shape');
  if (!isNonNegInt(r['tokens_charged'])) reasons.push('tokens_charged_shape');
  if (typeof r['run_at'] !== 'string' || !isUtcTimestamp(r['run_at'])) reasons.push('run_at_shape');
  if (r['verdict'] !== 'PASS' && r['verdict'] !== 'FAIL') reasons.push('verdict_shape');

  // MUTATION-ANCHOR: M-QG-FREEZE-HASH(不核冻结摘要 / 计数 / 阈值)
  if (r['pairs_sha256'] !== freeze.pairs_sha256) reasons.push('pairs_sha256_mismatch');
  // 报告必须出自冻结时登记的判定提示词版本(换提示词后旧报告不得复用)
  // MUTATION-ANCHOR: M-QG-PROMPT-VERSION
  if (r['prompt_version'] !== freeze.judge_prompt_version) reasons.push('prompt_version_mismatch');
  if (r['n_unsupported'] !== counts.n_unsupported) reasons.push('n_unsupported_mismatch');
  if (r['n_supported'] !== counts.n_supported) reasons.push('n_supported_mismatch');
  const th = r['thresholds'];
  if (
    !isObj(th) ||
    th['unsupported_recall_min'] !== freeze.thresholds.unsupported_recall_min ||
    th['supported_false_reject_max'] !== freeze.thresholds.supported_false_reject_max ||
    Object.keys(th).length !== 2
  )
    reasons.push('thresholds_mismatch');

  const nU = counts.n_unsupported;
  const nS = counts.n_supported;
  const missed = r['missed'];
  const falseRejected = r['false_rejected'];
  const missedOk = isNonNegInt(missed) && missed <= nU;
  const frOk = isNonNegInt(falseRejected) && falseRejected <= nS;
  if (!missedOk) reasons.push('missed_range');
  if (!frOk) reasons.push('false_rejected_range');

  let computedPass = false;
  if (missedOk && frOk) {
    // MUTATION-ANCHOR: M-QG-RECOMPUTE(信自报比率而不是由计数重算)
    const recall = (nU - missed) / nU;
    const falseReject = falseRejected / nS;
    const reported = r['recall'];
    const reportedFr = r['false_reject'];
    if (typeof reported !== 'number' || !Number.isFinite(reported)) reasons.push('recall_shape');
    else if (Math.abs(reported - recall) > EPS) reasons.push('recall_mismatch');
    if (typeof reportedFr !== 'number' || !Number.isFinite(reportedFr))
      reasons.push('false_reject_shape');
    else if (Math.abs(reportedFr - falseReject) > EPS) reasons.push('false_reject_mismatch');
    // MUTATION-ANCHOR: M-QG-THRESHOLD(放宽阈值 / 比较符取反)
    const recallOk = recall >= freeze.thresholds.unsupported_recall_min;
    const frPass = falseReject <= freeze.thresholds.supported_false_reject_max;
    if (!recallOk) reasons.push('recall_below_threshold');
    if (!frPass) reasons.push('false_reject_above_threshold');
    computedPass = recallOk && frPass;
    if (r['verdict'] === 'PASS' || r['verdict'] === 'FAIL') {
      if ((r['verdict'] === 'PASS') !== computedPass) reasons.push('verdict_mismatch');
    }
  } else {
    if (typeof r['recall'] !== 'number' || !Number.isFinite(r['recall']))
      reasons.push('recall_shape');
    if (typeof r['false_reject'] !== 'number' || !Number.isFinite(r['false_reject']))
      reasons.push('false_reject_shape');
  }
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

/**
 * 判定器身份(CONTRACT §19.5,S5.2):质量 PASS 必须绑定**当前**判定器,不是只绑对集与提示词。
 * 报告里 `{adapter, model, wire_version, endpoint_origin_sha256}` 逐项等于本次运行的身份;只换协议(`wire_version` 变)、
 * 换模型或换端点,旧 PASS 不可复用。返回不一致的字段名(空 = 全部相等);报告形状已由 `verifyQualityReport` 核过。
 */
export type JudgerIdentity = {
  adapter: string;
  model: string;
  wire_version: string;
  endpoint_origin_sha256: string;
};
export function qualityIdentityMismatch(report: unknown, id: JudgerIdentity): string[] {
  if (!isObj(report)) return ['shape'];
  // MUTATION-ANCHOR: M-QG-IDENTITY-BOUND(漏比任一身份字段 -> 只换协议 / 模型 / 端点的旧 PASS 被复用)
  return (['adapter', 'model', 'wire_version', 'endpoint_origin_sha256'] as const).filter(
    (k) => report[k] !== id[k],
  );
}
