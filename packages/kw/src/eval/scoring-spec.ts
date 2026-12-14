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
