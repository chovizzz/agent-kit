/**
 * `rsi hooks` 的 agent 版本探测(contracts §20.15 N1 订正 #3)。形状表 `agent_versions` 非 null 时,写闸({@link isShapeWritable})要本机 agent 版本。
 *
 * - 目前**只有 pi** 被核实过:`pi --version` 输出 `X.Y.Z`(2026-11-04,pi 1.5.0)。claude / codex 的版本命令与输出形状**未核实**:直接返回 `undefined`、不 spawn
 *   (它们的形状表 `agent_versions` 本来就是 null,不需要版本;等它们的形状被核实、表里写上范围时,再核实命令并加进 `AGENT_VERSION_BINARIES`)。
 * - fail-closed:找不到命令、超时、退出非 0、被信号杀死、输出不是**恰好**一个 `X.Y.Z`(带前缀 / 后缀 / 多行 / 预发布标记都算解析不了)→ `undefined`(写闸照旧拒)。
 * - 依赖倒置:子进程出口(`runAgentVersionCommand`,`src/io/agent-probe.ts`)作为端口注入;测试注入假实现。探测函数从不抛错。
 * - 解析、失败判定与具名表检查只有一份,在 `src/rsi/agent-version-source.ts`(W0-53 第 2 条:hint / worker 也用它,而它们的闭包不得含本目录);本文件只定写闸的 3 秒超时。
 */
import { AGENT_VERSION_TIMEOUT_MS } from '../../io/agent-probe.js';
import type { RsiAgentId } from '../../contracts/rsi.js';
import { probeAgentVersion, type AgentVersionRunner } from '../agent-version-source.js';

export { parseAgentVersionOutput, type AgentVersionRunner } from '../agent-version-source.js';

/**
 * 生产接线:`HooksDeps.agentVersion`。
 * @param pathEnv 子进程的 PATH(调用方经 `io/paths.ts` 取)
 */
export function makeAgentVersionProbe(
  pathEnv: string,
  run?: AgentVersionRunner,
): (agent: RsiAgentId) => string | undefined {
  return (agent) => probeAgentVersion(agent, { pathEnv, timeoutMs: AGENT_VERSION_TIMEOUT_MS }, run);
}
