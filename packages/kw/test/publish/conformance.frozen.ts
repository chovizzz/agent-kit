/**
 * KW6 §20.2 冻结的用例表(与用例文件分开,**不从用例文件生成**):每个 ID 的适用策略、必达注入点、断言检查点。
 * 本块只有 `reread_retry`(local);`base_bound` 的专属项(CF05b、FM03 等)随远端编排一起登记。
 *
 * local 没有独立请求 / 响应的提交,§20.7 的 commit_request_lost / commit_response_lost / commit_delayed /
 * during_pull / during_alloc / during_mirror_install 在 local 上没有对应步骤(随远端后端登记)。
 */
export type Strategy = 'reread_retry' | 'base_bound';

export type Point =
  | 'before_upload'
  | 'mid_upload'
  | 'after_upload'
  | 'before_verify'
  | 'before_commit'
  | 'after_commit';

export type FrozenCase = {
  applies: readonly Strategy[];
  points: readonly Point[];
  checks: readonly string[];
};

const BOTH: readonly Strategy[] = ['reread_retry', 'base_bound'];
const ALL_POINTS: readonly Point[] = [
  'before_upload',
  'mid_upload',
  'after_upload',
  'before_verify',
  'before_commit',
  'after_commit',
];

export const FM08_RUNS = 1000;

export const FROZEN: Readonly<Record<string, FrozenCase>> = {
  CF01: {
    applies: BOTH,
    points: ['before_commit'],
    checks: ['loser_newer_retries', 'loser_older_rejected'],
  },
  CF02: { applies: BOTH, points: ['after_commit'], checks: ['old_readable_unchanged'] },
  CF03: { applies: BOTH, points: ['before_upload'], checks: ['stale_pointer_unchanged'] },
  CF04: {
    applies: BOTH,
    points: ['before_commit'],
    checks: ['one_success_per_expectation'],
  },
  CF05a: { applies: ['reread_retry'], points: ['before_commit'], checks: ['higher_commits'] },
  CF06: { applies: BOTH, points: ['before_upload'], checks: ['exists_untouched'] },
  CF07: {
    applies: BOTH,
    points: ['before_verify'],
    checks: ['modified', 'missing', 'extra'],
  },
  CF08: {
    applies: BOTH,
    points: ['after_commit'],
    checks: ['page', 'manifest_vs_history', 'pointer_shape', 'history_shape'],
  },
  CF09: { applies: BOTH, points: ['after_commit'], checks: ['publish_refused', 'read_refused'] },
  CF10: {
    applies: BOTH,
    points: ['before_commit'],
    checks: ['killed_uncommitted', 'stale_orphan'],
  },
  FM01: { applies: BOTH, points: ALL_POINTS, checks: ['other_newer', 'other_older'] },
  FM02: {
    applies: BOTH,
    points: ['mid_upload', 'after_upload', 'before_verify', 'before_commit'],
    checks: ['unreadable', 'recovered'],
  },
  FM08: { applies: BOTH, points: ALL_POINTS, checks: ['runs', 'invariants'] },
  FM14: { applies: BOTH, points: ['after_commit'], checks: ['unconfirmed', 'next_ok'] },
};
