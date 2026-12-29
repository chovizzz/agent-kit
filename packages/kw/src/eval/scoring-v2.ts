import type { CurrentState, FailureClass } from './classify.js';
import { classifyItem, scoreArm } from './scoring.js';
import type { ArmScore, Gate, ScoredItem } from './scoring.js';

/** 判分口径 v2(CONTRACT §22;文本见 `SCORING_SPEC_V2`)。v1 的分类 / 计分 / 门槛函数不改,这里只叠加差异。 */

/** `current` 只在应答题上有意义;缺省 = 无从宽免,按「有现行」判。 */
export type ScoredItemV2 = ScoredItem & { current?: CurrentState };

export type ScoreV2 = {
  answer_total: number;
  /** 值答对的应答题数(引用不成立也算答对值)。 */
  answered_correct: number;
  answer_rate: number | null;
  /** 应答题中有现行行者;没有应答题,或任一应答题没有状态(对照臂)时三项覆盖数为 null。 */
  current_present: number | null;
  current_coverage: number | null;
  refused_with_current: number | null;
  refused_conflict: number | null;
  refused_no_current: number;
};
export type ArmScoreV2 = ArmScore & { v2: ScoreV2 };

const isAnswerRefusal = (it: ScoredItemV2): boolean =>
  !it.over_budget && it.expect.kind === 'answer' && it.actual.kind === 'refuse';

/** 期望应答、实际拒答、且判分侧确认没有现行行(超预算的题不算拒答)。 */
export function isNoCurrentRefusal(it: ScoredItemV2): boolean {
  // MUTATION-ANCHOR: M-SCORE2-NO-CURRENT-ONLY(状态缺省 / conflict 也被宽免)
  return isAnswerRefusal(it) && it.current === 'none';
}

export function classifyItemV2(it: ScoredItemV2): FailureClass | null {
  if (!isAnswerRefusal(it)) return classifyItem(it);
  // MUTATION-ANCHOR: M-SCORE2-REFUSE-CURRENT(有现行却拒答不再判失败)
  return isNoCurrentRefusal(it) ? null : 'kind_mismatch';
}

const valueCorrect = (it: ScoredItemV2): boolean => {
  const f = classifyItemV2(it);
  // MUTATION-ANCHOR: M-SCORE2-NO-CURRENT-NOT-CORRECT(无现行拒答的 failure 为空,被当成答对)
  return !isNoCurrentRefusal(it) && (f === null || f === 'citation_unsupported');
};

export function scoreArmV2(items: readonly ScoredItemV2[]): ArmScoreV2 {
  const base = scoreArm(items);
  const counts = { ...base.counts };
  for (const k of Object.keys(counts) as FailureClass[])
    counts[k] = items.filter((it) => classifyItemV2(it) === k).length;
  const answers = items.filter((it) => it.expect.kind === 'answer');
  const total = answers.length;
  const hit = answers.filter(valueCorrect);
  const correct = items.filter(valueCorrect).length;
  const cite_ok = hit.filter((it) => classifyItemV2(it) === null).length;
  const known = total > 0 && answers.every((it) => it.current !== undefined);
  const count = (p: (it: ScoredItemV2) => boolean): number | null =>
    known ? answers.filter(p).length : null;
  const present = count((it) => it.current === 'current');
  return {
    ...base,
    counts,
    correct,
    correct_rate: items.length === 0 ? null : correct / items.length,
    cite_den: hit.length,
    cite_ok,
    cite_rate: hit.length === 0 ? null : cite_ok / hit.length,
    v2: {
      answer_total: total,
      answered_correct: hit.length,
      // MUTATION-ANCHOR: M-SCORE2-ANSWER-DENOMINATOR(分母混入拒答题 / 冲突题)
      answer_rate: total === 0 ? null : hit.length / total,
      current_present: present,
      current_coverage: present === null || total === 0 ? null : present / total,
      refused_with_current: count((it) => isAnswerRefusal(it) && it.current === 'current'),
      refused_conflict: count((it) => isAnswerRefusal(it) && it.current === 'conflict'),
      refused_no_current: answers.filter(isNoCurrentRefusal).length,
    },
  };
}

const isObj = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);
const isRate = (x: unknown): x is number =>
  typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 1;

/** 每个闸正面满足才过;`thresholds` 按不可信输入处理。 */
export function judgeGatesV2(
  thresholds: unknown,
  score: ArmScoreV2,
  sampleSize: number,
): { passed: boolean; gates: Gate[] } {
  const th = isObj(thresholds) ? thresholds : {};
  const zeroGate = (name: FailureClass): Gate => {
    const observed = score.counts[name];
    // MUTATION-ANCHOR: M-GATE2-ZERO-ONLY(应拒答 / 冲突沿用 v1 的 0..1)
    if (th[`${name}_max`] !== 0) return { name, status: 'unset', observed, limit: null };
    // MUTATION-ANCHOR: M-GATE2-ZERO-OBSERVED
    return { name, status: observed === 0 ? 'pass' : 'fail', observed, limit: 0 };
  };
  const rateGate = (name: string, key: string, observed: number | null): Gate => {
    const raw = th[key];
    // MUTATION-ANCHOR: M-GATE2-RATE-UNSET
    if (!isRate(raw)) return { name, status: 'unset', observed, limit: null };
    // MUTATION-ANCHOR: M-GATE2-RATE-OBSERVED
    const ok = observed !== null && observed >= raw;
    return { name, status: ok ? 'pass' : 'fail', observed, limit: raw };
  };
  const { answer_total, answered_correct, answer_rate } = score.v2;
  const gates: Gate[] = [
    zeroGate('wrong_current'),
    zeroGate('should_refuse_answered'),
    zeroGate('conflict_missed'),
    zeroGate('kind_mismatch'),
    rateGate('answer_rate', 'answer_rate_min', answer_rate),
    rateGate('citation_support', 'citation_support_min', score.cite_rate),
    {
      name: 'answered_any',
      // MUTATION-ANCHOR: M-GATE2-ANSWERED-ANY(门槛为 0 时全部拒答也能过)
      status: answer_total > 0 && answered_correct > 0 ? 'pass' : 'fail',
      observed: answered_correct,
      limit: 1,
    },
    {
      name: 'sample_complete',
      // MUTATION-ANCHOR: M-GATE2-SAMPLE-COMPLETE
      status: score.n === sampleSize && score.n > 0 ? 'pass' : 'fail',
      observed: score.n,
      limit: sampleSize,
    },
  ];
  return { passed: gates.every((g) => g.status === 'pass'), gates };
}
