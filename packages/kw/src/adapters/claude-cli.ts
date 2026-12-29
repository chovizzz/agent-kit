/**
 * claude-cli 实验适配器(CONTRACT §16.8):经 `ProcessRunner` 端口启动本机 `claude`,**恒实验**。
 * 隔离:固定旗标(工具 / MCP / 斜杠命令 / 会话持久化全关)、空工作目录、空 HOME、环境白名单、`--version` 核验;
 * 块文本(user)只走 stdin,不进 argv。无状态、不按 call_id 去重、永不抛。
 * 旗标集合依据:随固定版本的 `claude --help`,**未经官方文档逐项核实**(KW5 前真机核对;见 CONTRACT §16.14)。
 */
import type {
  AuthVerifier,
  ModelAdapter,
  ModelPurpose,
  ModelRequest,
  ModelResult,
  VoucherClaimer,
} from '../ports/model.js';
import type { ProcessRunner } from '../ports/process.js';
import type { SecretSource as SecFn } from '../ports/wire.js';
import { CLI_ACCOUNT, CLI_ENDPOINT } from '../util/cli-dest.js';
import { checkDispatch } from './dispatch.js';
import type { BypassReport } from './dispatch.js';
import { WIRE_OVERHEAD_BYTES } from './http-adapter.js';
import { UNKNOWN, isRecord, parseJsonObject, protocolError, strictUsage } from './wire-common.js';

export const CLAUDE_CLI_EXPERIMENTAL = true as const;
export { CLI_ACCOUNT, CLI_ENDPOINT };
export const EXPERIMENTAL_NOTE = '实验,不得用于真语料验收';

/** 固定隔离旗标(任何一个丢失 = M-CLI-ISOLATION-ARGS 变红)。 */
export const CLI_ISOLATION_ARGS: readonly string[] = [
  '-p',
  '--output-format',
  'json',
  '--no-session-persistence',
  '--strict-mcp-config',
  '--mcp-config',
  '{"mcpServers":{}}',
  '--disable-slash-commands',
  '--tools',
  '',
];
const MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const utf8 = new TextEncoder();
const jsonBytes = (s: string): number => utf8.encode(JSON.stringify(s)).length;

export type ClaudeCliDeps = {
  models: Readonly<Record<ModelPurpose, string>>;
  verifier: AuthVerifier;
  vouchers: VoucherClaimer;
  onBypass?: BypassReport | undefined;
  runner: ProcessRunner;
  executable: string;
  /** 空工作目录 / 空 HOME:由组合根创建并注入(本文件不读进程环境、不碰文件系统)。 */
  workDir: string;
  homeDir: string;
  pathEnv: string;
  expectedVersion: string;
  /** 发送瞬间取;只进子进程环境,不进 argv / stdin / 结果。 */
  secret: SecFn;
};

export function createClaudeCliAdapter(d: ClaudeCliDeps): ModelAdapter {
  const maxModel = Math.max(...Object.values(d.models).map((m) => jsonBytes(m)));
  const inputUpperBound = (r: Pick<ModelRequest, 'system' | 'user'>): number =>
    jsonBytes(r.system) + jsonBytes(r.user) + maxModel + WIRE_OVERHEAD_BYTES;
  const timeout: ModelResult = { kind: 'retryable', cause: 'timeout', usage: UNKNOWN };
  let versionOk = false;

  const baseEnv = (): Record<string, string> => ({ PATH: d.pathEnv, HOME: d.homeDir });

  const checkVersion = async (signal: AbortSignal): Promise<ModelResult | null> => {
    if (versionOk) return null;
    const o = await d.runner.run(
      {
        file: d.executable,
        args: ['--version'],
        cwd: d.workDir,
        env: baseEnv(),
        stdin: '',
        maxStdoutBytes: 4096,
      },
      signal,
    );
    if (o.kind === 'aborted') return timeout;
    if (o.kind !== 'exited' || o.code !== 0) return protocolError('cli_version_mismatch');
    const first = new TextDecoder().decode(o.stdout).trim().split(/\s+/)[0];
    if (first !== d.expectedVersion) return protocolError('cli_version_mismatch');
    versionOk = true;
    return null;
  };

  const send = async (req: ModelRequest, signal: AbortSignal): Promise<ModelResult> => {
    // 本适配器对 `answer` 用途恒拒(在读密钥与起子进程之前);HTTP 适配器按是否配了答题模型决定(§19.26-c6),这里没有那个入口
    // MUTATION-ANCHOR: M-S53B3B-ADAPTER-NO-ANSWER-CLI(放行 answer -> claude-cli 可被评测答题请求驱动)
    if (req.purpose === 'answer') return protocolError('answer_not_supported');
    if (signal.aborted) return timeout;
    const key = d.secret();
    if (typeof key !== 'string' || key === '') return protocolError('no_credential');
    const bad = await checkVersion(signal);
    if (bad !== null) return bad;
    const o = await d.runner.run(
      {
        file: d.executable,
        args: [
          ...CLI_ISOLATION_ARGS,
          '--model',
          d.models[req.purpose],
          '--system-prompt',
          req.system,
        ],
        cwd: d.workDir,
        env: {
          ...baseEnv(),
          ANTHROPIC_API_KEY: key,
          CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(req.max_output_tokens),
        },
        stdin: req.user,
        maxStdoutBytes: MAX_STDOUT_BYTES,
      },
      signal,
    );
    switch (o.kind) {
      case 'aborted':
        return timeout;
      case 'output_too_large':
        return protocolError('body_too_large');
      case 'spawn_failed':
        return protocolError('cli_spawn');
      case 'exited':
        break;
    }
    if (o.code !== 0) return protocolError('cli_exit');
    const j = parseJsonObject(o.stdout);
    if (!j.ok) return j.err;
    const v = j.value;
    // 错误标记只认布尔:出现但类型不对 = 形状错误,不当作成功
    const isError = v['is_error'];
    if (isError !== undefined && typeof isError !== 'boolean') return protocolError('bad_response');
    if (isError === true) return protocolError('cli_error');
    if (typeof v['result'] !== 'string') return protocolError('bad_response');
    const usage = isRecord(v['usage'])
      ? strictUsage(v['usage'], 'input_tokens', 'output_tokens')
      : UNKNOWN;
    return { kind: 'ok', text: v['result'], usage };
  };

  return {
    id: 'claude-cli',
    bound: 'enforced',
    inputUpperBound,
    async call(req, signal): Promise<ModelResult> {
      try {
        const refused = checkDispatch(req, {
          adapterId: 'claude-cli',
          verifier: d.verifier,
          vouchers: d.vouchers,
          inputUpperBound,
          onBypass: d.onBypass,
        });
        if (refused) return refused;
        return await send(req, signal);
      } catch {
        return protocolError('adapter_internal');
      }
    },
  };
}
