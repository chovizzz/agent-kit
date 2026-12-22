/**
 * V1.5 块 f:从历史里认出聚类,并按聚类估发生率与过度离散(docs/contracts.md R21-7.11)。纯函数、无 I/O;V1.5 校准用,**不接任何判定**。
 *
 * 聚类与签名沿用生产口径,不另写:分类 `classifySignals`、成组 `buildClusters`、教训签名 `deriveClusterSignature`、命中 `signatureHitSignals`、
 * 度量 `sessionMeasures`、资格 `makeEligibility`(R21-6.7:会话开始前 30 个 UTC 日内该项目出现过目标签名)。
 * 工具聚类的签名取工具名;失败都带同一错误类时加窄(W0-2 同一规则)。
 */
import { createHash } from 'node:crypto';
import { canonicalJson } from '../../io/canonical-json.js';
import { buildClusters } from '../../reflect/cluster.js';
import { classifySignals } from '../../reflect/classify.js';
import type { Cluster, LoadedSignal } from '../../reflect/types.js';
import { makeEligibility, sessionMeasures, type HitSession } from '../analysis/measures.js';
import { deriveClusterSignature } from '../personal/candidate-source.js';
import type { ClusterSignature } from '../personal/gate-types.js';
import { signatureHitSignals } from '../personal/shadow-count.js';
import type { HistorySession, SimHistory } from './history-port.js';

/** 一个计数指标的估计:均值与负二项离散度 φ(方差 = μ + φ·μ²) */
export interface RateEstimate {
  rate: number;
  dispersion: number;
}

/** 离散度下限:与生成器的参数域一致(小于它按泊松) */
const MIN_DISPERSION = 1e-9;
const MAX_DISPERSION = 1e6;

/** 矩估计:φ = max(0, (s² − m) / m²),s² 为样本方差;少于 2 个值或均值为 0 时 φ = 0 */
export function estimateRate(values: readonly number[]): RateEstimate {
  const n = values.length;
  if (n === 0) return { rate: 0, dispersion: 0 };
  const rate = values.reduce((a, x) => a + x, 0) / n;
  if (n < 2 || rate === 0) return { rate, dispersion: 0 };
  const variance = values.reduce((a, x) => a + (x - rate) ** 2, 0) / (n - 1);
  const phi = (variance - rate) / (rate * rate);
  // MUTATION-ANCHOR: power_dispersion_ignored
  const dispersion = phi < MIN_DISPERSION ? 0 : Math.min(MAX_DISPERSION, phi);
  return { rate, dispersion };
}

/** 一个会话在某个聚类下的取值(与 `SimSession` 同口径;C6 不在历史里) */
export interface SampleRow {
  agent: HistorySession['agent'];
  project: string;
  primary: number;
  c1: number;
  c3: number;
  retry_chain_max: number | null;
  tool_calls: number;
}

/** C1 / C3 与签名无关,用一个不会命中任何东西的签名走同一份度量函数 */
const NO_SIGNATURE: ClusterSignature = { kind: 'tool', tool_name: ' ' };

export function sampleRows(
  sessions: readonly HistorySession[],
  signature: ClusterSignature = NO_SIGNATURE,
): SampleRow[] {
  return sessions.map((s) => ({
    agent: s.agent,
    project: s.project,
    ...sessionMeasures(signature, s.signals),
    retry_chain_max: s.retry_chain_max,
    tool_calls: s.tool_calls,
  }));
}

/** 聚类短哈希(12 位十六进制);报告里只出现它,不出现签名文本 */
export const clusterHash = (sig: ClusterSignature): string =>
  createHash('sha256').update(canonicalJson(sig), 'utf8').digest('hex').slice(0, 12);

function toolSignature(c: Cluster): ClusterSignature | null {
  if (c.tool === undefined) return null;
  const classes = c.allSignals
    .filter((s) => s.event_kind === 'tool_result_failed')
    .map((s) => s.tool_error_class);
  const first = classes[0];
  const uniform = first !== undefined && classes.every((x) => x === first);
  return { kind: 'tool', tool_name: c.tool, ...(uniform ? { tool_error_class: first } : {}) };
}

export interface HistoryCluster {
  cluster: string;
  signature: ClusterSignature;
  overlaps_preset: boolean;
}

/** 历史里出现的聚类,按短哈希升序(确定) */
export function historyClusters(history: SimHistory): HistoryCluster[] {
  const preset = new Set(history.presetSignatures.map(clusterHash));
  const out = new Map<string, HistoryCluster>();
  for (const c of buildClusters(classifySignals(history.signals))) {
    const signature =
      c.kind === 'tool_fail_retry' ? toolSignature(c) : deriveClusterSignature(c.members);
    if (signature === null) continue;
    const cluster = clusterHash(signature);
    out.set(cluster, { cluster, signature, overlaps_preset: preset.has(cluster) });
  }
  return [...out.values()].sort((a, b) => (a.cluster < b.cluster ? -1 : 1));
}

/** 该聚类资格成立的会话(ITT 分母,R21-6.7) */
export function eligibleSessions(
  history: SimHistory,
  signature: ClusterSignature,
): HistorySession[] {
  const bySession = new Map<string, LoadedSignal[]>();
  for (const s of history.signals) {
    const l = bySession.get(s.session_ref);
    if (l === undefined) bySession.set(s.session_ref, [s]);
    else l.push(s);
  }
  const hits: HitSession[] = [];
  for (const list of bySession.values())
    for (const h of signatureHitSignals(signature, list)) {
      const tsMs = Date.parse(h.ts);
      if (Number.isFinite(tsMs)) hits.push({ project_key: h.project_key, tsMs });
    }
  const eligible = makeEligibility(hits);
  return history.sessions.filter((s) => eligible(s.project, s.tsMs));
}
