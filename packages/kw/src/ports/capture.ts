/**
 * 采集与停写的端口(CONTRACT §19.19;S5.5-c1)。真实实现在 `adapters/`(启动助手、`fs.watch`),编排与停写证明在 `leakscan/`。
 *
 * 端口层不依赖 `leakscan/`:频道 id 是普通字符串联合,由消费方按封闭表校验;失败是**判别联合**或固定类的无消息异常,
 * 不带任何路径、环境、子进程输出。
 */

/** 采集器负责的 6 个可写采集频道(`leakscan/types.ts` 封闭表的子集)。 */
export const CAPTURE_CHANNELS = [
  'proc_stdout',
  'proc_stderr',
  'logs',
  'error_output',
  'batch_artifacts',
  'pr_draft',
] as const;
export type CaptureChannelId = (typeof CAPTURE_CHANNELS)[number];

/**
 * 植入自测的探针协议(CONTRACT §19.20):探针子进程从这些环境变量取各频道的标记,并把标记写进 stdout / stderr 与 4 个 `KW_CAPTURE_*` 目录
 * (目录里的文件名固定 `probe.txt`)。名字由自测(`leakscan/`)与探针入口(`adapters/capture-probe.ts`)共用,所以放在端口层。
 */
export const PROBE_ENV_OF: Readonly<Record<CaptureChannelId, string>> = Object.freeze({
  proc_stdout: 'KW_PROBE_PROC_STDOUT',
  proc_stderr: 'KW_PROBE_PROC_STDERR',
  logs: 'KW_PROBE_LOGS',
  error_output: 'KW_PROBE_ERROR_OUTPUT',
  batch_artifacts: 'KW_PROBE_BATCH_ARTIFACTS',
  pr_draft: 'KW_PROBE_PR_DRAFT',
});
export const PROBE_FILE = 'probe.txt';

/** 采集凭据(与 `leakscan/types.ts` 的 `CaptureReceipt` 结构相同,频道限定为 6 个采集频道)。 */
export type CaptureReceiptData = {
  readonly channel_id: CaptureChannelId;
  /** sha256(根路径 UTF-8 字节) 的十六进制。 */
  readonly root_sha256: string;
  readonly closed: true;
  /** 64 个小写十六进制字符;6 个互不相同。 */
  readonly capture_id: string;
};

export type LaunchRequest = {
  /** `^[a-z0-9][a-z0-9-]{0,63}$`。 */
  readonly run_id: string;
  /** 已存在的捕获根(由消费方的核验器验过)。 */
  readonly capture_root: string;
  readonly tool_repo_root: string;
  readonly child: {
    readonly file: string;
    readonly args: readonly string[];
    readonly cwd: string;
    /** 完整环境(不继承宿主);不得含 `KW_CAPTURE_*` 四个名字。 */
    readonly env: Readonly<Record<string, string>>;
  };
  readonly signal: AbortSignal;
};

export type CaptureOutcome = {
  /** 非零退出不是采集失败:原样交给编排器登记。 */
  readonly exit_code: number | null;
  readonly signal: string | null;
};

/** 采集会话:子进程及其整个进程组已退出,6 个根已创建并同步。 */
export interface CaptureSession {
  readonly roots: Readonly<Record<CaptureChannelId, string>>;
  readonly outcome: CaptureOutcome;
  /** 主进程复核 6 个根(lstat 类型 / 身份 / 0600 或 0700 / uid)后签发;任一不符抛 `CaptureFailedError`。 */
  receipts(): Promise<Readonly<Record<CaptureChannelId, CaptureReceiptData>>>;
  /** 子进程所在进程组是否仍有成员(停写租约用;探测失败按「仍存在」)。 */
  groupAlive(): Promise<boolean>;
}

/** 不抛 `leakFail`:`refused` = 启动前拒绝(子进程未启动),`failed` = 不能证明已停写,`aborted` = 已按调用方信号中止并确认进程组消失。 */
export type LaunchResult =
  | { readonly kind: 'ok'; readonly session: CaptureSession }
  | { readonly kind: 'refused' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'aborted' };

export interface CapturePort {
  launch(req: LaunchRequest): Promise<LaunchResult>;
}

/** `receipts()` 的唯一失败形态:无消息、无 cause。 */
export class CaptureFailedError extends Error {
  constructor() {
    super('capture_failed');
    this.name = 'CaptureFailedError';
  }
}

/**
 * 捕获根核验器(依赖倒置:核验规则在 `leakscan/`,适配器只调用它):通过 = 正常返回,任何抛出都当作拒绝。
 * 适配器在**任何写入之前**调用它。
 */
export type CaptureRootVerifier = (capture_root: string, tool_repo_root: string) => Promise<void>;

/** 递归文件监视的句柄。 */
export interface FsWatchHandle {
  close(): void;
}

/**
 * 递归监视工厂:平台不支持 recursive、或创建时就出错 → 同步抛(消费方映射为 `launch_refused`);
 * 创建之后的错误经 `onError` 回调。事件是尽力见证(可能合并 / 延迟),不声称原子。
 */
export interface FsWatchFactory {
  open(root: string, onEvent: () => void, onError: () => void): FsWatchHandle;
}

/** 工作树启动前的基准(独立枚举;仅元数据摘要,不读文件内容)。 */
export type WorktreeBaseline = {
  readonly root_sha256: string;
  readonly files: number;
  readonly dirs: number;
  readonly bytes: number;
  /** `entries.ts` 的 `treeDigest` 对「不带内容摘要」的条目:覆盖路径、类型、dev / ino / mode / nlink / size / mtime / 链接目标。 */
  readonly meta_sha256: string;
};

export interface WorktreeWatchHandle {
  readonly root: string;
  readonly baseline: WorktreeBaseline;
  /** 自 `start` 起是否出现过任何事件或监视错误(一旦触发不再复位)。 */
  triggered(): boolean;
  /** 重新独立枚举并与基准比较;枚举失败视为「已变」。 */
  unchanged(): Promise<boolean>;
  close(): void;
}

/** 工作树写操作见证:编排器在 `CapturePort.launch` **之前**调用 `start`。 */
export interface WorktreeWatch {
  start(root: string): Promise<WorktreeWatchHandle>;
}
