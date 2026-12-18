import { KwError } from '../ports/errors.js';

/** 流式规则表版本(`rules.ts`);变更须同步契约 §19.17 与 `LEAK_RULE_IDS`。 */
export const LEAK_RULES_VERSION = 1;

export type RunLocation = 'local' | 'remote';

/** 失败原因的封闭枚举(CONTRACT §19.17):错误与结果只由它、整数与摘要构造,不接收底层异常。 */
const REASONS = [
  'words_missing',
  'words_unsafe',
  'rules_not_loaded',
  'surface_missing',
  'surface_overlap',
  'surface_unreadable',
  'surface_changed',
  'coverage_mismatch',
  'unsupported_kind',
  'limit',
  'receipt_missing',
  'container',
  'internal',
  // S5.5-b(CONTRACT §19.18)只增
  'attempt_not_ended',
  'control_unsafe',
  'seal_exists',
  'seal_io',
  'stale',
  'pass_missing',
  'pass_invalid',
  'not_sealed',
  'reference_void',
  // S5.5-c1(CONTRACT §19.19)只增
  'launch_refused',
  'capture_failed',
  'unsupported_location',
  // S5.5-c2(CONTRACT §19.20)只增
  'selftest_failed',
  'worktree_changed',
] as const;
export const LEAK_REASONS: typeof REASONS = Object.freeze(REASONS);
export type LeakReason = (typeof REASONS)[number];
/** 运行时白名单:从常量复制一份私有集合(外部改导出数组也不影响它)。 */
const REASON_SET: ReadonlySet<string> = new Set<string>(REASONS);

/**
 * 自测失败的子枚举(CONTRACT §19.20;只随 `selftest_failed` 出现):`crossed` = 串线(某频道检出别的频道的标记),
 * `missed` = 漏报,`residue` = 探针 / 夹具清除不净,`fixture` = 只读夹具未命中,`probe` = 探针子进程 / 采集自身异常。
 */
const DETAILS = ['crossed', 'missed', 'residue', 'fixture', 'probe'] as const;
export const SELFTEST_DETAILS: typeof DETAILS = Object.freeze(DETAILS);
export type SelftestDetail = (typeof DETAILS)[number];
const DETAIL_SET: ReadonlySet<string> = new Set<string>(DETAILS);

type Issued = { readonly reason: LeakReason; readonly detail?: SelftestDetail };
/** 本模块签发的失败 -> reason(模块私有;按对象身份查,不读取被捕获值的任何属性:`WeakMap` 查找不触发 Proxy 陷阱)。 */
const ISSUED = new WeakMap<object, Issued>();

export function leakFail(reason: LeakReason, detail?: SelftestDetail): KwError {
  // MUTATION-ANCHOR: M-LEAK-REASON-CLOSED(签发时按冻结白名单校验 reason;非法值只映射为 internal,不把输入原文带进输出)
  const r: LeakReason =
    typeof reason === 'string' && REASON_SET.has(reason) ? (reason as LeakReason) : 'internal';
  // detail 只许跟 selftest_failed 且必须在封闭子枚举内,其余一律丢弃
  const d: SelftestDetail | undefined =
    r === 'selftest_failed' && typeof detail === 'string' && DETAIL_SET.has(detail)
      ? detail
      : undefined;
  const e = new KwError(
    'E_LEAK_SCAN_FAILED',
    d === undefined ? { reason: r } : { reason: r, detail: d },
  );
  ISSUED.set(e, d === undefined ? { reason: r } : { reason: r, detail: d });
  return e;
}

function issuedOf(e: unknown): Issued | undefined {
  return typeof e === 'object' && e !== null ? ISSUED.get(e) : undefined;
}

/**
 * 任意被捕获的值 -> 封闭 `{reason, detail?}`(CLI / 编排器的统一脱敏映射):本模块签发的取其值,其余一律 `internal`。
 * 不读取被捕获值的任何属性(不 stack / message / cause)。
 */
export function closedFailureOf(e: unknown): {
  readonly reason: LeakReason;
  readonly detail?: SelftestDetail;
} {
  // MUTATION-ANCHOR: M-CLI-REDACT(非本模块签发的异常一律 internal;读 message / 原样转发即泄露底层文本)
  const i = issuedOf(e);
  return i === undefined ? { reason: 'internal' } : i;
}

// MUTATION-ANCHOR: M-LEAK-OUTPUT-CLOSED(未知异常一律 internal,不传播原值)
/** 任意被捕获的值 -> 封闭失败:本模块自己签发的重建(不带 cause),其余一律 `internal`;不读取被捕获值的属性。 */
export function toLeakFail(e: unknown): KwError {
  const i = issuedOf(e);
  return leakFail(i?.reason ?? 'internal', i?.detail);
}

/** 端口 / I/O 抛出的值 -> 封闭失败:本模块自己签发的原样重建,其余一律 `fallback`;不带 cause、不带消息。 */
export function mapIo(e: unknown, fallback: LeakReason): KwError {
  const i = issuedOf(e);
  return i === undefined ? leakFail(fallback) : leakFail(i.reason, i.detail);
}

export type ChannelId =
  | 'data_dir'
  | 'storage_root'
  | 'external_out'
  | 'proc_stdout'
  | 'proc_stderr'
  | 'logs'
  | 'error_output'
  | 'batch_artifacts'
  | 'pr_draft'
  | 'remote_steps'
  | 'remote_job_log'
  | 'tool_worktree';

export type ChannelSpec = {
  readonly id: ChannelId;
  readonly kind: 'writable' | 'readonly';
  readonly rules: 'words' | 'words+builtin';
  /** tree:根必须是目录;any:文件或目录。 */
  readonly shape: 'tree' | 'any';
  /** 需要采集凭据(c 块供;缺失即失败)。 */
  readonly receipt: boolean;
  readonly local: boolean;
  readonly remote: boolean;
};

const ch = (
  id: ChannelId,
  o: Partial<Omit<ChannelSpec, 'id'>> & Pick<ChannelSpec, 'shape' | 'receipt'>,
): ChannelSpec =>
  Object.freeze({
    id,
    kind: 'writable',
    rules: 'words+builtin',
    local: true,
    remote: true,
    ...o,
  });

/** 逐频道封闭表(CONTRACT §19.17):调用方不能增删;`applicable` 由 `run_location` 决定。 */
// MUTATION-ANCHOR: M-LEAK-CHANNEL-MATRIX(封闭表:删 / 改任一频道或其规则档 / 适用性即变)
export const CHANNELS: readonly ChannelSpec[] = Object.freeze([
  ch('data_dir', { shape: 'tree', receipt: false }),
  ch('storage_root', { shape: 'tree', receipt: false }),
  ch('external_out', { shape: 'tree', receipt: false }),
  ch('proc_stdout', { shape: 'any', receipt: true }),
  ch('proc_stderr', { shape: 'any', receipt: true }),
  ch('logs', { shape: 'any', receipt: true }),
  ch('error_output', { shape: 'any', receipt: true }),
  ch('batch_artifacts', { shape: 'any', receipt: true }),
  ch('pr_draft', { shape: 'any', receipt: true }),
  ch('remote_steps', { shape: 'any', receipt: true, local: false }),
  ch('remote_job_log', { shape: 'any', receipt: true, local: false }),
  ch('tool_worktree', { shape: 'tree', receipt: false, kind: 'readonly', rules: 'words' }),
]);
/**
 * 频道 id(按 `CHANNELS` 顺序):**从冻结的封闭表派生并冻结**,未知频道校验、凭据快照与命中排序都用它。
 * 不另立第二份名单:名单比表多一项,就会出现「给了根却没人扫、仍返回 clean」的面。
 */
// MUTATION-ANCHOR: M-LEAK-CHANNEL-IDS-DERIVED(由封闭表派生并冻结;可改写即能让一个未扫的面被静默接受)
export const CHANNEL_IDS: readonly ChannelId[] = Object.freeze(CHANNELS.map((c) => c.id));

/**
 * 采集凭据(端口类型;由 c 块的真实捕获产出,a 块只校验并在缺失 / 不符时失败):
 * 绑定频道、被采集根路径的摘要、关闭确认与一次捕获的身份(两个频道不得共用同一个)。
 */
export type CaptureReceipt = {
  readonly channel_id: ChannelId;
  /** sha256(根路径 UTF-8 字节) 的十六进制。 */
  readonly root_sha256: string;
  readonly closed: true;
  /** 64 个小写十六进制字符。 */
  readonly capture_id: string;
};

/** 命中身份 = 去重键(四元组);`offset` = 命中最后一个字节的位置(0 起),路径命中恒 0。 */
export type LeakHit = {
  readonly channel_id: ChannelId;
  readonly path_sha256_16: string;
  readonly offset: number;
  readonly rule_id: string;
};

export type SurfaceManifestEntry = {
  readonly channel_id: ChannelId;
  readonly kind: 'writable' | 'readonly';
  readonly rules: 'words' | 'words+builtin';
  readonly applicable: boolean;
  /** 不适用的频道为 null。 */
  readonly root_sha256: string | null;
  /** 文件 + 符号链接条目数(不含目录)。 */
  readonly files: number;
  readonly dirs: number;
  /** 文件内容字节 + 链接目标字节;不含路径名。 */
  readonly bytes: number;
  readonly tree_sha256: string | null;
  /**
   * 可移植内容摘要(`entries.ts` 的 `contentDigest`;S5.5-b):不含 dev / ino / mode / nlink / mtime,
   * 所以「活跃面」与「复制出的快照」可以互相比较。不适用的频道为 null。
   */
  readonly content_sha256: string | null;
};
export type SurfaceManifest = readonly SurfaceManifestEntry[];

export type LeakCounters = {
  files: number;
  dirs: number;
  bytes: number;
  hits: number;
  variants_skipped: number;
  uninspected_containers: number;
};

/**
 * 扫描结局。`clean` **不是 PASS**:a 块只给出「覆盖相等 + 读到的字节有摘要」的证据,
 * 不声称一致快照(停写证明归 b),不产生 PASS、不写盘。
 * `hits_truncated:true` 时命中数达到上限即停:仍是失败结局(verdict 'hit'),`manifest` 为 null(覆盖未建立)。
 */
export type ScanResult = {
  readonly verdict: 'clean' | 'hit';
  readonly manifest: SurfaceManifest | null;
  readonly hits: readonly LeakHit[];
  readonly hits_truncated: boolean;
  readonly counters: Readonly<LeakCounters>;
};

export type WordClass =
  'secret' | 'endpoint_host' | 'endpoint_origin' | 'sample' | 'synthetic_marker';
