/**
 * Worker 的请求日志(§20.10「缓存与日志」):每个请求恰一行,只含 `{ts, tool, status, token_id, release_id}`。
 * `tool` 是封闭枚举;`token_id` / `release_id` 只记**已验证**的值(鉴权通过的令牌记录、已按历史核对打开的版本),
 * 鉴权前一律 null。不含头、URL、请求体、引文、查询词;形状由 `logLine` 一处构造,调用方无法塞别的字段。
 */
import { TOOL_NAMES } from '../src/mcp/tools.js';

export type LogTool = 'kw_index' | 'kw_page' | 'kw_search' | 'kw_fact' | null;

export type WorkerLogLine = {
  readonly ts: string;
  readonly tool: LogTool;
  readonly status: number;
  readonly token_id: string | null;
  readonly release_id: string | null;
};

/** 日志出口(部署时是平台的标准输出)。同步、不抛;实现方自己吞掉写失败。 */
export type LogSink = (line: WorkerLogLine) => void;

/** 令牌记录 id 与版本 id 的文法:不符合的值不进日志(哪怕调用方传了)。 */
export const RECORD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const RELEASE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** 工具名 -> 封闭枚举;未知名、非字符串 -> null(不把调用方给的名字写进日志)。 */
export function toolOf(name: unknown): LogTool {
  return typeof name === 'string' && TOOL_NAMES.includes(name) ? (name as LogTool) : null;
}

/** 唯一的日志行构造:恰五个键,值按文法收窄。 */
export function logLine(o: {
  nowMs: number;
  tool: LogTool;
  status: number;
  recordId: string | null;
  releaseId: string | null;
}): WorkerLogLine {
  const recordId = o.recordId !== null && RECORD_ID_RE.test(o.recordId) ? o.recordId : null;
  const releaseId = o.releaseId !== null && RELEASE_ID_RE.test(o.releaseId) ? o.releaseId : null;
  // 键按契约逐个给出(条目表,不展开调用方对象)
  // MUTATION-ANCHOR: M-WK-LOG-FIELDS
  return Object.freeze(
    Object.fromEntries([
      ['ts', new Date(o.nowMs).toISOString()],
      ['tool', toolOf(o.tool)],
      ['status', o.status],
      ['token_id', recordId],
      ['release_id', releaseId],
    ]),
  ) as WorkerLogLine;
}

/** 部署用的出口:一行规范 JSON。 */
export function jsonLineSink(write: (s: string) => void): LogSink {
  return (line) => {
    try {
      write(JSON.stringify(line));
    } catch {
      /* 日志写失败不影响应答 */
    }
  };
}
