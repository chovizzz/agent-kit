/**
 * W10b M3(W0-53 第 4.3 条):准入判定的**输入收集器**。每一项都现读;读失败从不换成「看起来正常」的默认值:
 *
 *  | 输入 | 读失败 / 缺失 |
 *  | 自动循环(`confirmed` / `auto`) | 视为不有效 |
 *  | 暂停 | 视为暂停 |
 *  | 分组账 | 不合规 = 本轮不判定;不存在 = 空账 |
 *  | 会话计数 | 本轮不判定 |
 *  | 游标 | 不合规 = 本轮不判定;不存在 = 全部静止时长 `null` |
 *  | 会话文件现状 | 该会话静止时长 `null` |
 *  | 准入后的多标记 | 本轮不判定 |
 *  | 已用票的最大代数 | 该 agent 的事实缺失(不影响另一个 agent) |
 *  | 安装状态 / 版本 | 假 / `null`(不 armed) |
 *  | 钩子账本 | 不 rearm |
 *
 * 「本轮不判定」= 调用方既不推进也不撤销。失锁类错误在任何一项里都原样上抛,不当作读失败。
 * 准入文件不合规时**不在这里报**:交出「自动循环不有效」的输入(只可能减影响),由写入函数自己报 `admission_file_unreadable`、不覆盖。
 * 只依赖窄端口;生产来源在 `assemble-admission.ts`。
 */
import type { HookShape, HooksLedger } from '../../contracts/rsi-hooks.js';
import type { CanaryAdmission } from '../../contracts/rsi-personal.js';
import { phaseAtLeast, type RsiCursor } from '../../contracts/rsi.js';
import { isAutoLoopEffective, type RsiAutoConfig } from '../auto-config.js';
import { PersonalLockLost, isRsiLockLost } from '../personal/stage/errors.js';
import { ADMISSION_AGENTS, type AdmAgent, type AgentFacts } from './admission-plan.js';
import type { AdmissionCollected } from './admission-step.js';
import { rearmEvidence } from './hook-facts.js';
import type { LedgerRead } from './ledger-read.js';
import { buildMarkerView, postAdmissionMultiMarker, type StatItem } from './marker-view.js';
import type { Read3 } from './permit-port.js';

/** 会话文件的现场元数据(本轮 `lstat`) */
export interface LiveSessionFile {
  readonly size: number;
  readonly mtimeMs: number;
  readonly ino: number;
}

/** 读端口:**读失败 = 抛错或显式的不可读取值**,绝不返回「空」冒充成功 */
export interface AdmissionReadPorts {
  /** 与 `assembleWorkerStage` 的 `eligible()` 同一份 */
  readonly phase: number;
  now(): Date;
  auto(): RsiAutoConfig;
  confirmed(): Promise<boolean>;
  paused(): Promise<boolean>;
  admission(): Promise<Read3<CanaryAdmission>>;
  ledger(): Promise<LedgerRead>;
  stats(): Promise<readonly StatItem[]>;
  cursor(): Promise<Read3<RsiCursor>>;
  /** `session_ref` → 现场元数据;枚举不完整 / 盐取不到 = `null`(全部不可知) */
  sessions(): Promise<ReadonlyMap<string, LiveSessionFile> | null>;
  maxUsedGeneration(agent: AdmAgent): Promise<number>;
  canaryInstalled(agent: AdmAgent): Promise<boolean>;
  /** 本轮的版本取值口;`active` = 相位 ≥ V1b 且自动循环有效(不成立时不得起子进程) */
  agentVersions(active: boolean): { current(agent: AdmAgent): Promise<string | null> };
  hooksLedger(): Promise<HooksLedger | null>;
  shape(agent: AdmAgent): HookShape;
}

/** 只认真正的失锁;`RsiLockError` 的其它类别(如状态目录不安全)在这里是读失败 */
const isLockish = (e: unknown): boolean => isRsiLockLost(e) || e instanceof PersonalLockLost;

/** 读一项:失锁原样上抛,其它失败 = `bad` */
async function readOr<T, B>(read: () => Promise<T> | T, bad: B): Promise<T | B> {
  try {
    return await read();
  } catch (e) {
    if (isLockish(e)) throw e;
    return bad;
  }
}

/**
 * 静止分钟数。不能用游标里的 mtime:那是上次扫描时的值,扫描之后仍在写的会话会被算成已静止。
 * 现场元数据与游标条目逐项相等(= 上次扫描之后没再写过)、条目属于当前 epoch 且 `ok`,才取 `now - 现场 mtime`;其余一律 `null`。
 */
export function quietMinutesOf(
  ref: string,
  cursor: RsiCursor | null,
  live: ReadonlyMap<string, LiveSessionFile> | null,
  nowMs: number,
): number | null {
  const e = cursor?.files[ref];
  const f = live?.get(ref);
  if (cursor === null || e === undefined || f === undefined) return null;
  if (e.epoch !== cursor.full_scan.epoch || e.status !== 'ok') return null;
  if (e.size !== f.size || e.mtime_ms !== f.mtimeMs || e.ino !== f.ino) return null;
  if (!(f.mtimeMs <= nowMs)) return null;
  return Math.floor((nowMs - f.mtimeMs) / 60_000);
}

const undetermined = (code: string): AdmissionCollected => ({ kind: 'undetermined', code });

export async function collectAdmissionInputs(p: AdmissionReadPorts): Promise<AdmissionCollected> {
  const now = p.now();
  const nowMs = now.getTime();

  const confirmed = (await readOr(() => p.confirmed(), false)) === true;
  const auto = await readOr(() => p.auto(), null);
  const loop = auto !== null && isAutoLoopEffective(confirmed, auto, p.phase);
  const autoPaused = (await readOr(() => p.paused(), true)) !== false;

  const ledger = await readOr(() => p.ledger(), { kind: 'invalid' } as const);
  if (ledger.kind === 'invalid') return undetermined('admission_ledger_invalid');
  const lines = ledger.kind === 'ok' ? ledger.lines : [];

  const stats = await readOr(() => p.stats(), null);
  if (stats === null) return undetermined('admission_stats_unreadable');

  const cursorRead = await readOr(() => p.cursor(), { kind: 'unreadable' } as const);
  if (cursorRead.kind === 'unreadable') return undetermined('admission_cursor_invalid');
  const cursor = cursorRead.kind === 'ok' ? cursorRead.value : null;

  const doc = await readOr(() => p.admission(), { kind: 'unreadable' } as const);
  const entries = doc.kind === 'ok' ? doc.value.agents : {};
  const autoLoopEffective = loop && doc.kind !== 'unreadable';

  // 枚举会话根只在有会话取回过标记时才做:没有标记就没有要测静止时长的会话
  const marked = stats.some((s) => (s.stat.rsi_markers ?? []).length > 0);
  const live = marked && cursor !== null ? await readOr(() => p.sessions(), null) : null;
  const markers = buildMarkerView(stats, (ref) => quietMinutesOf(ref, cursor, live, nowMs));

  const multi: Record<AdmAgent, boolean> = { claude: false, pi: false };
  try {
    for (const agent of ADMISSION_AGENTS) {
      const e = entries[agent];
      if (e?.state !== 'admitted') continue;
      const at = e.decided_at === null ? Number.NaN : Date.parse(e.decided_at);
      if (!Number.isFinite(at)) return undetermined('admission_post_marker_unreadable');
      multi[agent] = postAdmissionMultiMarker(agent, at, lines, stats);
    }
  } catch (e) {
    if (isLockish(e)) throw e;
    return undetermined('admission_post_marker_unreadable');
  }

  const active = loop && phaseAtLeast('V1b', p.phase);
  const versions = await readOr(() => p.agentVersions(active), null);
  const agents: Record<AdmAgent, AgentFacts | undefined> = { claude: undefined, pi: undefined };
  const rearm: AdmAgent[] = [];
  let hooks: HooksLedger | null | undefined;
  for (const agent of ADMISSION_AGENTS) {
    const shape = p.shape(agent);
    const maxUsedGeneration = await readOr(() => p.maxUsedGeneration(agent), null);
    if (maxUsedGeneration !== null) {
      const installed = (await readOr(() => p.canaryInstalled(agent), false)) === true;
      // 没有可证明的安装就没有版本:判定只在 arm 时看安装状态,版本为 `null` 才同时挡住 probing → admitted
      const version = async () => (installed ? ((await versions?.current(agent)) ?? null) : null);
      agents[agent] = {
        hookCanaryInstalled: installed,
        shapeVersion: shape.shape_version,
        agentVersion: await readOr(version, null),
        maxUsedGeneration,
      };
    }
    const e = entries[agent];
    if (e?.state !== 'failed') continue;
    if (hooks === undefined) hooks = await readOr(() => p.hooksLedger(), null);
    if (hooks !== null && rearmEvidence({ shape, ledger: hooks, decidedAt: e.decided_at, now })) {
      rearm.push(agent);
    }
  }

  return {
    kind: 'ok',
    inputs: {
      now,
      autoLoopEffective,
      phase: p.phase,
      autoPaused,
      agents,
      ledger: lines,
      markers,
      postAdmissionMultiMarker: multi,
      rearm,
    },
  };
}
