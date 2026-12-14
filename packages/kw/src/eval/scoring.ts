import { classifyAnswer, FAILURE_CLASSES } from './classify.js';
import type { Actual, Expect, FailureClass } from './classify.js';

/** 判分侧确定的一题结果(`actual` 的引用 / 事实在场两项由判分侧独立得出,见 harness)。 */
export type ScoredItem = {
  id: string;
  expect: Expect;
  actual: Actual;
  over_budget: boolean;
  chars: number;
  calls: number;
};

export type ArmScore = {
  n: number;
  counts: Record<FailureClass, number>;
  /** 值正确的题数(failure 为空或 citation_unsupported)。 */
  correct: number;
  correct_rate: number | null;
  /** 引用分母:值正确的作答数;分子:其中独立重解析成立者。 */
  cite_den: number;
  cite_ok: number;
  cite_rate: number | null;
  chars: number;
  calls: number;
  over_budget: number;
};

/** 单题分类:预算耗尽无条件 kind_mismatch(优先于期望种类,含期望拒答的题)。 */
export function classifyItem(it: ScoredItem): FailureClass | null {
  // MUTATION-ANCHOR: M-SCORE-OVERBUDGET
  if (it.over_budget) return 'kind_mismatch';
  return classifyAnswer(it.expect, it.actual);
}

export function scoreArm(items: readonly ScoredItem[]): ArmScore {
  const counts = Object.fromEntries(FAILURE_CLASSES.map((c) => [c, 0])) as Record<
    FailureClass,
    number
  >;
  let correct = 0;
  let cite_den = 0;
  let cite_ok = 0;
  for (const it of items) {
    const f = classifyItem(it);
    if (f !== null) counts[f]++;
    // MUTATION-ANCHOR: M-SCORE-CORRECT-RATE
    if (f === null || f === 'citation_unsupported') correct++;
    if (f === null || f === 'citation_unsupported') {
      if (it.expect.kind === 'answer') {
        cite_den++;
        if (f === null) cite_ok++;
      }
    }
  }
  const n = items.length;
  return {
    n,
    counts,
    correct,
    correct_rate: n === 0 ? null : correct / n,
    cite_den,
    cite_ok,
    cite_rate: cite_den === 0 ? null : cite_ok / cite_den,
    chars: items.reduce((a, b) => a + b.chars, 0),
    calls: items.reduce((a, b) => a + b.calls, 0),
    over_budget: items.filter((i) => i.over_budget).length,
  };
}

export type GateStatus = 'pass' | 'fail' | 'unset';
export type Gate = {
  name: string;
  status: GateStatus;
  observed: number | null;
  limit: number | null;
};

const isObj = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);
const isNonNegInt = (x: unknown): x is number =>
  typeof x === 'number' && Number.isInteger(x) && x >= 0;
const isRate = (x: unknown): x is number =>
  typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 1;

/**
 * 门槛判定(CONTRACT §18.5):每个闸**正面满足**才 pass;门槛缺失 / null / 非有限 / 越界 / 放宽 → `unset`(不过)。
 * `thresholds` 按不可信输入处理(不依赖 verifyFreeze 的前置校验)。
 */
export function judgeGates(
  thresholds: unknown,
  score: ArmScore,
  sampleSize: number,
): { passed: boolean; gates: Gate[] } {
  const th = isObj(thresholds) ? thresholds : {};
  const countGate = (name: FailureClass, limitOk: (x: unknown) => x is number): Gate => {
    const raw = th[`${name}_max`];
    const observed = score.counts[name];
    if (!limitOk(raw)) return { name, status: 'unset', observed, limit: null };
    // MUTATION-ANCHOR: M-GATE-POSITIVE
    return { name, status: observed <= raw ? 'pass' : 'fail', observed, limit: raw };
  };
  const zero = (x: unknown): x is number => x === 0;
  const le1 = (x: unknown): x is number => isNonNegInt(x) && x <= 1;
  const rateGate = (name: string, key: string, observed: number | null): Gate => {
    const raw = th[key];
    if (!isRate(raw)) return { name, status: 'unset', observed, limit: null };
    if (observed === null) return { name, status: 'fail', observed, limit: raw };
    return { name, status: observed >= raw ? 'pass' : 'fail', observed, limit: raw };
  };
  const gates: Gate[] = [
    // MUTATION-ANCHOR: M-GATE-WRONG-CURRENT-ZERO
    countGate('wrong_current', zero),
    // MUTATION-ANCHOR: M-GATE-REFUSE-LE1
    countGate('should_refuse_answered', le1),
    // MUTATION-ANCHOR: M-GATE-CONFLICT-LE1
    countGate('conflict_missed', le1),
    countGate('kind_mismatch', zero),
    countGate('key_fact_dropped', isNonNegInt),
    rateGate('answer_rate', 'answer_rate_min', score.correct_rate),
    rateGate('citation_support', 'citation_support_min', score.cite_rate),
    {
      name: 'sample_complete',
      status: score.n === sampleSize && score.n > 0 ? 'pass' : 'fail',
      observed: score.n,
      limit: sampleSize,
    },
  ];
  // MUTATION-ANCHOR: M-GATE-UNSET-FAILCLOSED
  return { passed: gates.every((g) => g.status === 'pass'), gates };
}
