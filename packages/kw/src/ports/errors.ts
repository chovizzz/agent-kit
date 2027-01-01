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
  E_REAL_BUDGET_UNCONFIRMED: 3, // KW5 S5.2 新增:真语料预算确认缺失 / 摘要不符 / 绑定不符(§19.2 G9;detail 只带 part 枚举)
  E_REAL_CORPUS_GATE: 3, // KW5 S5.1 新增:真语料导出 / 锁(§19.2 G2–G5、§19.13):reason 见契约,detail 只带键名与枚举
  E_FIXTURE_CONDITION: 3,
  E_APPROVAL_MISSING: 3,
  E_APPROVAL_DESTINATION: 3,
  E_ADAPTER_UNAVAILABLE: 3,
  E_ADAPTER_EXPERIMENTAL: 3,
  E_ADAPTER_NO_BOUND: 3,
  E_ADAPTER_CREDENTIAL: 3, // KW2 新增:api_key_env 变量未设或值为空(构建前拒绝,适配器 / 传输未构造)
  E_BACKEND_UNAVAILABLE: 3,
  E_SETUP_STEP: 3, // KW6 6c 新增:setup 某步失败或资源冲突(§20.8;detail 只带步骤号与 reason 枚举)
  E_BACKEND_CREDENTIAL: 3, // KW6 6a2 新增(§20.8):后端凭证环境变量未设或为空;零连接
  E_BACKEND_CAPABILITY: 3, // KW6 6a2 新增(§20.1 I8):远端版本或历史超出上限;detail 只带 reason / limit 枚举
  E_BACKEND_PROTO: 3, // KW6 6a3 新增(§20.8):远端无 `kw`、协议版本不符或对端违反帧协议;detail 只带 reason 枚举
  E_REMOTE_REAL_GATE: 3, // KW6 6r1 新增(§20.13 第 5 条):真语料远端发布前置不成立;detail 只带 reason 封闭枚举
  E_REMOTE_REVOKED: 3, // KW6 6r2 新增(§20.13 第 8 条):远端命名空间已有撤销记录;发布、pull、镜像读者、setup 一律拒
  E_PATH_IN_TOOL_REPO: 3,
  E_PATH_IN_GIT_TREE: 3,
  E_PATH_PERMS: 3,
  E_PATH_LEAF: 3,
  E_PATH_SYMLINK: 3,
  E_REFUSED: 3,
  E_LEAK_SCAN_HIT: 3, // KW5 S5.5 新增:泄露扫描命中(§19.6;detail 只带固定枚举 / 摘要,不带命中内容)
  E_LEAK_SCAN_FAILED: 3, // KW5 S5.5 新增:泄露扫描失败(§19.6 / §19.17;detail 只带 reason 封闭枚举,绝不是通过)
  E_EVAL_QUESTIONS_DIGEST: 3, // 1b 新增:冻结题集摘要不符 / 形状非法(eval 拒绝运行)
  E_EVAL_JUDGE_PAIRS: 3, // KW2 S2.5 新增:判定质量对集 / FREEZE 摘要不符 / 形状非法(拒绝运行)
  E_EVAL_FREEZE: 3, // KW4 新增:评测冻结锁 / 题集 / 标准答案 / 语料 / 脚本 / 口径 / 门槛 / 预算任一不符或形状非法(拒绝运行)
  E_EVAL_ARMS: 3, // KW4 新增:对照臂不公平(模型或预算与锁不符)/ 脚本缺题 / 越界读取(拒绝运行)
  // 4:预算(1b 实现,码先冻结)
  E_EVAL_BUDGET: 4, // KW4 新增:评测读入预算耗尽(该次读取不交付;harness 内部捕获,记 over_budget)
  E_LEDGER_CORRUPT: 4,
  E_LEDGER_CONFLICT: 4,
  E_LEDGER_BUSY: 4,
  E_BUDGET_VETO: 4, // 1b 新增:Publisher PRECHECK ② verdict 否决
  // 5:构建不完整(1b)
  E_EVAL_JUDGE_FAIL: 5, // KW2 S2.5c 新增:eval-judge 的报告未通过 verifyQualityReport(阈值 / 来源 / 一致性)
  E_RENDER_DANGLING_LINK: 5,
  E_RENDER_OVERSIZE_UNIT: 5,
  E_RENDER_SLUG_COLLISION: 5,
  E_RENDER_INCONSISTENT: 5, // 1b 新增:渲染产物自检不符(PRECHECK ④)
  E_BUILD_INCOMPLETE: 5, // 1b 新增:构建报告带「不完整」标记(PRECHECK ③)
  // 6:完整性
  E_SNAPSHOT_UNSEALED: 6,
  E_SNAPSHOT_MISMATCH: 6,
  E_SNAPSHOT_EXTRA_FILE: 6,
  E_SNAPSHOT_MISSING_FILE: 6,
  E_RACE: 6,
  E_REGISTRY: 6, // KW5 S5.2b-3 新增:attempt 登记(§19.23;detail 只带 reason 封闭枚举,不带路径 / 记录内容)
  E_SCAN_FAILED: 6,
  E_REAL_CORPUS_SCAN_HIT: 6, // KW5 S5.2 新增:真语料全量扫描命中(§19.2 G7;detail 不带命中内容)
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
  E_BACKEND_IO: 7, // KW6 6a2 新增(§20.8):远端传输失败且本次远端写确定未生效 / 分配响应丢失(号码作废);detail 只带 reason 枚举
  E_PAGE_UNKNOWN: 7, // 1b 新增:readPage 逻辑 id 不在 RELEASE.json.files
  E_FACT_UNKNOWN: 7, // 1b 新增:readFact 事实 id 不存在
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

/** `E_BACKEND_IO` 的 `reason` 封闭枚举:各传输实现实际抛出的那些词。发布中止结局只透传表内值。 */
export const BACKEND_IO_REASONS = [
  'alloc_unconfirmed',
  'api_shape',
  'auth',
  'closed',
  'head_unstable',
  'http',
  'killed',
  'list_shape',
  'marker_unconfirmed',
  'network',
  'no_bucket',
  'no_etag',
  'probe_unconfirmed',
  'session_lost',
  'ssh',
  'throttled',
  'timeout',
  'verify_shape',
  'write_unconfirmed',
] as const;
export type BackendIoReason = (typeof BACKEND_IO_REASONS)[number] | 'unclassified';

/** 表外(含缺失、非字符串;远端帧送来的词也走这里)一律归到固定值,不回显原值。 */
export function backendIoReason(r: unknown): BackendIoReason {
  // MUTATION-ANCHOR: M-PUB-IO-REASON
  return BACKEND_IO_REASONS.find((x) => x === r) ?? 'unclassified';
}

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
