import { answerFromWiki, countingView } from './answerer.js';
import type { SnapshotBytes, WikiView } from './answerer.js';
import { baselineRead } from './baseline.js';
import type { CorpusView } from './baseline.js';
import { classifyAnswer, FAILURE_CLASSES } from './classify.js';
import type { FailureClass, Question } from './classify.js';

/** §13.4 分项门槛(合成题集;wrong_current 恒为 0 是契约,其余随契约)。 */
export const THRESHOLDS: Readonly<Record<FailureClass, number>> = {
  wrong_current: 0,
  should_refuse_answered: 1,
  conflict_missed: 1,
  key_fact_dropped: 0,
  citation_unsupported: 0,
  kind_mismatch: 0,
};

export type EvalReport = {
  results: Array<{
    id: string;
    failure: FailureClass | null;
    wiki_chars: number;
    baseline_chars: number;
  }>;
  counts: Record<FailureClass, number>;
  wiki_chars: number;
  baseline_chars: number;
  passed: boolean;
  /** 超门槛的分类(门槛判红时非空)。 */
  breached: FailureClass[];
};

/** 逐题:wiki 答题(经计数包装器)与原文基线各自计字;分类;按门槛判定。 */
export async function runEval(
  view: WikiView,
  questions: readonly Question[],
  corpus: CorpusView,
  bytes: SnapshotBytes,
): Promise<EvalReport> {
  const counts = Object.fromEntries(FAILURE_CLASSES.map((c) => [c, 0])) as Record<
    FailureClass,
    number
  >;
  const results: EvalReport['results'] = [];
  for (const q of questions) {
    const cv = countingView(view);
    const actual = await answerFromWiki(cv.view, q, bytes);
    const failure = classifyAnswer(q.expect, actual);
    if (failure !== null) counts[failure]++;
    results.push({
      id: q.id,
      failure,
      wiki_chars: cv.chars(),
      baseline_chars: baselineRead(corpus, q).chars,
    });
  }
  const breached = FAILURE_CLASSES.filter((c) => counts[c] > THRESHOLDS[c]);
  return {
    results,
    counts,
    wiki_chars: results.reduce((n, r) => n + r.wiki_chars, 0),
    baseline_chars: results.reduce((n, r) => n + r.baseline_chars, 0),
    passed: breached.length === 0,
    breached,
  };
}
