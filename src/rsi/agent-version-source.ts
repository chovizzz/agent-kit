/**
 * agent 版本的**唯一来源**(docs/contracts.md §21.24 W0-53 第 2 条):hint 与 worker 只经 {@link makeAgentVersionSource} 取版本。
 * `null` 的含义固定为「不符」:hint 不消费票、不注入,worker 不 arm。取不到 = `null`,从不抛错。
 *
 * - 放在 `src/rsi/hooks/**` 之外:hint / worker / poke 的导入闭包不得含该目录。写闸(`hooks/agent-version.ts`)反过来从这里引入解析与失败判定。
 * - `src/io/agent-probe.ts` 的授权使用方(eslint `allowAgentProbe`)之一,在 `src/rsi/hooks/**` 之外恰此一个文件;本文件不再导出该出口。
 * - 两种形态由 `RSI_AGENT_VERSION_MODE` 选择:`spawn` = 每次起受限子进程;`cache` = worker 采样写缓存、hint 只读核对(`agent-version-cache.ts`)。
 *   切换只改那个常量,端口、`null` 语义与调用方都不动。
 */
import {
  RSI_AGENT_VERSION_MODE,
  RSI_AGENT_VERSION_SAMPLE_TIMEOUT_MS,
  RSI_AGENT_VERSION_TIMEOUT_MS,
} from '../contracts/rsi-agent-version.js';
import type { RsiAgentId } from '../contracts/rsi.js';
import {
  AGENT_VERSION_BINARIES,
  runAgentVersionCommand,
  type AgentVersionResult,
} from '../io/agent-probe.js';
import type { IoContext } from '../io/paths.js';
import { readCachedAgentVersion, sampleAgentVersion } from './agent-version-cache.js';
import type { HeldLock } from './canary/atomic-write.js';

export type AgentVersionRunner = (
  agent: string,
  opts: { pathEnv: string; timeoutMs: number },
) => AgentVersionResult;

/** 恰好 `X.Y.Z`(每段 1–6 位十进制),允许一个前导 `v`;其余一律解析不了 */
const VERSION_ONLY_RE = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/;

/** 纯函数:输出整体(去首尾空白)必须恰好是一个版本号,返回规范的 `X.Y.Z`;否则 `undefined` */
export function parseAgentVersionOutput(text: string): string | undefined {
  const m = VERSION_ONLY_RE.exec(text.trim());
  return m === null ? undefined : `${m[1]}.${m[2]}.${m[3]}`;
}

/**
 * 起一次版本命令并判定(写闸与来源共用的唯一一份失败判定;只许本文件与 `hooks/agent-version.ts` 引用,架构测试钉住)。
 * 先看 stdout,stdout 去空白后为空才看 stderr(版本命令把版本打到哪条流未核实,两条都收,但**各自**必须整体是版本号)。从不抛错。
 */
export function probeAgentVersion(
  agent: RsiAgentId,
  opts: { pathEnv: string; timeoutMs: number },
  run: AgentVersionRunner = runAgentVersionCommand,
): string | undefined {
  // 具名表(agent-probe.ts)是唯一来源:表外的 agent(claude / codex:版本命令未核实)不 spawn、直接未知
  if (!Object.hasOwn(AGENT_VERSION_BINARIES, agent)) return undefined;
  try {
    const r = run(agent, opts);
    if (r.timedOut || r.spawnError !== undefined || r.signal !== null || r.status !== 0) {
      return undefined;
    }
    const out = r.stdout.trim() !== '' ? r.stdout : r.stderr;
    return parseAgentVersionOutput(out);
  } catch {
    return undefined;
  }
}

export interface AgentVersionSource {
  /** 规范的 `X.Y.Z`;取不到 = null。从不抛错 */
  current(agent: RsiAgentId): Promise<string | null>;
}

/** 形态 B 的缓存入口;形态 A 不使用它。调用方总是给出(切换形态时不用再改调用方) */
export type AgentVersionCacheAccess =
  | { readonly role: 'hint'; readonly rsiDir: string; readonly now: () => Date }
  | {
      readonly role: 'worker';
      readonly io: IoContext;
      readonly rsiDir: string;
      readonly locks: { readonly rsi: HeldLock; readonly personal: HeldLock };
      readonly now: () => Date;
    };

/** 生产组装。构造零 I/O */
export function makeAgentVersionSource(d: {
  readonly pathEnv: string;
  /** 测试缝;缺省 `runAgentVersionCommand` */
  readonly run?: AgentVersionRunner;
  /** 形态 B 必需;缺 = 该形态下恒 `null`(不退回子进程) */
  readonly cache?: AgentVersionCacheAccess;
}): AgentVersionSource {
  const probe = (agent: RsiAgentId, timeoutMs: number): string | undefined =>
    probeAgentVersion(agent, { pathEnv: d.pathEnv, timeoutMs }, d.run);
  const cached = async (agent: RsiAgentId): Promise<string | null> => {
    const c = d.cache;
    const binary = Object.hasOwn(AGENT_VERSION_BINARIES, agent)
      ? AGENT_VERSION_BINARIES[agent]
      : undefined;
    if (c === undefined || binary === undefined) return null;
    const q = { rsiDir: c.rsiDir, now: c.now, agent, binary, pathEnv: d.pathEnv };
    if (c.role === 'hint') return readCachedAgentVersion(q);
    return sampleAgentVersion({
      ...q,
      io: c.io,
      locks: c.locks,
      probe: () => probe(agent, RSI_AGENT_VERSION_SAMPLE_TIMEOUT_MS),
    });
  };
  return {
    async current(agent) {
      try {
        if (RSI_AGENT_VERSION_MODE === 'cache') return await cached(agent);
        return probe(agent, RSI_AGENT_VERSION_TIMEOUT_MS) ?? null;
      } catch {
        return null;
      }
    },
  };
}

/** 惰性 + 至多取一次(含并发与 `null`):hint 一次调用内的取值函数 */
export function memoizeAgentVersion(
  get: () => Promise<string | null>,
): () => Promise<string | null> {
  let taken: Promise<string | null> | undefined;
  return () => (taken ??= get());
}

/**
 * worker 一轮的取值口(每轮现建一个;W10b M3 在收集准入输入时调用):每个 agent 至多取一次,
 * 且只在 `active`(相位 ≥ V1b 且自动循环有效,由调用方用与 `eligible()` 同一份相位算出)并且该 agent 装了 canary 变体时取;否则 `null`。
 */
export function makeRoundAgentVersions(d: {
  readonly source: AgentVersionSource;
  readonly active: boolean;
  readonly canaryInstalled: (agent: RsiAgentId) => Promise<boolean> | boolean;
}): AgentVersionSource {
  const take = async (agent: RsiAgentId): Promise<string | null> => {
    try {
      if (!d.active || !(await d.canaryInstalled(agent))) return null;
      return await d.source.current(agent);
    } catch {
      return null;
    }
  };
  const byAgent = new Map<RsiAgentId, () => Promise<string | null>>();
  return {
    current(agent) {
      const get = byAgent.get(agent) ?? memoizeAgentVersion(() => take(agent));
      byAgent.set(agent, get);
      return get();
    },
  };
}
