/**
 * W10b M3(W0-53 第 4.3 条):准入输入收集器({@link collectAdmissionInputs})的**生产只读来源**。只被 `assemble-growth.ts` 引入。
 * 每个端口遵守收集器的契约:读失败 = 抛错 / `unreadable` / `null`,不换默认值;本文件没有任何写出口(形态 B 的版本缓存由版本来源自己在两把锁下写)。
 * 钩子目标与账本只经 `io/hooks-read.ts`;闭包不含 `src/rsi/hooks/**`。
 */
import * as path from 'node:path';
import { HooksLedgerSchema, PRODUCTION_SHAPES } from '../contracts/rsi-hooks.js';
import { RsiCursorSchema, type RsiCursor } from '../contracts/rsi.js';
import { HooksRead } from '../io/hooks-read.js';
import { getExecPath, type IoContext } from '../io/paths.js';
import { lstat, readDir } from '../io/read-fs.js';
import { sessionRefFor } from '../signals/ids.js';
import { readSaltFile } from '../signals/salt-read.js';
import { makeAgentVersionSource, makeRoundAgentVersions } from './agent-version-source.js';
import { resolveAutoConfig } from './auto-config.js';
import type { RsiConfigOn } from './config.js';
import type { AdmissionReadPorts, LiveSessionFile } from './canary/admission-inputs.js';
import type { AdmAgent } from './canary/admission-plan.js';
import type { HeldLock } from './canary/atomic-write.js';
import { CANARY_FILES } from './canary/files.js';
import { canaryInstalledIn } from './canary/hook-facts.js';
import { readLedger } from './canary/ledger-read.js';
import type { StatItem } from './canary/marker-view.js';
import { readAdmissionDoc } from './canary/permit-read.js';
import type { Read3 } from './canary/permit-port.js';
import { enumerateSessionFiles } from './l0/enumerate.js';
import { readRsiFixed } from './services/attribution.js';

const USED_TICKET_RE = /^(\d{1,15})-\d{1,15}\.used$/;
/** 会话计数不按准入时间收窄:漏算一个带标记的会话就是漏掉一次多标记 */
const ALL_SESSIONS_SINCE = '1970-01-01T00:00:00.000Z';

/** 目录条目名;不存在 = `null`;符号链接 / 非目录 / 读不了 = 抛错 */
async function namesIn(dir: string): Promise<string[] | null> {
  try {
    const st = await lstat(dir);
    if (!st.isDirectory()) throw new Error('not_a_directory');
    return (await readDir(dir)).map((e) => e.name);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/** `canary-probe/<agent>/` 里出现过的最大代数;目录不存在 = 0,其它读失败 = 抛错(不当作 0:那会让新代与遗留占用文件撞名) */
export async function maxUsedGenerationIn(rsiDir: string, agent: AdmAgent): Promise<number> {
  const root = path.join(rsiDir, CANARY_FILES.probeDir);
  if ((await namesIn(root)) === null) return 0;
  const names = await namesIn(path.join(root, agent));
  let max = 0;
  for (const n of names ?? []) {
    const m = USED_TICKET_RE.exec(n);
    if (m !== null) max = Math.max(max, Number(m[1]));
  }
  return max;
}

async function readCursor(io: IoContext): Promise<Read3<RsiCursor>> {
  const r = await readRsiFixed(io, 'cursor.json');
  if (r.kind === 'missing') return { kind: 'absent' };
  const p = RsiCursorSchema.safeParse(JSON.parse(r.bytes.toString('utf8')));
  return p.success ? { kind: 'ok', value: p.data } : { kind: 'unreadable' };
}

export interface AdmissionSourceDeps {
  readonly phase: number;
  readonly io: IoContext;
  readonly cfg: RsiConfigOn;
  readonly home: string;
  readonly rsiDir: string;
  readonly locks: { readonly rsi: HeldLock; readonly personal: HeldLock };
  readonly now: () => Date;
  /** pi 的会话 / 扩展目录被环境变量改走(此时默认位置的文件不算数) */
  readonly piDirSet: boolean;
  readonly confirmed: () => Promise<boolean>;
  readonly paused: () => Promise<boolean>;
  readonly stats: (sinceIso: string) => Promise<readonly StatItem[]>;
}

export function makeAdmissionReadPorts(d: AdmissionSourceDeps): AdmissionReadPorts {
  const { io, rsiDir, home } = d;
  // `HooksRead` 构造时解析 HOME(可能抛):惰性构造,失败落在各自的读口里
  const hooks = (): HooksRead => new HooksRead({ home });
  const canaryInstalled = async (agent: AdmAgent): Promise<boolean> => {
    if (agent === 'pi' && d.piDirSet) return false;
    const t = await hooks().readTarget(agent);
    return canaryInstalledIn(PRODUCTION_SHAPES[agent], t === null ? null : t.bytes);
  };
  return {
    phase: d.phase,
    now: d.now,
    auto: () => resolveAutoConfig(d.cfg),
    confirmed: d.confirmed,
    paused: d.paused,
    admission: () => readAdmissionDoc(rsiDir),
    ledger: () => readLedger(rsiDir),
    stats: () => d.stats(ALL_SESSIONS_SINCE),
    cursor: () => readCursor(io),
    async sessions() {
      const salt = await readSaltFile(io.stateDir);
      if (salt.kind !== 'ok') return null;
      const en = await enumerateSessionFiles(home, d.cfg, d.piDirSet);
      if (!en.complete) return null;
      return new Map<string, LiveSessionFile>(
        en.files.map((f) => [
          sessionRefFor(salt.salt, f.path),
          { size: f.size, mtimeMs: f.mtimeMs, ino: f.ino },
        ]),
      );
    },
    maxUsedGeneration: (agent) => maxUsedGenerationIn(rsiDir, agent),
    canaryInstalled,
    agentVersions: (active) =>
      makeRoundAgentVersions({
        source: makeAgentVersionSource({
          pathEnv: getExecPath(io.hostEnv),
          cache: { role: 'worker', io, rsiDir, locks: d.locks, now: d.now },
        }),
        active,
        canaryInstalled: (agent) => (agent === 'codex' ? false : canaryInstalled(agent)),
      }),
    async hooksLedger() {
      const bytes = await hooks().readLedger();
      if (bytes === null) return null;
      const p = HooksLedgerSchema.safeParse(JSON.parse(bytes.toString('utf8')));
      return p.success ? p.data : null;
    },
    shape: (agent) => PRODUCTION_SHAPES[agent],
  };
}
