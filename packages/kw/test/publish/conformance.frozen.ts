/**
 * KW6 §20.2 冻结的用例表(与用例文件分开,**不从用例文件生成**):每个 ID 的适用策略、必须真正注入(故障或交错实际执行)的点、断言检查点。
 * 6a1 登记 `reread_retry`(local);6a2 登记 `base_bound`(远端公共编排)的专属项(CF05b、FM03–FM07、FM09、FM10、FM13、FM15–FM18)。
 *
 * local 没有独立请求 / 响应的提交,§20.7 的 commit_request_lost / commit_response_lost / commit_delayed /
 * during_pull / during_alloc / during_mirror_install 在 local 上没有对应步骤,只出现在 `base_bound` 的项里。
 * FM11 / FM19 只属于对象后端(`family: 'object'`,6b1 登记);FM12 只属于 ssh 后端(`family: 'ssh'`,6a3 登记)。
 */
export type Strategy = 'reread_retry' | 'base_bound';
/** 后端族:后端专属项只对声明了同一族的 harness 适用(`object` 6b1 登记;`ssh` 6a3 登记)。 */
export type Family = 'object' | 'ssh';

export type Point =
  | 'before_upload'
  | 'mid_upload'
  | 'after_upload'
  | 'before_verify'
  | 'before_commit'
  | 'after_commit'
  | 'commit_request_lost'
  | 'commit_response_lost'
  | 'commit_delayed'
  | 'during_pull'
  | 'during_alloc'
  | 'during_mirror_install'
  | 'before_marker';

export type FrozenCase = {
  applies: readonly Strategy[];
  /** 只适用于这一类后端的 harness;缺省 = 按策略适用。 */
  family?: Family;
  points: readonly Point[];
  checks: readonly string[];
};

const BOTH: readonly Strategy[] = ['reread_retry', 'base_bound'];
const REMOTE: readonly Strategy[] = ['base_bound'];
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
  CF02: { applies: BOTH, points: [], checks: ['old_readable_unchanged'] },
  CF03: { applies: BOTH, points: [], checks: ['stale_pointer_unchanged'] },
  CF04: {
    applies: BOTH,
    points: ['before_commit'],
    checks: ['one_success_per_expectation'],
  },
  CF05a: { applies: ['reread_retry'], points: ['before_commit'], checks: ['higher_commits'] },
  CF05b: { applies: REMOTE, points: ['before_commit'], checks: ['base_moved'] },
  CF06: { applies: BOTH, points: [], checks: ['exists_untouched'] },
  CF07: {
    applies: BOTH,
    points: ['before_verify'],
    checks: ['modified', 'missing', 'extra'],
  },
  CF08: {
    applies: BOTH,
    points: [],
    checks: ['page', 'manifest_vs_history', 'pointer_shape', 'history_shape'],
  },
  CF09: { applies: BOTH, points: [], checks: ['publish_refused', 'read_refused'] },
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
  FM03: {
    applies: REMOTE,
    points: ['commit_request_lost'],
    checks: ['resent_committed', 'next_ok'],
  },
  FM04: { applies: REMOTE, points: ['commit_response_lost'], checks: ['applied_no_resend'] },
  FM05: { applies: REMOTE, points: ['commit_delayed'], checks: ['sticky_applied'] },
  FM06: { applies: REMOTE, points: ['commit_response_lost'], checks: ['applied_after_other'] },
  FM07: { applies: REMOTE, points: ['during_pull'], checks: ['pinned_consistent', 'next_pull'] },
  FM08: { applies: BOTH, points: ALL_POINTS, checks: ['runs', 'invariants'] },
  FM09: { applies: REMOTE, points: ['during_alloc'], checks: ['generation', 'revision'] },
  FM10: { applies: REMOTE, points: [], checks: ['generation', 'revision'] },
  FM11: {
    applies: REMOTE,
    family: 'object',
    points: ['before_marker'],
    checks: ['unconfirmed_no_marker', 'repaired', 'marker_effective'],
  },
  // 6a3(ssh):响应丢失且远端助手进程退出;新会话重读仲裁,旧证明不可复用
  FM12: {
    applies: REMOTE,
    family: 'ssh',
    points: ['commit_response_lost', 'commit_request_lost'],
    checks: ['reread_applied', 'old_proof_refused'],
  },
  FM13: { applies: REMOTE, points: ['commit_delayed'], checks: ['unknown_no_resend'] },
  FM14: { applies: BOTH, points: [], checks: ['unconfirmed', 'next_ok'] },
  FM15: {
    applies: REMOTE,
    points: ['during_mirror_install'],
    checks: ['old_readable', 'converges', 'twice_advanced'],
  },
  FM16: { applies: REMOTE, points: ['during_pull'], checks: ['pull_pull', 'pull_build'] },
  FM17: { applies: REMOTE, points: [], checks: ['same_seq_other_digest', 'target_changed'] },
  FM18: { applies: REMOTE, points: ['mid_upload'], checks: ['refused_before_commit'] },
  FM19: {
    applies: REMOTE,
    family: 'object',
    points: ['before_commit'],
    checks: ['no_overflow', 'nothing_lost'],
  },
};
