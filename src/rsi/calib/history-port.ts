/**
 * V1.5 块 f:功效模拟读历史用的窄端口(docs/contracts.md R21-7.11、R21-25.10)。V1.5 校准用,**不接任何判定**;不得被生产闭包引用。
 *
 * 端口只给会话计数行与信号行(只读),返回的行是**未校验**的:本文件逐行过 schema,**任一行不合规整体失败**(不静默少计;
 * 错误信息只带种类,不带行内容)。校验后只用解析结果,不再读原对象。项目归属的过滤(只要采集中项目)在适配器里做。
 */
import { z } from 'zod';
import { AgentIdSchema, IsoTimestampSchema } from '../../contracts/common.js';
import { RsiClusterSignatureSchema } from '../../contracts/rsi-personal.js';
import { SessionStatSchema } from '../../contracts/session-stat.js';
import { SignalSchema, type Signal } from '../../contracts/signal.js';
import type { ClusterSignature } from '../personal/gate-types.js';
import { toLoaded } from '../analysis/measures.js';
import { ELIGIBILITY_DAYS, type AnalysisAgent } from '../analysis/types.js';
import type { LoadedSignal } from '../../reflect/types.js';
import { SIM_AGENTS } from './sim-types.js';

export interface SimHistorySource {
  /** 会话计数行 `{agent, stat}`,`stat.ts ≥ sinceIso` */
  stats(sinceIso: string): Promise<readonly unknown[]>;
  /** 信号行,`ts ≥ sinceIso` */
  signals(sinceIso: string): Promise<readonly unknown[]>;
  /** 已知与预置技能功能重叠的候选的聚类签名(R21-7.8 单列用) */
  presetSignatures(): Promise<readonly unknown[]>;
}

export class SimHistoryError extends Error {
  readonly code = 'RSI_SIM_HISTORY';
  constructor(what: 'stats' | 'signals' | 'preset_signatures' | 'since') {
    super(`sim history: invalid ${what}`);
  }
}

const StatRowSchema = z.strictObject({ agent: AgentIdSchema, stat: SessionStatSchema });

export interface HistorySession {
  agent: AnalysisAgent;
  project: string;
  tsMs: number;
  /** 本会话带结构字段的信号(聚类、命中与 C1 / C3 从它算) */
  signals: readonly LoadedSignal[];
  /** `null` = 未测 */
  retry_chain_max: number | null;
  tool_calls: number;
}

export interface SimHistory {
  /** 只含 claude / pi,按 (时间, session_ref) 升序,同一 session_ref 只取第一行 */
  sessions: readonly HistorySession[];
  /** claude / pi 的带结构信号,含首个会话之前一个资格窗口内的(资格判定用) */
  signals: readonly LoadedSignal[];
  presetSignatures: readonly ClusterSignature[];
  /** 会话跨度:首末会话的 UTC 日之差 + 1;没有会话 = 0 */
  spanDays: number;
}

const DAY_MS = 86_400_000;

function parseRows<S extends z.ZodType>(
  schema: S,
  rows: unknown,
  what: 'stats' | 'signals' | 'preset_signatures',
): z.output<S>[] {
  if (!Array.isArray(rows)) throw new SimHistoryError(what);
  const out: z.output<S>[] = [];
  for (const row of rows as readonly unknown[]) {
    const p = schema.safeParse(row);
    // MUTATION-ANCHOR: history_port_skips_bad_rows
    if (!p.success) throw new SimHistoryError(what);
    out.push(p.data);
  }
  return out;
}

const simAgent = (a: string): AnalysisAgent | undefined => SIM_AGENTS.find((x) => x === a);

export async function loadSimHistory(
  source: SimHistorySource,
  opts: { sinceIso: string },
): Promise<SimHistory> {
  const since = IsoTimestampSchema.safeParse(opts.sinceIso);
  if (!since.success) throw new SimHistoryError('since');
  const sinceMs = Date.parse(since.data);
  const sinceIso = new Date(sinceMs).toISOString();
  // 资格按 UTC 日算(`makeEligibility`):信号下限先取整到日零点再回退,否则窗口首日上午的命中读不到
  const signalsSince = new Date(
    (Math.floor(sinceMs / DAY_MS) - ELIGIBILITY_DAYS) * DAY_MS,
  ).toISOString();

  const stats = parseRows(StatRowSchema, await source.stats(sinceIso), 'stats');
  const rawSignals: Signal[] = parseRows(
    SignalSchema,
    await source.signals(signalsSince),
    'signals',
  );
  const presetSignatures = parseRows(
    RsiClusterSignatureSchema,
    await source.presetSignatures(),
    'preset_signatures',
  );

  const signals: LoadedSignal[] = [];
  const bySession = new Map<string, LoadedSignal[]>();
  for (const s of rawSignals) {
    const loaded = simAgent(s.agent) === undefined ? null : toLoaded(s);
    if (loaded === null) continue;
    signals.push(loaded);
    const l = bySession.get(loaded.session_ref);
    if (l === undefined) bySession.set(loaded.session_ref, [loaded]);
    else l.push(loaded);
  }

  const ordered = stats
    .map((r) => ({ ...r, tsMs: Date.parse(r.stat.ts) }))
    .sort(
      (a, b) =>
        a.tsMs - b.tsMs ||
        (a.stat.session_ref < b.stat.session_ref
          ? -1
          : a.stat.session_ref > b.stat.session_ref
            ? 1
            : 0),
    );
  const seen = new Set<string>();
  const sessions: HistorySession[] = [];
  for (const r of ordered) {
    const agent = simAgent(r.agent);
    if (agent === undefined || seen.has(r.stat.session_ref)) continue;
    seen.add(r.stat.session_ref);
    sessions.push({
      agent,
      project: r.stat.project_key,
      tsMs: r.tsMs,
      signals: bySession.get(r.stat.session_ref) ?? [],
      retry_chain_max: r.stat.retry_chain_max ?? null,
      tool_calls: r.stat.counts.tool_calls,
    });
  }
  const first = sessions[0];
  const last = sessions[sessions.length - 1];
  const spanDays =
    first === undefined || last === undefined
      ? 0
      : Math.floor(last.tsMs / DAY_MS) - Math.floor(first.tsMs / DAY_MS) + 1;
  return { sessions, signals, presetSignatures, spanDays };
}
