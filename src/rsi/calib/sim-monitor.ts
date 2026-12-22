/**
 * V1.5 块 d:模拟版静态阶段监视(docs/contracts.md R21-8.4①、R21-8.5、R21-8.7;V2 才有生产实现)。
 * V1.5 校准用,**不接任何判定**;不得被 `assemble*`、`personal/**`、`canary/**`、`worker*`、`hook-entry.ts`、`l0/**` 引用。
 *
 * **范围显式限定**(模型边界,见 sim-types 的 `SIM_MODEL_BOUNDARIES`,报告「模型边界」栏逐条登记):
 *  - 只模拟 R21-8.4①「检出伤害」与 R21-8.7 的 28 会话滚动控制图;不模拟「证实非劣效」(不用于证明效果);
 *  - claude 与 pi 各自独立(各自的转前 / 转后数据、各自的随机流);codex 不模拟(传入 codex 会话直接抛错),也就不模拟 codex 的延后渲染;
 *  - 不模拟 `background_fp_ex` 配对:整批转前会话视为同一背景。
 *
 * 伤害检出(R21-8.4①,依赖块 c 的区间):转后 ≥ 20 个会话起每 10 个会话查一次(R21-8.5);转前 = 对照侧,转后 = 处理侧,所以 MH 率比 = 转后 / 转前,
 * C6 差值 = 转前 − 转后(与 `analysis/stats.ts` 同向)。序贯与 α 分配同 R21-7.4:信息时间 t = 转后会话数 / 上限,边界取 OBF 累计 α*(t),每项 α = `ALPHA_PER_METRIC`;
 * 区间的双侧水平 = 2 × 边界(单侧边界);C1–C3 区间下界 > 1,或 C6 区间下界 > `RSI_PROTECT_BOUNDS.c6_pp`(5 个百分点)→ 回滚。区间任一端 `null`(unbounded)= 不满足。
 * 优化(与不优化严格等价):点估计不超过阈值时区间下界必不超过阈值(区间含最近网格点;率比类的阈值 1 是网格点,C6 留半个步长的余量),不构造;置换类指标在 2·边界 < 2 / (1 + 置换次数) 时
 * 双侧 p 恒大于 2·边界,区间必然两端 unbounded,不构造。
 * 控制图(R21-8.7):监视期 = 转后前 `monitorPostSessions` 个会话,用它估计每会话均值 m 与标准差 s;监视期之后,C1–C3 的 28 会话滚动和超过
 * 28·m + z·√28·s(z = 标准正态 99% 分位,中心极限近似;C2 的取值 = log(1 + retry_chain_max))→ 回滚(加 1e-9 相对容差防浮点 1 ulp 误报)。
 * 监视期里某指标全为 0 时阈值为 0,监视期后出现事件即回滚(保守,是该估计式的特性)。窗口与分位是代码常量(契约:「控制图常量为代码常量」)。
 */
import {
  RSI_MAX_SESSIONS_PER_ARM,
  RSI_PERMUTATIONS,
  RSI_PROTECT_BOUNDS,
} from '../../contracts/rsi.js';
import { informationTime, normalUpperQuantile, obfCumulativeAlpha } from '../analysis/math.js';
import type { AnalysisRandom } from '../analysis/rng.js';
import { cellOf, statistic, totalValue } from '../analysis/stats.js';
import { buildStrata } from '../analysis/strata.js';
import { ALPHA_PER_METRIC, type AnalysisAgent, type Unit } from '../analysis/types.js';
import { C6_GRID_PP } from './grid.js';
import { constructInterval } from './interval.js';
import { SIM_AGENTS } from './sim-types.js';

/** R21-8.5:转后 ≥ 20 个会话起每 10 个会话查伤害 */
export const SIM_MONITOR_FIRST_LOOK = 20;
export const SIM_MONITOR_LOOK_EVERY = 10;
/** R21-8.7 控制图常量(代码常量) */
// MUTATION-ANCHOR: sim_monitor_chart_window_wrong
export const SIM_CHART_WINDOW = 28;
export const SIM_CHART_QUANTILE = 0.99;

export interface MonitorSession {
  agent: AnalysisAgent;
  project: string;
  phase: 'pre' | 'post';
  c1: number | null;
  c3: number | null;
  retry_chain_max: number | null;
  complete: boolean | null;
}

export interface MonitorConfig {
  permutations: number;
  /** 信息时间的分母:转后会话上限(R21-8.6 的 120) */
  maxPost: number;
  /** 监视期长度(转后会话数);之后转入控制图 */
  monitorPostSessions: number;
  c6Pp: number;
}

export const DEFAULT_MONITOR_CONFIG: MonitorConfig = Object.freeze({
  permutations: RSI_PERMUTATIONS,
  maxPost: RSI_MAX_SESSIONS_PER_ARM,
  monitorPostSessions: RSI_MAX_SESSIONS_PER_ARM,
  c6Pp: RSI_PROTECT_BOUNDS.c6_pp,
});

export type MonitorMetric = 'c1' | 'c2' | 'c3' | 'c6';
export type MonitorCause =
  | {
      kind: 'harm';
      metric: MonitorMetric;
      look_k: number;
      post_sessions: number;
      lower: number;
      boundary: number;
    }
  | {
      kind: 'chart';
      metric: 'c1' | 'c2' | 'c3';
      post_index: number;
      window_sum: number;
      threshold: number;
    };

export interface AgentMonitorResult {
  agent: AnalysisAgent;
  rolled_back: boolean;
  cause: MonitorCause | null;
  harm_looks: number;
  /** 任一指标的监视期有 ≥ 2 个有值会话且监视期后有 ≥ 28 个有值会话时为真;检出伤害回滚后不再看控制图(假) */
  chart_armed: boolean;
}

export interface MonitorDecision {
  seed: string;
  agents: readonly AgentMonitorResult[];
  rolled_back: boolean;
}

export interface SimMonitorInput {
  sessions: readonly MonitorSession[];
  random: AnalysisRandom;
  config?: Partial<MonitorConfig>;
}

const METRICS = ['c1', 'c2', 'c3', 'c6'] as const;

/** 每个 agent 独立的随机源(标签加 agent 前缀,两个 agent 的置换流互不相关) */
function derive(random: AnalysisRandom, agent: string): AnalysisRandom {
  return {
    seed: `${random.seed}:${agent}`,
    stream: (label: string) => random.stream(`sim-monitor:${agent}:${label}`),
  };
}

function valueOf(m: MonitorMetric, s: MonitorSession): number | null {
  if (m === 'c1') return s.c1;
  if (m === 'c3') return s.c3;
  if (m === 'c2') return s.retry_chain_max === null ? null : Math.log1p(s.retry_chain_max);
  return s.complete === null ? null : s.complete ? 1 : 0;
}

function unitsOf(
  m: MonitorMetric,
  pre: readonly MonitorSession[],
  post: readonly MonitorSession[],
): Unit[] {
  const out: Unit[] = [];
  const add = (list: readonly MonitorSession[], arm: 'treat' | 'control'): void => {
    for (const s of list) {
      const v = valueOf(m, s);
      if (v !== null) out.push({ agent: s.agent, project: m === 'c6' ? '*' : s.project, arm, v });
    }
  };
  add(pre, 'control');
  add(post, 'treat');
  return out;
}

function checkConfig(cfg: MonitorConfig): void {
  for (const k of ['permutations', 'maxPost', 'monitorPostSessions'] as const)
    if (!Number.isSafeInteger(cfg[k]) || cfg[k] < 1)
      throw new RangeError(`simMonitor: config.${k} 须为正整数`);
  if (!Number.isFinite(cfg.c6Pp)) throw new RangeError('simMonitor: config.c6Pp 须为有限数');
}

function harmLook(
  pre: readonly MonitorSession[],
  postPrefix: readonly MonitorSession[],
  look: number,
  random: AnalysisRandom,
  cfg: MonitorConfig,
): MonitorCause | null {
  const t = informationTime(postPrefix.length, cfg.maxPost);
  const boundary = obfCumulativeAlpha(ALPHA_PER_METRIC, t);
  if (!(boundary > 0)) return null;
  const alpha = 2 * boundary;
  // 每次查看一组独立的随机流:`constructInterval` 按指标取固定标签,不加前缀会让各次查看复用同一串随机数
  // MUTATION-ANCHOR: sim_monitor_look_stream_shared
  const lookRandom: AnalysisRandom = {
    seed: random.seed,
    stream: (label) => random.stream(`look-${look}:${label}`),
  };
  for (const m of METRICS) {
    const units = unitsOf(m, pre, postPrefix);
    const built = buildStrata(units);
    if (built.strata.length === 0) continue;
    const cells = built.strata.map(cellOf);
    const threshold = m === 'c6' ? cfg.c6Pp : 1;
    if (m === 'c1' || m === 'c3') {
      if (totalValue(cells) === 0) continue;
      if (!(statistic('mh_rr', cells) > threshold)) continue;
    } else if (m === 'c2') {
      if (!(statistic('mean_diff', cells) > 0)) continue;
    } else if (!(statistic('completeness_diff', cells) * 100 + C6_GRID_PP.step / 2 > threshold)) {
      continue;
    }
    if (m !== 'c6' && alpha < 2 / (1 + cfg.permutations)) continue;
    const r = constructInterval(units, m, lookRandom, { alpha, permutations: cfg.permutations });
    if (r.status === 'undecidable') continue;
    // MUTATION-ANCHOR: sim_monitor_harm_lower_inverted
    if (r.lower !== null && r.lower > threshold)
      return {
        kind: 'harm',
        metric: m,
        look_k: look,
        post_sessions: postPrefix.length,
        lower: r.lower,
        boundary,
      };
  }
  return null;
}

function chartCheck(
  baseline: readonly MonitorSession[],
  after: readonly MonitorSession[],
  offset: number,
): { armed: boolean; cause: MonitorCause | null } {
  const z = normalUpperQuantile(1 - SIM_CHART_QUANTILE);
  let armed = false;
  // 三个指标里最早越界的那个(同一位置按 c1、c2、c3 顺序)
  let first: (MonitorCause & { kind: 'chart' }) | null = null;
  for (const m of ['c1', 'c2', 'c3'] as const) {
    const base: number[] = [];
    for (const s of baseline) {
      const v = valueOf(m, s);
      if (v !== null) base.push(v);
    }
    if (base.length < 2) continue;
    const mean = base.reduce((a, x) => a + x, 0) / base.length;
    const sd = Math.sqrt(base.reduce((a, x) => a + (x - mean) ** 2, 0) / (base.length - 1));
    const limit = SIM_CHART_WINDOW * mean + z * Math.sqrt(SIM_CHART_WINDOW) * sd;
    const vals: Array<{ v: number; idx: number }> = [];
    after.forEach((s, i) => {
      const v = valueOf(m, s);
      if (v !== null) vals.push({ v, idx: offset + i });
    });
    if (vals.length < SIM_CHART_WINDOW) continue;
    armed = true;
    for (let i = SIM_CHART_WINDOW - 1; i < vals.length; i++) {
      let sum = 0;
      for (let j = i - SIM_CHART_WINDOW + 1; j <= i; j++) sum += (vals[j] as { v: number }).v;
      // 浮点容差:基线为常数(标准差 0)时,28 个相同取值的和与 28·均值可差 1 ulp,不能因此误报
      if (sum > limit + 1e-9 * Math.max(1, Math.abs(limit))) {
        const idx = (vals[i] as { idx: number }).idx;
        // MUTATION-ANCHOR: sim_monitor_chart_not_earliest
        if (first === null || idx < first.post_index)
          first = { kind: 'chart', metric: m, post_index: idx, window_sum: sum, threshold: limit };
        break;
      }
    }
  }
  return { armed, cause: first };
}

export function simMonitor(input: SimMonitorInput): MonitorDecision {
  const cfg: MonitorConfig = { ...DEFAULT_MONITOR_CONFIG, ...input.config };
  checkConfig(cfg);
  for (const s of input.sessions) {
    if (!SIM_AGENTS.includes(s.agent))
      throw new RangeError('simMonitor: 只模拟 claude 与 pi(codex 不模拟)');
    if (s.phase !== 'pre' && s.phase !== 'post') throw new RangeError('simMonitor: 未知的阶段');
    for (const v of [s.c1, s.c3, s.retry_chain_max])
      if (v !== null && !(Number.isSafeInteger(v) && v >= 0))
        throw new RangeError('simMonitor: 计数取值须为非负整数或 null');
    if (s.complete !== null && typeof s.complete !== 'boolean')
      throw new RangeError('simMonitor: complete 须为布尔或 null');
  }
  const agents: AgentMonitorResult[] = [];
  for (const agent of SIM_AGENTS) {
    const mine = input.sessions.filter((s) => s.agent === agent);
    const pre = mine.filter((s) => s.phase === 'pre');
    const post = mine.filter((s) => s.phase === 'post');
    const random = derive(input.random, agent);
    const monitorEnd = Math.min(post.length, cfg.monitorPostSessions);
    let cause: MonitorCause | null = null;
    let harmLooks = 0;
    for (
      let n = SIM_MONITOR_FIRST_LOOK;
      n <= monitorEnd && cause === null;
      n += SIM_MONITOR_LOOK_EVERY
    ) {
      harmLooks += 1;
      cause = harmLook(pre, post.slice(0, n), harmLooks, random, cfg);
    }
    let armed = false;
    if (cause === null && post.length > cfg.monitorPostSessions) {
      const chart = chartCheck(
        post.slice(0, cfg.monitorPostSessions),
        post.slice(cfg.monitorPostSessions),
        cfg.monitorPostSessions,
      );
      armed = chart.armed;
      cause = chart.cause;
    }
    agents.push({
      agent,
      rolled_back: cause !== null,
      cause,
      harm_looks: harmLooks,
      chart_armed: armed,
    });
  }
  return { seed: input.random.seed, agents, rolled_back: agents.some((a) => a.rolled_back) };
}
