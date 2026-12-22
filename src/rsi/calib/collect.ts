/**
 * V1.5 块 h:从分组账、会话计数行与信号里取记录期、C6 账行与标签输入(docs/contracts.md R21-25.7、R21-25.8)。纯函数、无 I/O。
 * 归并一律复用生产的 `assemble`(按标记去重、有观测会话、ITT 分母),本文件不另写。输出里的项目键只进内存里的统计,不进报告。
 *
 *  - 记录期起点 = 账里第一条 `treat` / `control` 行的时刻(探针行是 `excluded`,天然不进);`utc_days` = 起点所在 UTC 日到现在的日数差;
 *    `random_days` = 有被随机会话的不同 UTC 日数;`observed_sessions` = 有观测会话数(两组合计)。
 *  - 任一候选读不到聚类签名 → 资格无从判断,缺失与标签两段都给 `null`(缺输入),不拿「全部合格」顶替。
 */
import type { RsiCanaryLedgerLine } from '../../contracts/rsi-personal.js';
import type { Signal } from '../../contracts/signal.js';
import type { LoadedSignal } from '../../reflect/types.js';
import { assemble, type Assembled } from '../analysis/assemble.js';
import {
  makeEligibility,
  sessionMeasures,
  toLoaded,
  type HitSession,
} from '../analysis/measures.js';
import { AnalysisInputError } from '../analysis/types.js';
import type { StatItem } from '../canary/marker-view.js';
import type { ClusterSignature } from '../personal/gate-types.js';
import { signatureHitSignals } from '../personal/shadow-count.js';
import { clusterHash, type HistoryCluster } from './history-clusters.js';
import type { LabelInput, LabelSession } from './label-validity.js';
import type { C6Line } from './missingness.js';

const DAY_MS = 86_400_000;
const utcDay = (ms: number): number => Math.floor(ms / DAY_MS);

/** 不命中任何东西的签名:只为借 `assemble` 数有观测会话 */
const NO_SIGNATURE: ClusterSignature = { kind: 'tool', tool_name: ' ' };

type AssignLine = Extract<RsiCanaryLedgerLine, { kind: 'assign' }>;

const randomized = (ledger: readonly RsiCanaryLedgerLine[]): AssignLine[] =>
  ledger.filter((l): l is AssignLine => l.kind === 'assign' && l.arm !== 'excluded');

/** 记录期起点(R21-25.8);没有被随机的会话 = `null` */
export function recordStart(ledger: readonly RsiCanaryLedgerLine[]): string | null {
  let first: string | null = null;
  for (const l of randomized(ledger))
    if (first === null || Date.parse(l.at) < Date.parse(first)) first = l.at;
  return first;
}

export interface CollectInput {
  now: Date;
  ledger: readonly RsiCanaryLedgerLine[];
  stats: readonly StatItem[];
  signals: readonly Signal[];
  /** `null` = 采集覆盖时刻不可得 */
  collectedThroughIso: string | null;
  collecting(projectKey: string): boolean;
  /** 候选 id → 聚类签名;`null` = 候选记录读不到 */
  signatures: ReadonlyMap<string, ClusterSignature> | null;
  /** 历史里的聚类(阴性对照从这里取);`null` = 历史读不到 */
  clusters: readonly HistoryCluster[] | null;
}

export interface Collected {
  record: {
    start_at: string | null;
    utc_days: number;
    observed_sessions: number;
    random_days: number;
    /** 观测数可信(有起点且采集覆盖时刻可得、账可归并) */
    known: boolean;
  };
  missingness: C6Line[] | null;
  /** C6 账行里关联完整的比例 */
  c6Complete: number | null;
  label: LabelInput | null;
}

export function collectFromLedger(input: CollectInput): Collected {
  const startAt = recordStart(input.ledger);
  const lines = randomized(input.ledger);
  const record = {
    start_at: startAt,
    utc_days:
      startAt === null ? 0 : Math.max(0, utcDay(input.now.getTime()) - utcDay(Date.parse(startAt))),
    observed_sessions: 0,
    random_days: new Set(lines.map((l) => utcDay(Date.parse(l.at)))).size,
    known: false,
  };
  const nothing: Collected = { record, missingness: null, c6Complete: null, label: null };
  if (startAt === null || input.collectedThroughIso === null) return nothing;

  const bySession = new Map<string, LoadedSignal[]>();
  for (const s of input.signals) {
    const loaded = toLoaded(s);
    if (loaded === null) continue;
    const l = bySession.get(loaded.session_ref);
    if (l === undefined) bySession.set(loaded.session_ref, [loaded]);
    else l.push(loaded);
  }
  const through = input.collectedThroughIso;
  const run = (candidateId: string, signature: ClusterSignature): Assembled => {
    const hits: HitSession[] = [];
    for (const list of bySession.values())
      for (const h of signatureHitSignals(signature, list)) {
        if (!input.collecting(h.project_key)) continue;
        const tsMs = Date.parse(h.ts);
        if (Number.isFinite(tsMs)) hits.push({ project_key: h.project_key, tsMs });
      }
    return assemble({
      candidateId,
      windowStartIso: startAt,
      collectedThroughIso: through,
      ledger: input.ledger,
      stats: input.stats,
      collecting: input.collecting,
      measures: (ref) => sessionMeasures(signature, bySession.get(ref) ?? []),
      eligible: makeEligibility(hits),
    });
  };

  const candidates = [...new Set(lines.map((l) => l.candidate_id as string))].sort();
  const assembled: Assembled[] = [];
  const signed = candidates.every((id) => input.signatures?.has(id) === true);
  try {
    for (const id of candidates) assembled.push(run(id, input.signatures?.get(id) ?? NO_SIGNATURE));
  } catch (e) {
    if (e instanceof AnalysisInputError) return nothing;
    throw e;
  }
  const observed = assembled.flatMap((a) => a.observed);
  const counted = { ...record, observed_sessions: observed.length, known: true };
  if (!signed) return { ...nothing, record: counted };

  const projectOf = new Map(observed.map((o) => [o.marker, o.project_key]));
  const c6: C6Line[] = assembled.flatMap((a) =>
    a.lines
      .filter((l) => l.judgeable && l.eligible !== false)
      .map((l) => ({
        agent: l.agent,
        project: projectOf.get(l.marker) ?? null,
        arm: l.arm,
        day: utcDay(l.at_ms),
        complete: l.complete,
      })),
  );
  const c6Complete = c6.length === 0 ? null : c6.filter((l) => l.complete).length / c6.length;
  return {
    record: counted,
    missingness: c6,
    c6Complete,
    label: labelInput(observed, bySession, input.signatures, candidates, input.clusters),
  };
}

/** 目标 = 账里候选的聚类;阴性对照 = 历史里与目标不同、且在这些会话上不与目标命中同一条信号的聚类 */
function labelInput(
  observed: Assembled['observed'],
  bySession: ReadonlyMap<string, LoadedSignal[]>,
  signatures: ReadonlyMap<string, ClusterSignature> | null,
  candidates: readonly string[],
  clusters: readonly HistoryCluster[] | null,
): LabelInput | null {
  if (signatures === null || clusters === null) return null;
  const targets = new Map<string, ClusterSignature>();
  for (const id of candidates) {
    const s = signatures.get(id);
    if (s !== undefined) targets.set(clusterHash(s), s);
  }
  const signalsOf = observed.map((o) => bySession.get(o.session_ref) ?? []);
  const taken = new Set<string>();
  for (const s of targets.values())
    for (const list of signalsOf) for (const h of signatureHitSignals(s, list)) taken.add(h.sig_id);
  const negatives = clusters.filter(
    (c) =>
      !targets.has(c.cluster) &&
      signalsOf.every((list) =>
        signatureHitSignals(c.signature, list).every((h) => !taken.has(h.sig_id)),
      ),
  );
  const all: Array<[string, ClusterSignature]> = [
    ...targets,
    ...negatives.map((c): [string, ClusterSignature] => [c.cluster, c.signature]),
  ];
  const sessions: LabelSession[] = observed.map((o, i) => ({
    agent: o.agent,
    project: o.project_key,
    arm: o.arm,
    counts: Object.fromEntries(
      all.map(([id, s]) => [id, signatureHitSignals(s, signalsOf[i] as LoadedSignal[]).length]),
    ),
  }));
  return {
    sessions,
    targetClusters: [...targets.keys()].sort(),
    negativeClusters: negatives.map((c) => c.cluster),
  };
}
