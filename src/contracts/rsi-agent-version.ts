/**
 * agent 版本来源的常量与缓存 schema(docs/contracts.md §21.24 W0-53 第 2 条)。纯契约:无 I/O,hint 的闭包会 import 它,保持轻量。
 */
import { z } from 'zod';
import { IsoTimestampSchema, Sha256Schema } from './common.js';

/** `spawn` = 形态 A(受限子进程);`cache` = 形态 B(worker 采样写缓存,hint 只读核对) */
export type RsiAgentVersionMode = 'spawn' | 'cache';
/** 组装处的唯一选择常量:真机实测任一次 `--version` 耗时 > 200 ms 即改为 `cache`(只改这里);实测没有做之前保持 `spawn` */
export const RSI_AGENT_VERSION_MODE: RsiAgentVersionMode = 'spawn';
/** 形态 A 的子进程超时;hint 与 worker 用同一个值(worker 更宽松会 arm 出 hint 永远消费不掉的票) */
export const RSI_AGENT_VERSION_TIMEOUT_MS = 200;
/** 形态 B 的 worker 采样超时 */
export const RSI_AGENT_VERSION_SAMPLE_TIMEOUT_MS = 3_000;
/** 形态 B 的缓存有效期 */
export const RSI_AGENT_VERSION_CACHE_HOURS = 48;
/** 形态 B 的缓存文件(`.state/rsi/` 下,0600;写入方 worker 持 rsi 与 personal 锁) */
export const RSI_AGENT_VERSIONS_FILE = 'agent-versions.json';
export const RSI_AGENT_VERSIONS_MAX_BYTES = 64 * 1024;

const Ms = z.number().nonnegative();
const AgentVersionEntrySchema = z.strictObject({
  /** 规范的 `X.Y.Z`(每段 1–6 位,与解析器同口径) */
  version: z.string().regex(/^\d{1,6}\.\d{1,6}\.\d{1,6}$/),
  /** 二进制 realpath **字符串**的 sha256(不存路径原文) */
  bin_sha256: Sha256Schema,
  size: z.number().int().nonnegative(),
  mtime_ms: Ms,
  ctime_ms: Ms,
  ino: z.number().int().nonnegative(),
  sampled_at: IsoTimestampSchema,
});
export type AgentVersionEntry = z.infer<typeof AgentVersionEntrySchema>;

export const AgentVersionsSchema = z.strictObject({
  schema_version: z.literal(1),
  agents: z.strictObject({
    claude: AgentVersionEntrySchema.optional(),
    codex: AgentVersionEntrySchema.optional(),
    pi: AgentVersionEntrySchema.optional(),
  }),
});
export type AgentVersions = z.infer<typeof AgentVersionsSchema>;
