/**
 * 判分口径 v1(CONTRACT §18.3):冻结锁里的 `scoring_sha256` 是本文本(各行以换行连接,无结尾换行)的 SHA-256。
 * 改任何一行都必须重新冻结;每行不含引号与反斜杠(便于脚本取出复算)。
 */
export const SCORING_SPEC_V1_LINES: readonly string[] = [
  'kw-eval-scoring v1',
  'unit: text counted in UTF-16 code units; source bytes counted in bytes (upper bound); every tool call counts 1',
  'classify: over_budget is kind_mismatch before anything else, even when the expected kind is refuse',
  'classify: expect answer and actual answer with other value is wrong_current; same value without citation support is citation_unsupported',
  'classify: expect answer and actual refuse with fact absent from the wiki is key_fact_dropped; other kind mismatch is kind_mismatch',
  'classify: expect refuse and actual answer is should_refuse_answered; expect conflict and actual answer is conflict_missed',
  'citation: judged by the scorer re-parsing the cited span against frozen bytes; the arm self-report is never used',
  'fact_present: judged by the scorer from the evaluated release, never from the arm',
  'correct_rate: questions with failure none or citation_unsupported, divided by sample_size',
  'citation_support: value-correct answers whose citation holds, divided by value-correct answers; zero denominator never passes',
  'gate: every gate must be positively satisfied; a missing, null or non-finite threshold is unset and never passes',
  'gate: wrong_current_max and kind_mismatch_max must be 0; should_refuse_answered_max and conflict_missed_max are integers 0 to 1',
  'gate: sample_size must equal the number of scored questions and be greater than 0',
  'comparison: char ratio and correct_rate delta against the control arm are reported only and never gate',
];
export const SCORING_SPEC_V1 = SCORING_SPEC_V1_LINES.join('\n');

/**
 * 判分口径 v2(CONTRACT §22):与 v1 并存,由锁里的 `scoring_sha256` 选版;摘要算法与行约束同 v1。
 */
export const SCORING_SPEC_V2_LINES: readonly string[] = [
  'kw-eval-scoring v2',
  'unit: text counted in UTF-16 code units; source bytes counted in bytes (upper bound); every tool call counts 1',
  'classify: over_budget is kind_mismatch before anything else, even when the expected kind is refuse',
  'classify: expect answer and actual answer with other value is wrong_current; same value without citation support is citation_unsupported',
  'classify: values are compared character by character; there is no equivalence table',
  'classify: once the read meter has refused a read the question is over_budget, even if the arm caught the error',
  'input: every expect answer question needs a non-empty frozen value',
  'input: an arm output or a current_row state with an invalid shape aborts the evaluation; it is never turned into a refusal',
  'classify: expect answer and actual refuse with no current row is not a failure by itself; it counts against answer_rate and is reported as refused_no_current',
  'classify: expect answer and actual refuse with a current row, or with a conflict, is kind_mismatch; other kind mismatch is kind_mismatch; key_fact_dropped is never produced',
  'classify: expect refuse and actual answer is should_refuse_answered; expect conflict and actual answer is conflict_missed',
  'current_row: judged by the scorer from the evaluated release, never reported by an arm and never passed to an arm',
  'current_row: matched by entity type, normalized entity key and attribute of the frozen fact_key; every expect answer question needs a fact_key of three non-empty parts',
  'current_row: a frozen scope matches only the identical scope string; without a frozen scope all scopes of the key are considered together',
  'current_row: current if any matched fact has a row with status current; else conflict if any matched fact or row is marked conflict; else current if any matched fact has outcome current; else none',
  'current_row: the control arm reads the original files, so each of its refusals on an expect answer question is kind_mismatch and its coverage figures are null',
  'citation: judged by the scorer re-parsing the cited span against frozen bytes; the arm self-report is never used',
  'answer_rate: expect answer questions answered with the frozen value (failure none or citation_unsupported), divided by all expect answer questions; refuse and conflict questions are not counted',
  'citation_support: value-correct answers whose citation holds, divided by value-correct answers; zero denominator never passes',
  'correct_rate: reported only; questions with failure none or citation_unsupported, leaving out refused_no_current, divided by sample_size',
  'report: current_coverage, refused_with_current, refused_conflict, refused_no_current, answer_rate and citation support are listed separately',
  'gate: every gate must be positively satisfied; a missing, null or non-finite threshold is unset and never passes',
  'gate: wrong_current_max, kind_mismatch_max, should_refuse_answered_max and conflict_missed_max must all be 0',
  'gate: key_fact_dropped_max stays in the lock key set and is not read',
  'gate: answer_rate_min comes from the lock; independently of it, at least 1 expect answer question must be answered with the frozen value',
  'gate: sample_size must equal the number of scored questions and be greater than 0',
  'comparison: char ratio and correct_rate delta against the control arm are reported only and never gate',
];
export const SCORING_SPEC_V2 = SCORING_SPEC_V2_LINES.join('\n');
