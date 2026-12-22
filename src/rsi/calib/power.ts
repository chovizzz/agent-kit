/**
 * V1.5 块 f:功效模拟(docs/contracts.md R21-7.8、R21-7.11、R21-25.6 / R21-25.7)。纯函数;V1.5 校准用,**不接任何判定**;不得被生产闭包引用。
 *
 * 统计一律复用块 c / d:整套判定 = `simDecide`,生成 = `generateSessions`,重抽样 = `resampleSessions`,区间 = `constructInterval`,
 * 非劣效判定 = `protectiveFailures`。本文件不另写检验。
 *
 * 口径(契约未定处):
 *  - MDE = 功效 ≥ 目标时**离 1 最近**的真率比(处理 / 对照,步长 0.01);效应量 1 − mde_rr 越小越灵敏。最强效应 0.01 也达不到 → `null`。
 *  - 真值:只有主判据按给定率比变化,C1 / C2 / C3 / 工具调用数两组相同;C6 两组完整率相同,取值由调用方给(历史里没有分组账,估不出)。
 *  - 每组会话数 = min(`RSI_MAX_SESSIONS_PER_ARM`, ⌊每日资格会话数 × `RSI_MAX_CANARY_DAYS` / 2⌋);它同时是模拟里的「到上限」。
 *    `SimConfig.maxPerArm` 同时是变差序贯信息时间的分母,所以每组会话数 < 120 时信息时间偏大(R21-7.4 的分母是 120)、变差边界偏松,
 *    功效只会低估;解耦要改块 d 的接缝。
 *  - 层 = agent × 项目,按历史占比分配每组会话数(最大余数法);各层同一套发生率。
 *  - 常见聚类 = 每会话事件率 ≥ 门槛的聚类里,按预期对照事件数(率 × 每组会话数)排前 N;`overlaps_preset` 另排一组单列,不计入通道可用性。
 *  - 历史不足(跨度 < `RSI_CALIB_MIN_HISTORY_DAYS` 或聚类资格会话 < `RSI_CALIB_MIN_CLUSTER_SESSIONS`)→ `insufficient_history`,不外推。
 */
import { createHash } from 'node:crypto';
import {
  RSI_CALIB_BOUND_CAPS,
  RSI_CALIB_COMMON_CLUSTER_MIN_RATE,
  RSI_CALIB_COMMON_CLUSTER_TOP,
  RSI_CALIB_MIN_CLUSTER_SESSIONS,
  RSI_CALIB_MIN_HISTORY_DAYS,
  RSI_CALIB_MIN_POWERED_CLUSTERS,
  RSI_CALIB_POWER_REFERENCE,
  RSI_CALIB_POWER_TARGET,
  RSI_CALIB_REPS,
  RSI_CALIB_SEED_NAMESPACE,
  RSI_MAX_CANARY_DAYS,
  RSI_MAX_SESSIONS_PER_ARM,
  RSI_RR_BETTER_UPPER,
} from '../../contracts/rsi.js';
import { checkedUnit, seededRandom, type AnalysisRandom } from '../analysis/rng.js';
import { cellOf } from '../analysis/stats.js';
import { buildStrata } from '../analysis/strata.js';
import type { Arm, Unit } from '../analysis/types.js';
import { generateSessions, type GenSpec, type GenStratum } from './generate.js';
import {
  eligibleSessions,
  estimateRate,
  historyClusters,
  sampleRows,
  type HistoryCluster,
  type RateEstimate,
  type SampleRow,
} from './history-clusters.js';
import type { SimHistory } from './history-port.js';
import { gridValue, nearestIndex } from './grid.js';
import { constructInterval } from './interval.js';
import { resampleSessions } from './resample.js';
import { DEFAULT_SIM_CONFIG, protectiveFailures, simDecide, type SimConfig } from './sim-decide.js';
import type { SimSession } from './sim-types.js';

// --- 检出率(与无效果模拟的误生效率是同一个量:率比 = 1 时即误生效率) ---

export interface DetectionInput {
  spec: GenSpec;
  seed: string;
  reps: number;
  /** 每个 treat 会话的注入字节数;`null` = 取不到(恒不生效) */
  c4Bytes: number | null;
  /** C2(重试链)有观测的会话比例,缺省 1;其余会话记「未测」(`null`),不是 0 */
  retryMeasured?: number;
  config?: Partial<SimConfig>;
}

export interface DetectionResult {
  reps: number;
  adopted: number;
  harmed: number;
  /** adopted / reps */
  rate: number;
}

function checkReps(reps: number): void {
  if (!Number.isSafeInteger(reps) || reps < 1) throw new RangeError('power: reps 须为正整数');
}

function maskRetry(sessions: SimSession[], measured: number, random: AnalysisRandom): SimSession[] {
  if (measured === 1) return sessions;
  const stream = random.stream('power:retry-measured');
  return sessions.map((s) =>
    // MUTATION-ANCHOR: power_unmeasured_as_zero
    checkedUnit(stream) < measured ? s : { ...s, retry_chain_max: null },
  );
}

/** 给定生成参数 → 跑 `reps` 次 `simDecide` → 生效比例。第 i 次的种子 = `<seed>:rep:<i>`,同输入逐比特一致 */
export function detectionRate(input: DetectionInput): DetectionResult {
  checkReps(input.reps);
  const measured = input.retryMeasured ?? 1;
  if (!(measured >= 0 && measured <= 1)) throw new RangeError('power: retryMeasured 须在 [0, 1]');
  let adopted = 0;
  let harmed = 0;
  for (let i = 0; i < input.reps; i++) {
    const random = seededRandom(`${input.seed}:rep:${i}`);
    const d = simDecide({
      sessions: maskRetry(generateSessions(input.spec, random), measured, random),
      random,
      c4Bytes: input.c4Bytes,
      ...(input.config === undefined ? {} : { config: input.config }),
    });
    if (d.outcome === 'adopt') adopted += 1;
    else if (d.outcome === 'harm') harmed += 1;
  }
  return { reps: input.reps, adopted, harmed, rate: adopted / input.reps };
}

/** 场景种子(R21-25.6):命名空间 + 场景名 + 分片序号经固定哈希派生 */
export function scenarioSeed(scenario: string, shard = 0): string {
  const h = createHash('sha256')
    .update(`${RSI_CALIB_SEED_NAMESPACE}\u0000${scenario}\u0000${shard}`, 'utf8')
    .digest('hex');
  return `${RSI_CALIB_SEED_NAMESPACE}:${h.slice(0, 16)}`;
}

// --- MDE ---

/** 粗扫的率比档(百分之一),从最弱效应到最强 */
const RR_LADDER = [99, 90, 80, 70, 60, 50, 40, 30, 20, 10, 1] as const;

/**
 * 功效 ≥ `target` 的最大率比(网格 0.01 – 0.99)。功效**不保证**单调:效应极强时处理组可能零事件,区间不可判,功效反而下降;
 * 有限次模拟也有噪声。所以从最弱效应往强处按档找第一个达标档,再从它上一档往下逐格找最大的达标点。
 * 返回值一定是实测达标的点;比它更弱的一侧若有窄于一档、且整段落在两个不达标档之间的达标区间会漏掉——只会偏保守(要求更强的效应),不会高估灵敏度。
 */
export function searchMde(powerAt: (rr: number) => number, target: number): number | null {
  if (!(target > 0 && target <= 1)) throw new RangeError('power: target 须在 (0, 1] 内');
  // MUTATION-ANCHOR: power_target_inverted
  const meets = (k: number): boolean => powerAt(k / 100) >= target;
  const rung = RR_LADDER.findIndex((k) => meets(k));
  if (rung < 0) return null;
  const found = RR_LADDER[rung] as number;
  if (rung > 0)
    for (let k = (RR_LADDER[rung - 1] as number) - 1; k > found; k--) if (meets(k)) return k / 100;
  return found / 100;
}

/** 按历史层占比分配每组会话数(最大余数法;并列按层键升序) */
export function allocateStrata(rows: readonly SampleRow[], perArm: number): GenStratum[] {
  const count = new Map<string, { agent: SampleRow['agent']; project: string; n: number }>();
  for (const r of rows) {
    const key = JSON.stringify([r.agent, r.project]);
    const c = count.get(key);
    if (c === undefined) count.set(key, { agent: r.agent, project: r.project, n: 1 });
    else c.n += 1;
  }
  const cells = [...count.keys()].sort().map((key) => {
    const c = count.get(key) as { agent: SampleRow['agent']; project: string; n: number };
    const exact = (perArm * c.n) / rows.length;
    return { ...c, take: Math.floor(exact), rest: exact - Math.floor(exact) };
  });
  let left = cells.length === 0 ? 0 : perArm - cells.reduce((a, c) => a + c.take, 0);
  for (const c of [...cells].sort((a, b) => b.rest - a.rest)) {
    if (left <= 0) break;
    c.take += 1;
    left -= 1;
  }
  return cells.map((c) => ({
    agent: c.agent,
    project: c.project,
    n_treat: c.take,
    n_control: c.take,
  }));
}

export interface ClusterProfile {
  strata: readonly GenStratum[];
  primary: RateEstimate;
  c1: RateEstimate;
  c3: RateEstimate;
  retry_chain: RateEstimate;
  /** 重试链有观测的历史会话比例 */
  retry_measured: number;
  tool_calls: RateEstimate;
}

export function profileOf(rows: readonly SampleRow[], perArm: number): ClusterProfile {
  const retry = rows.flatMap((r) => (r.retry_chain_max === null ? [] : [r.retry_chain_max]));
  return {
    strata: allocateStrata(rows, perArm),
    primary: estimateRate(rows.map((r) => r.primary)),
    c1: estimateRate(rows.map((r) => r.c1)),
    c3: estimateRate(rows.map((r) => r.c3)),
    retry_chain: estimateRate(retry),
    retry_measured: rows.length === 0 ? 0 : retry.length / rows.length,
    tool_calls: estimateRate(rows.map((r) => r.tool_calls)),
  };
}

/** 画像 + 主判据真率比 → 生成规格(保护指标真值 = 无效果) */
export function specFor(p: ClusterProfile, rr: number, c6Complete: number): GenSpec {
  const same = (e: RateEstimate) => ({
    control_rate: e.rate,
    rate_ratio: 1,
    dispersion: e.dispersion,
  });
  return {
    strata: p.strata,
    primary: { ...same(p.primary), rate_ratio: rr },
    c1: same(p.c1),
    c3: same(p.c3),
    retry_chain: same(p.retry_chain),
    tool_calls: same(p.tool_calls),
    c6: { control_complete: c6Complete, treat_complete: c6Complete },
  };
}

export interface PowerOptions {
  /** 历史里估不出的量:必须显式给(没有缺省) */
  assumptions: { c4Bytes: number | null; c6Complete: number };
  /** 缺省 `RSI_CALIB_REPS` */
  reps?: number;
  /** 缺省按场景名派生 */
  seed?: string;
  /** 模拟接缝(见 `SimConfig`);缺省全取契约常量 */
  config?: Partial<SimConfig>;
}

export interface MdeResult {
  mde_rr: number | null;
  power_at_target_rr: number;
  reference: ReadonlyArray<{ target: number; mde_rr: number | null }>;
}

/** 一个画像在 `perArm` 个每组会话下的 MDE 与 0.7 处功效;同一率比只模拟一次 */
export function clusterMde(
  profile: ClusterProfile,
  perArm: number,
  seed: string,
  opts: PowerOptions,
): MdeResult {
  const reps = opts.reps ?? RSI_CALIB_REPS;
  checkReps(reps);
  const cache = new Map<number, number>();
  const powerAt = (rr: number): number => {
    let p = cache.get(rr);
    if (p === undefined) {
      p =
        perArm < 1
          ? 0
          : detectionRate({
              spec: specFor(profile, rr, opts.assumptions.c6Complete),
              seed,
              reps,
              c4Bytes: opts.assumptions.c4Bytes,
              retryMeasured: profile.retry_measured,
              config: { ...opts.config, maxPerArm: perArm },
            }).rate;
      cache.set(rr, p);
    }
    return p;
  };
  return {
    mde_rr: searchMde(powerAt, RSI_CALIB_POWER_TARGET),
    power_at_target_rr: powerAt(RSI_RR_BETTER_UPPER),
    reference: RSI_CALIB_POWER_REFERENCE.map((target) => ({
      target,
      mde_rr: searchMde(powerAt, target),
    })),
  };
}

/** 上限内每组能攒到的会话数:两组平分 90 天的流量,且不超过每组上限 */
export function armCapacity(sessions: number, spanDays: number): number {
  if (spanDays < 1) return 0;
  const reachable = Math.floor((sessions * RSI_MAX_CANARY_DAYS) / spanDays / 2);
  // MUTATION-ANCHOR: power_cap_not_applied
  return Math.min(RSI_MAX_SESSIONS_PER_ARM, reachable);
}

export const historySufficient = (sessions: number, spanDays: number): boolean =>
  // MUTATION-ANCHOR: power_history_floor_ignored
  spanDays >= RSI_CALIB_MIN_HISTORY_DAYS && sessions >= RSI_CALIB_MIN_CLUSTER_SESSIONS;

// --- 非劣效界限可达性(真值 = 1) ---

export type NiMetric = 'c1' | 'c2' | 'c3';
export interface NiResult {
  target_bound: number;
  power_at_rr_one: number;
  calibrated_bound: number | null;
  usable: boolean;
}

const NI_BOUND_KEY = { c1: 'c1_rr', c2: 'c2_gmr', c3: 'c3_rr' } as const;

/** 重抽样出的一次试验里,三项指标的双侧 95% 区间上界(`null` = 不可判 / unbounded / C3 事件不足) */
function niUppers(
  sessions: readonly SimSession[],
  seed: string,
  cfg: SimConfig,
): Record<NiMetric, number | null> {
  const random = seededRandom(seed);
  const units = (pick: (s: SimSession) => number | null): Unit[] =>
    sessions.flatMap((s) => {
      const v = pick(s);
      return v === null ? [] : [{ agent: s.agent, project: s.project, arm: s.arm, v }];
    });
  const upper = (metric: NiMetric, u: Unit[]): number | null => {
    const r = constructInterval(u, metric, random, {
      alpha: 2 * cfg.alphaLook,
      permutations: cfg.permutations,
    });
    return r.status === 'undecidable' ? null : r.upper;
  };
  const c3 = units((s) => s.c3);
  const c3Events = buildStrata(c3)
    .strata.map(cellOf)
    .reduce((a, c) => a + c.s0, 0);
  return {
    c1: upper(
      'c1',
      units((s) => s.c1),
    ),
    c2: upper(
      'c2',
      units((s) => (s.retry_chain_max === null ? null : Math.log1p(s.retry_chain_max))),
    ),
    c3: c3Events < cfg.minControlEventsC3 ? null : upper('c3', c3),
  };
}

/** 一组区间上界 + 目标界限 → 可达性与校准界限(判定复用 `protectiveFailures`:上界严格小于界限) */
export function niResult(
  metric: NiMetric,
  uppers: ReadonlyArray<number | null>,
  cfg: SimConfig = DEFAULT_SIM_CONFIG,
): NiResult {
  const key = NI_BOUND_KEY[metric];
  const target = cfg.bounds[key];
  const reach = (bound: number): number => {
    const bounds = { ...cfg.bounds, [key]: bound };
    const passed = uppers.filter((upper) => {
      const b = upper === null ? null : { lower: null, upper };
      const failures = protectiveFailures(
        { c1: b, c2: b, c3: b, c6: null, control_c3_events: cfg.minControlEventsC3 },
        { ...cfg, bounds },
      );
      return !failures.some((f) => f.startsWith(`${metric}_`));
    }).length;
    return uppers.length === 0 ? 0 : passed / uppers.length;
  };
  const power = reach(target);
  let calibrated: number | null = target;
  if (power < RSI_CALIB_POWER_TARGET) {
    // 要过 ⌈目标 × 次数⌉ 个试验,界限须严格大于该次序统计量;上界落在区间网格上,即它的下一个网格点
    // (有限的上界不在网格边缘,下一格一定存在)
    const finite = uppers.filter((u): u is number => u !== null).sort((a, b) => a - b);
    const u = finite[Math.ceil(RSI_CALIB_POWER_TARGET * uppers.length - 1e-9) - 1];
    const next = u === undefined ? null : gridValue(metric, nearestIndex(metric, u) + 1);
    calibrated = next !== null && reach(next) >= RSI_CALIB_POWER_TARGET ? next : null;
  }
  return {
    target_bound: target,
    power_at_rr_one: power,
    calibrated_bound: calibrated,
    // MUTATION-ANCHOR: power_bound_cap_ignored
    usable: calibrated !== null && calibrated <= RSI_CALIB_BOUND_CAPS[key],
  };
}

/** 全部历史会话做会话级重抽样(两组同一池 = 真值 1),每组 `perArm` 个 */
function noninferiority(
  rows: readonly SampleRow[],
  perArm: number,
  seed: string,
  reps: number,
  cfg: SimConfig,
): Record<NiMetric, NiResult> {
  const asSession = (r: SampleRow, arm: Arm): SimSession => ({ ...r, arm, complete: null });
  const pool = rows.flatMap((r) => [asSession(r, 'treat'), asSession(r, 'control')]);
  const strata = allocateStrata(rows, perArm);
  const uppers: Record<NiMetric, Array<number | null>> = { c1: [], c2: [], c3: [] };
  for (let i = 0; i < reps; i++) {
    const drawn = resampleSessions(pool, seededRandom(`${seed}:rep:${i}`));
    const picked: SimSession[] = [];
    // 池内各位置独立同分布,取每层每组的前 n 个即可(perArm ≤ 历史会话数,分配量不超过层内人数)
    for (const st of strata)
      for (const arm of ['treat', 'control'] as const)
        picked.push(
          ...drawn
            .filter((s) => s.agent === st.agent && s.project === st.project && s.arm === arm)
            .slice(0, arm === 'treat' ? st.n_treat : st.n_control),
        );
    const u = niUppers(picked, `${seed}:rep:${i}`, cfg);
    for (const m of ['c1', 'c2', 'c3'] as const) uppers[m].push(u[m]);
  }
  return {
    c1: niResult('c1', uppers.c1, cfg),
    c2: niResult('c2', uppers.c2, cfg),
    c3: niResult('c3', uppers.c3, cfg),
  };
}

// --- 整个研究 ---

export interface ClusterPower {
  cluster: string;
  overlaps_preset: boolean;
  status: 'ok' | 'insufficient_history';
  /** 该聚类资格成立的历史会话数 */
  history_sessions: number;
  /** 上限内每组会话数(模拟所用) */
  arm_sessions: number;
  control_rate: number;
  dispersion: number;
  expected_control_events: number;
  mde_rr: number | null;
  power_at_target_rr: number | null;
  reference: ReadonlyArray<{ target: number; mde_rr: number | null }>;
}

export interface PowerStudy {
  seed: string;
  reps: number;
  history_days: number;
  history_sessions: number;
  /** 常见聚类(`overlaps_preset` 的在后,单列) */
  clusters: readonly ClusterPower[];
  /** 历史不足 = `null` */
  noninferiority: Record<NiMetric, NiResult> | null;
  /** 非重叠的常见聚类里,0.7 处功效达标的个数够不够(还须标签可用等其它判据) */
  channel_usable: boolean;
}

interface Candidate extends HistoryCluster {
  rows: SampleRow[];
  arm: number;
  primary: RateEstimate;
}

const expected = (c: Candidate): number => c.primary.rate * c.arm;

function commonOf(all: readonly Candidate[], overlaps: boolean): Candidate[] {
  return all
    .filter(
      (c) => c.overlaps_preset === overlaps && c.primary.rate >= RSI_CALIB_COMMON_CLUSTER_MIN_RATE,
    )
    .sort((a, b) => expected(b) - expected(a) || (a.cluster < b.cluster ? -1 : 1))
    .slice(0, RSI_CALIB_COMMON_CLUSTER_TOP);
}

export function powerStudy(history: SimHistory, opts: PowerOptions): PowerStudy {
  const { c4Bytes, c6Complete } = opts.assumptions;
  if (c4Bytes !== null && !(Number.isFinite(c4Bytes) && c4Bytes >= 0))
    throw new RangeError('power: c4Bytes 须为非负有限数或 null');
  if (!(c6Complete >= 0 && c6Complete <= 1)) throw new RangeError('power: c6Complete 须在 [0, 1]');
  const reps = opts.reps ?? RSI_CALIB_REPS;
  checkReps(reps);
  const seed = opts.seed ?? scenarioSeed('power');
  const cfg: SimConfig = {
    ...DEFAULT_SIM_CONFIG,
    ...opts.config,
    bounds: { ...DEFAULT_SIM_CONFIG.bounds, ...opts.config?.bounds },
  };

  const candidates: Candidate[] = historyClusters(history).map((c) => {
    const rows = sampleRows(eligibleSessions(history, c.signature), c.signature);
    return {
      ...c,
      rows,
      arm: armCapacity(rows.length, history.spanDays),
      primary: estimateRate(rows.map((r) => r.primary)),
    };
  });

  const clusters = [...commonOf(candidates, false), ...commonOf(candidates, true)].map(
    (c): ClusterPower => {
      const ok = historySufficient(c.rows.length, history.spanDays);
      const m = ok
        ? clusterMde(profileOf(c.rows, c.arm), c.arm, `${seed}:${c.cluster}`, { ...opts, reps })
        : null;
      return {
        cluster: c.cluster,
        overlaps_preset: c.overlaps_preset,
        status: ok ? 'ok' : 'insufficient_history',
        history_sessions: c.rows.length,
        arm_sessions: c.arm,
        control_rate: c.primary.rate,
        dispersion: c.primary.dispersion,
        expected_control_events: expected(c),
        mde_rr: m?.mde_rr ?? null,
        power_at_target_rr: m?.power_at_target_rr ?? null,
        reference: m?.reference ?? [],
      };
    },
  );

  const all = sampleRows(history.sessions);
  const allArm = armCapacity(all.length, history.spanDays);
  const powered = clusters.filter(
    (c) =>
      !c.overlaps_preset &&
      c.power_at_target_rr !== null &&
      c.power_at_target_rr >= RSI_CALIB_POWER_TARGET,
  );
  return {
    seed,
    reps,
    history_days: history.spanDays,
    history_sessions: all.length,
    clusters,
    noninferiority:
      historySufficient(all.length, history.spanDays) && allArm >= 1
        ? noninferiority(all, allArm, `${seed}:noninferiority`, reps, cfg)
        : null,
    channel_usable: powered.length >= RSI_CALIB_MIN_POWERED_CLUSTERS,
  };
}
