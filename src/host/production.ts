/**
 * JV-1(W0-37):生产装配——把「环境里的宿主会话 id」与「读 Claude Code 会话文件」接成 ingest 的宿主端口。
 * 只在命令的生产出口(`commands/reflect.ts` 的 `command`)调用;库与测试一律显式注入,不读真实环境。
 * 环境变量只取 `CLAUDE_CODE_SESSION_ID` 一个名字(经 `pickProcessEnv` 窄正则);值先过严格 UUID 校验再成为指针。
 * 注意:环境变量由调用方(提案人)控制,它只是查找线索;被读会话还必须在窗口内有宿主写的工具结果行含该提案的 digest id / run id(`HostAnchor`),厂商证据来自被读文件里宿主写的模型字段;见 contracts W0-37 第 3 条与残余说明。
 */
import { getAccountHome, pickProcessEnv } from '../io/paths.js';
import { discoverClaudeSessionByRun, readClaudeSessionModels } from './claude-session.js';
import {
  normalizeHostSessionId,
  type HostIngestPort,
  type HostModelReader,
  type HostSessionDiscoverer,
} from './types.js';

const SESSION_ENV_RE = /^CLAUDE_CODE_SESSION_ID$/;

export function productionHostIngestPort(): HostIngestPort {
  return {
    sessionId: () =>
      normalizeHostSessionId(pickProcessEnv(SESSION_ENV_RE)['CLAUDE_CODE_SESSION_ID']),
    read: (sessionId, window, anchor) =>
      readClaudeSessionModels({ home: getAccountHome(), sessionId, window, anchor }),
  };
}

/**
 * `judge --record-host` 的生产端口(读会话文件 + 按 run_id 定位)。只在导出的 `command` 处装配;
 * `createJudgeIngestCommand()` 不注入时读 / 定位一律失败(不碰真实会话),测试因此不会无意依赖开发机数据。
 */
export function productionHostRecordPorts(): {
  hostRead: HostModelReader;
  hostDiscover: HostSessionDiscoverer;
} {
  return {
    hostRead: (sessionId, window, anchor) =>
      readClaudeSessionModels({ home: getAccountHome(), sessionId, window, anchor }),
    hostDiscover: (runId, window) =>
      discoverClaudeSessionByRun({ home: getAccountHome(), runId, window }),
  };
}
