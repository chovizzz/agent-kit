/**
 * agent 版本来源的形态 B(docs/contracts.md §21.24 W0-53 第 2 条):`.state/rsi/agent-versions.json` 的写入(worker 采样)与只读核对(hint)。
 * 本文件**不引用**探测出口:子进程由 `agent-version-source.ts` 以 `probe` 注入;选哪种形态也由它决定。
 *
 * - 身份 = PATH 上找到的二进制 `realpath` 后的 `{路径串的 sha256, size, mtime, ctime, ino}`;任一项不等 = 不是采样时的那个二进制。
 * - 读侧任何不确定(文件不合规 / 读不出 / 超限、字段不等、过期、采样时间在未来)都是 `null`;不写、不起进程。
 * - 写侧采样前后各取一次身份,不等 = 版本与二进制对不上,不写。取不到版本时不动已有缓存(它仍受身份与 48 小时约束)。
 * - 残余(W0-53 已登记):版本管理器的转发脚本切换版本时自身 stat 不变,最长 48 小时才发现。
 */
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import {
  AgentVersionsSchema,
  RSI_AGENT_VERSIONS_FILE,
  RSI_AGENT_VERSIONS_MAX_BYTES,
  RSI_AGENT_VERSION_CACHE_HOURS,
  type AgentVersionEntry,
  type AgentVersions,
} from '../contracts/rsi-agent-version.js';
import type { RsiAgentId } from '../contracts/rsi.js';
import { canonicalJson } from '../io/canonical-json.js';
import type { IoContext } from '../io/paths.js';
import { isExecutable, readFileSafe, realpath, stat } from '../io/read-fs.js';
import { writeRsiFileAtomic, type HeldLock } from './canary/atomic-write.js';
import { RSI_FILE_OWNER } from './lock-read.js';

type BinaryIdentity = Omit<AgentVersionEntry, 'version' | 'sampled_at'>;
const IDENTITY_KEYS = ['bin_sha256', 'size', 'mtime_ms', 'ctime_ms', 'ino'] as const;
const sameIdentity = (a: BinaryIdentity, b: BinaryIdentity): boolean =>
  IDENTITY_KEYS.every((k) => a[k] === b[k]);

/** 与子进程出口同一口径的 PATH 查找(cwd 固定 `/`,所以空段与相对段按 `/` 解析):跳过不存在、不是普通文件、不可执行的项 */
async function findOnPath(binary: string, pathEnv: string): Promise<string | null> {
  for (const seg of pathEnv.split(path.delimiter)) {
    const file = path.resolve('/', seg, binary);
    try {
      if ((await stat(file)).isFile() && (await isExecutable(file))) return file;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES') return null;
    }
  }
  return null;
}

async function identify(binary: string, pathEnv: string): Promise<BinaryIdentity | null> {
  const file = await findOnPath(binary, pathEnv);
  if (file === null) return null;
  const real = await realpath(file);
  const st = await stat(real);
  return {
    bin_sha256: createHash('sha256').update(real, 'utf8').digest('hex'),
    size: st.size,
    mtime_ms: st.mtimeMs,
    ctime_ms: st.ctimeMs,
    ino: st.ino,
  };
}

async function readDoc(rsiDir: string): Promise<AgentVersions | null> {
  const r = await readFileSafe(path.join(rsiDir, RSI_AGENT_VERSIONS_FILE), {
    maxBytes: RSI_AGENT_VERSIONS_MAX_BYTES,
    owner: RSI_FILE_OWNER,
  });
  if (r.kind !== 'ok') return null;
  let raw: unknown;
  try {
    raw = JSON.parse(r.bytes.toString('utf8'));
  } catch {
    return null;
  }
  const p = AgentVersionsSchema.safeParse(raw);
  return p.success ? p.data : null;
}

export interface CachedVersionQuery {
  readonly rsiDir: string;
  readonly agent: RsiAgentId;
  readonly binary: string;
  readonly pathEnv: string;
  readonly now: () => Date;
}

/** hint 侧:只读核对 */
export async function readCachedAgentVersion(q: CachedVersionQuery): Promise<string | null> {
  const e = (await readDoc(q.rsiDir))?.agents[q.agent];
  if (e === undefined) return null;
  const age = q.now().getTime() - Date.parse(e.sampled_at);
  if (!(age >= 0 && age <= RSI_AGENT_VERSION_CACHE_HOURS * 3_600_000)) return null;
  const cur = await identify(q.binary, q.pathEnv);
  return cur !== null && sameIdentity(e, cur) ? e.version : null;
}

export interface SampleVersionDeps extends CachedVersionQuery {
  readonly io: IoContext;
  readonly locks: { readonly rsi: HeldLock; readonly personal: HeldLock };
  /** 起一次版本命令;取不到 = `undefined` */
  readonly probe: () => Promise<string | undefined> | string | undefined;
}

/** worker 侧:采样并原子写缓存。写失败 / 丢锁抛错(由来源模块折成 `null`:hint 看不到的版本,worker 也不该据此 arm) */
export async function sampleAgentVersion(d: SampleVersionDeps): Promise<string | null> {
  const before = await identify(d.binary, d.pathEnv);
  if (before === null) return null;
  const version = await d.probe();
  if (version === undefined) return null;
  const after = await identify(d.binary, d.pathEnv);
  if (after === null || !sameIdentity(before, after)) return null;
  const doc = AgentVersionsSchema.parse({
    schema_version: 1,
    agents: {
      // 不合规的旧文件按没有处理:缓存不是权威,重新采样即可
      ...(await readDoc(d.rsiDir))?.agents,
      [d.agent]: { version, ...after, sampled_at: d.now().toISOString() },
    },
  });
  await writeRsiFileAtomic(d.io, d.rsiDir, RSI_AGENT_VERSIONS_FILE, canonicalJson(doc), [
    d.locks.rsi,
    d.locks.personal,
  ]);
  return version;
}
