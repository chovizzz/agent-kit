/**
 * JV-1(docs/contracts.md W0-37):宿主会话记录的读取端口。业务(ingest / 回填服务)只依赖这里的类型,具体的宿主实现(Claude Code 会话文件)在装配处注入。
 * 本目录只读;读到的只有 assistant 消息里**宿主写的**模型字段,不返回、不保存任何会话内容。
 */

/** 取样窗口(闭区间,毫秒时间戳) */
export interface HostWindow {
  readonly fromMs: number;
  readonly toMs: number;
}

/** 推不出就不放行:每个原因都是 fail-closed(不写 `host_recorded`) */
export const HOST_READ_FAILURES = [
  'session_id_invalid',
  'root_unsafe',
  'not_found',
  'ambiguous_session',
  'file_unsafe',
  'too_large',
  'too_many_files',
  'bad_line',
  'session_mismatch',
  'no_assistant_in_window',
  'too_many_models',
  'io_error',
] as const;
export type HostReadFailure = (typeof HOST_READ_FAILURES)[number];

export type HostModelsResult =
  | {
      readonly ok: true;
      /** 窗口内出现过的全部不同模型(升序去重;不含宿主的 `<synthetic>` 占位) */
      readonly models: readonly string[];
      /** 参与取样的 assistant 行数(≥ 1) */
      readonly assistantLines: number;
    }
  | { readonly ok: false; readonly why: HostReadFailure };

/** 读一个宿主会话在窗口内的模型集合。`sessionId` 是 32 位小写十六进制(宿主 UUID 去连字符) */
export type HostModelReader = (sessionId: string, window: HostWindow) => Promise<HostModelsResult>;

export type HostDiscoverResult =
  | { readonly ok: true; readonly sessionId: string }
  | { readonly ok: false; readonly why: HostReadFailure };

/** 旧提案没有会话指针:按 run_id 在宿主会话目录里找「kit 当时输出了 `run=<run_id>`」的唯一会话(只用来定位会话,**不是**厂商证据) */
export type HostSessionDiscoverer = (
  runId: string,
  window: HostWindow,
) => Promise<HostDiscoverResult>;

/**
 * ingest 注入的宿主端口:`sessionId()` 返回 undefined = 不在受支持的宿主里(或环境里没有 / 形状不对)→ 不记录。
 * 会话 id 来自**调用方的环境变量**(调用方就是提案人),所以它只是指针;厂商证据来自 `read` 读到的宿主文件内容。
 */
export interface HostIngestPort {
  sessionId(): string | undefined;
  readonly read: HostModelReader;
}

/** 宿主会话 id 的规范形 = 32 位小写十六进制(`HOST_SESSION_ID_RE`,contracts/vendor.ts);宿主给的是带连字符的 UUID */
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** 严格解析宿主会话 id(只接受标准 UUID 形;进入任何路径之前先过这里) */
export function normalizeHostSessionId(raw: string | undefined): string | undefined {
  if (raw === undefined || !UUID_RE.test(raw)) return undefined;
  return raw.replaceAll('-', '').toLowerCase();
}

export function dashedSessionId(id32: string): string {
  return `${id32.slice(0, 8)}-${id32.slice(8, 12)}-${id32.slice(12, 16)}-${id32.slice(16, 20)}-${id32.slice(20)}`;
}
