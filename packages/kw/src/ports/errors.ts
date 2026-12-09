/**
 * KwError 码表与退出码映射(CONTRACT §0 / §12)。1b 之后只能新增码,不改已有码的退出码。
 * 禁止用 message 做逻辑:调用方只看 `code`。
 */

export type ExitCode = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

/** code -> 退出码。键集合就是封闭码表(`KwErrorCode`)。 */
export const EXIT_CODE_OF = {
  // 2:配置无效
  E_CONFIG: 2,
  E_CONFIG_HALF: 2,
  E_CONFIG_SECRET_LITERAL: 2,
  E_CONFIG_YAML_FEATURE: 2,
  E_CONFIG_SYMLINK: 2,
  E_SOURCE_OVERLAP: 2,
  E_PATH_OVERLAP: 2,
  E_INIT_TARGET_EXISTS: 2,
  E_INIT_NAME: 2,
  // 3:策略拒绝
  E_CORPUS_REAL_UNAVAILABLE: 3,
  E_FIXTURE_CONDITION: 3,
  E_APPROVAL_MISSING: 3,
  E_APPROVAL_DESTINATION: 3,
  E_ADAPTER_UNAVAILABLE: 3,
  E_ADAPTER_EXPERIMENTAL: 3,
  E_ADAPTER_NO_BOUND: 3,
  E_BACKEND_UNAVAILABLE: 3,
  E_PATH_IN_TOOL_REPO: 3,
  E_PATH_IN_GIT_TREE: 3,
  E_PATH_PERMS: 3,
  E_PATH_LEAF: 3,
  E_PATH_SYMLINK: 3,
  E_REFUSED: 3,
  // 4:预算(1b 实现,码先冻结)
  E_LEDGER_CORRUPT: 4,
  E_LEDGER_CONFLICT: 4,
  E_LEDGER_BUSY: 4,
  // 5:构建不完整(1b)
  E_RENDER_DANGLING_LINK: 5,
  E_RENDER_OVERSIZE_UNIT: 5,
  E_RENDER_SLUG_COLLISION: 5,
  // 6:完整性
  E_SNAPSHOT_UNSEALED: 6,
  E_SNAPSHOT_MISMATCH: 6,
  E_SNAPSHOT_EXTRA_FILE: 6,
  E_SNAPSHOT_MISSING_FILE: 6,
  E_RACE: 6,
  E_SCAN_FAILED: 6,
  // 7:发布与锁
  E_COMMIT_UNKNOWN: 7,
  E_STORE_CORRUPT: 7,
  E_STORE_FS: 7,
  E_RELEASE_EXISTS: 7,
  E_CAS_EXHAUSTED: 7,
  E_STALE_REJECTED: 7,
  E_RELEASE_UNPUBLISHED: 7,
  E_RELEASE_TAMPERED: 7,
  E_RELEASE_GONE: 7,
  E_STATE_CORRUPT: 7,
  E_LOCK_FS: 7,
  E_LOCK_UNCLASSIFIED: 7,
  E_LOCK_LOST: 7,
  E_LOCK_TIMEOUT: 7,
  // 8:构建锁被占用
  E_BUILD_LOCKED: 8,
  // 1:内部错误(编程错误 / 契约违规)
  E_RECORD_UNSIGNED: 1,
  E_JUDGE_INCOMPLETE: 1,
  E_INTERNAL: 1,
} as const satisfies Record<string, ExitCode>;

export type KwErrorCode = keyof typeof EXIT_CODE_OF;

export type ErrorDetail = Record<string, string | number | boolean>;

export class KwError extends Error {
  readonly code: KwErrorCode;
  readonly detail: ErrorDetail;
  constructor(code: KwErrorCode, detail: ErrorDetail = {}) {
    // message 只带 code 与键路径等非敏感 detail,不带值。
    super(code);
    this.name = 'KwError';
    this.code = code;
    this.detail = detail;
  }
  get exitCode(): ExitCode {
    return EXIT_CODE_OF[this.code];
  }
}

export function exitCodeOf(code: KwErrorCode): ExitCode {
  return EXIT_CODE_OF[code];
}

export function isKwError(e: unknown, code?: KwErrorCode): e is KwError {
  return e instanceof KwError && (code === undefined || e.code === code);
}
