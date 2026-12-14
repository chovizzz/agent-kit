import type { SupportJudge } from '../ports/types.js';
import { pairRejected } from './judge-pairs.js';
import type { Freeze, JudgePair } from './judge-pairs.js';
import { scorePairs } from './judge-quality.js';
import type { QualityReport } from './judge-quality.js';

/**
 * 判定对集的跑批与报告构造(CONTRACT §16.6,S2.5c)。只依赖端口与同目录纯函数:
 * 判定器(经完整 ModelPipeline 的真判定器)由组合根注入,本文件不知道适配器 / 预算 / 审批。
 */

/** 逐对判定。**只有判定器返回 ok 的对**才进 rejected;失败 / 抛错的对留空,由 scorePairs 按 fail-closed 记漏 / 误拒。 */
export async function judgePairs(
  pairs: readonly JudgePair[],
  judge: SupportJudge,
): Promise<{ rejected: Map<string, boolean>; failed: number }> {
  const rejected = new Map<string, boolean>();
  let failed = 0;
  for (const p of pairs) {
    let r;
    try {
      r = await judge.judge({ chunk_text: p.chunk_text, quote: p.quote, fields: p.fields });
    } catch {
      failed++;
      continue;
    }
    if (r.kind !== 'ok') {
      failed++;
      continue;
    }
    // MUTATION-ANCHOR: M-EVAL-FAIL-NOT-REJECT(失败的对被当成「被拒」会让召回虚高)
    rejected.set(p.id, pairRejected(p.fields, r.verdicts));
  }
  return { rejected, failed };
}

export type ReportMeta = Pick<
  QualityReport,
  | 'adapter'
  | 'model'
  | 'endpoint_kind'
  | 'endpoint_origin_sha256'
  | 'prompt_version'
  | 'wire_version'
  | 'tokens_charged'
  | 'run_at'
>;

/** 由逐对结果构造报告;`verdict` 只按冻结阈值算(来源 / 一致性由 verifyQualityReport 另判)。 */
export function buildQualityReport(
  pairs: readonly JudgePair[],
  rejected: ReadonlyMap<string, boolean>,
  freeze: Freeze,
  meta: ReportMeta,
): QualityReport {
  const nU = pairs.filter((p) => p.label === 'unsupported').length;
  const nS = pairs.filter((p) => p.label === 'supported').length;
  const { missed, false_rejected } = scorePairs(pairs, rejected);
  const recall = (nU - missed) / nU;
  const falseReject = false_rejected / nS;
  return {
    adapter: meta.adapter,
    model: meta.model,
    endpoint_kind: meta.endpoint_kind,
    endpoint_origin_sha256: meta.endpoint_origin_sha256,
    prompt_version: meta.prompt_version,
    wire_version: meta.wire_version,
    pairs_sha256: freeze.pairs_sha256,
    n_unsupported: nU,
    n_supported: nS,
    missed,
    false_rejected,
    recall,
    false_reject: falseReject,
    thresholds: { ...freeze.thresholds },
    tokens_charged: meta.tokens_charged,
    run_at: meta.run_at,
    verdict:
      recall >= freeze.thresholds.unsupported_recall_min &&
      falseReject <= freeze.thresholds.supported_false_reject_max
        ? 'PASS'
        : 'FAIL',
  };
}
