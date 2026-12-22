/**
 * V1.5 块 e:无效果模拟(docs/contracts.md R21-7.12、R21-25.6、R21-25.7)。V1.5 校准用,**不接任何判定**;不得被生产闭包引用。
 *
 * 判定一律是块 d 的 `simDecide`,数据一律来自块 d 的生成器 / 重抽样器;本文件只做「场景构造 → 逐候选重复 → 计数与上界」。
 *  - {@link estimateAdoptRate} 是「判生效比例」的唯一实现:无效果场景下它是误生效率,有效果场景下它是检出率(块 f 直接调用同一个函数)。
 *  - 场景:严格无效果(全部率比 = 1、C6 两组相同);隐性损害(C1 与 C3 的率比同时取网格值 `rr`,R21-25.7 ②)。C4 成本经 `c4Bytes` 传入。
 *  - `background_fp` 换段(R21-7.7):按时间顺序切段,每段独立调一次 `simDecide`(查看与序贯从 t = 0 重新计);某段生效 / 变差即终止,某段到上限仍未生效即终止,
 *    否则进下一段(之前段不并入)。
 *  - 缺失模型只留接口({@link MissingnessModel}),由块 g 接入。
 * 模型边界:不模拟 90 天日历上限;每个候选的两组人数按生成规格固定(不模拟 0.5 概率分组的人数波动)。
 */
import { createHash } from 'node:crypto';

import {
  RSI_CALIB_CP_CONFIDENCE,
  RSI_CALIB_FALSE_ADOPT_BATCH,
  RSI_CALIB_HIDDEN_HARM_GRID,
  RSI_CALIB_SEED_NAMESPACE,
} from '../../contracts/rsi.js';
import { checkedUnit, seededRandom, type AnalysisRandom } from '../analysis/rng.js';
import { generateSessions, type GenSpec } from './generate.js';
import { resampleSessions } from './resample.js';
import { simDecide, type SimConfig, type SimDecision } from './sim-decide.js';
import type { SimSession } from './sim-types.js';

/** 一个候选的会话(时间顺序)从哪里来;`rep` = 候选序号(分片时是全局序号) */
export type SimSessionSource = (random: AnalysisRandom, rep: number) => readonly SimSession[];
/** 缺失模型(块 g 接入):把生成好的会话改成带缺失的会话。实现只许用传入的随机源 */
export type MissingnessModel = (
  sessions: readonly SimSession[],
  random: AnalysisRandom,
) => readonly SimSession[];

export const generatedSource =
  (spec: GenSpec): SimSessionSource =>
  (random) =>
    generateSessions(spec, random, 'gen');

export const resampledSource =
  (sessions: readonly SimSession[]): SimSessionSource =>
  (random) =>
    resampleSessions(sessions, random);

/** 场景分片种子(R21-25.6:命名空间 + 场景名 + 分片序号经固定哈希派生) */
export function calibSeed(scenario: string, shard: number): string {
  if (!Number.isSafeInteger(shard) || shard < 0)
    throw new RangeError('calibSeed: shard 须为非负整数');
  const h = createHash('sha256')
    .update(`${RSI_CALIB_SEED_NAMESPACE}\u0000${scenario}\u0000${shard}`, 'utf8')
    .digest('hex');
  return `${RSI_CALIB_SEED_NAMESPACE}:${h.slice(0, 16)}`;
}

/**
 * 「无关文本」的生成规格:丢掉 `base` 里的一切处理效应(率比全置 1、C6 两组相同),只保留层结构、对照组发生率与离散度;
 * 再按 `harmRr` 给 C1、C3 同时加隐性损害(= 1 即严格无效果)。
 */
export function nullSpec(base: GenSpec, harmRr = 1): GenSpec {
  if (!(Number.isFinite(harmRr) && harmRr >= 0))
    throw new RangeError('nullSpec: harmRr 须为非负有限数');
  // MUTATION-ANCHOR: null_sim_labels_effect_as_null
  const flat = (r: GenSpec['primary'], rr: number) => ({ ...r, rate_ratio: rr });
  return {
    strata: base.strata,
    primary: flat(base.primary, 1),
    c1: flat(base.c1, harmRr),
    c3: flat(base.c3, harmRr),
    retry_chain: flat(base.retry_chain, 1),
    tool_calls: flat(base.tool_calls, 1),
    c6: { control_complete: base.c6.control_complete, treat_complete: base.c6.control_complete },
  };
}

/** 单侧 Clopper–Pearson 上界:使 P(X ≤ k | n, p) = 1 − confidence 的 p(k = n 时为 1) */
export function clopperPearsonUpper(
  k: number,
  n: number,
  confidence: number = RSI_CALIB_CP_CONFIDENCE,
): number {
  if (!(Number.isSafeInteger(n) && n >= 1 && Number.isSafeInteger(k) && k >= 0 && k <= n))
    throw new RangeError('clopperPearsonUpper: 须 0 ≤ k ≤ n 且 n ≥ 1');
  if (!(confidence > 0 && confidence < 1))
    throw new RangeError('clopperPearsonUpper: confidence 须在 (0, 1) 内');
  if (k === n) return 1;
  const logChoose: number[] = [0];
  for (let i = 1; i <= k; i++)
    logChoose.push((logChoose[i - 1] as number) + Math.log((n - i + 1) / i));
  const cdf = (p: number): number => {
    const lp = Math.log(p);
    const lq = Math.log1p(-p);
    let s = 0;
    for (let i = 0; i <= k; i++) s += Math.exp((logChoose[i] as number) + i * lp + (n - i) * lq);
    return s;
  };
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (cdf(mid) > 1 - confidence) lo = mid;
    else hi = mid;
  }
  return hi;
}

export interface CandidateInput {
  sessions: readonly SimSession[];
  random: AnalysisRandom;
  c4Bytes: number | null;
  config?: Partial<SimConfig>;
  /** 各背景段的长度(时间顺序);最后一段之后的会话并入一个尾段。缺省 = 不分段 */
  segmentLengths?: readonly number[];
}

export interface CandidateResult {
  outcome: SimDecision['outcome'];
  /** 终止时所在的段(从 0 起) */
  segment: number;
  /** 终止那一段的决定 */
  decision: SimDecision;
  /** 生效时:从头数到生效那次查看的会话数;否则 = 会话总数 */
  sessions_used: number;
}

function derived(random: AnalysisRandom, tag: string): AnalysisRandom {
  return { seed: `${random.seed}:${tag}`, stream: (l) => random.stream(`${tag}:${l}`) };
}

function segmentsOf(
  sessions: readonly SimSession[],
  lengths: readonly number[] | undefined,
): Array<{ start: number; part: readonly SimSession[] }> {
  const out: Array<{ start: number; part: readonly SimSession[] }> = [];
  let start = 0;
  for (const len of lengths ?? []) {
    if (!Number.isSafeInteger(len) || len < 1)
      throw new RangeError('evaluateCandidate: 段长须为正整数');
    if (start >= sessions.length) break;
    out.push({ start, part: sessions.slice(start, start + len) });
    start += len;
  }
  if (start < sessions.length || out.length === 0) out.push({ start, part: sessions.slice(start) });
  return out;
}

/** 一个候选走完注入阶段:逐段调 `simDecide`(只有一段时与直接调用逐位相同) */
export function evaluateCandidate(input: CandidateInput): CandidateResult {
  const segments = segmentsOf(input.sessions, input.segmentLengths);
  let last: CandidateResult | undefined;
  for (const [i, seg] of segments.entries()) {
    const decision = simDecide({
      sessions: seg.part,
      // 按段序号取流(不按总段数):后面有没有别的段,不改变本段的判定
      random: i === 0 ? input.random : derived(input.random, `seg-${i}`),
      c4Bytes: input.c4Bytes,
      ...(input.config === undefined ? {} : { config: input.config }),
    });
    const used =
      decision.outcome === 'adopt'
        ? seg.start + (decision.look_trace.at(-1)?.n ?? seg.part.length)
        : input.sessions.length;
    last = { outcome: decision.outcome, segment: i, decision, sessions_used: used };
    if (decision.outcome !== 'no_adopt' || decision.cap_reached) break;
  }
  return last as CandidateResult;
}

export interface AdoptRateInput {
  source: SimSessionSource;
  seed: string;
  reps: number;
  /** 本分片第一个候选的全局序号(缺省 0);逐候选种子只由 (seed, 全局序号) 决定,分片拼起来与一次跑完逐位一致 */
  firstRep?: number;
  c4Bytes: number | null;
  config?: Partial<SimConfig>;
  missingness?: MissingnessModel;
  segmentLengths?: readonly number[];
}

export interface AdoptRateResult {
  seed: string;
  reps: number;
  first_rep: number;
  adopted: number;
  /** 被变差检验(含 C4)否决的候选数 */
  harmed: number;
  rate: number;
  /** 单侧 `RSI_CALIB_CP_CONFIDENCE` 上界 */
  cp_upper: number;
  /** 生效候选的全局序号(分组统计与复查用) */
  adopted_reps: readonly number[];
}

export function repRandom(seed: string, rep: number): AnalysisRandom {
  return seededRandom(`${seed}:rep:${rep}`);
}

/** 分片范围校验:`[firstRep, firstRep + reps)` 全部须为安全整数(否则循环序号不再前进) */
export function checkShard(caller: string, reps: number, first: number): void {
  if (!(Number.isSafeInteger(reps) && reps >= 1))
    throw new RangeError(`${caller}: reps 须为正整数`);
  if (!(Number.isSafeInteger(first) && first >= 0 && Number.isSafeInteger(first + reps)))
    throw new RangeError(`${caller}: firstRep 须为非负整数且 firstRep + reps 不越安全整数`);
}

export function estimateAdoptRate(input: AdoptRateInput): AdoptRateResult {
  const first = input.firstRep ?? 0;
  checkShard('estimateAdoptRate', input.reps, first);
  const adoptedReps: number[] = [];
  let harmed = 0;
  for (let rep = first; rep < first + input.reps; rep++) {
    const random = repRandom(input.seed, rep);
    const raw = input.source(random, rep);
    const sessions = input.missingness === undefined ? raw : input.missingness(raw, random);
    const r = evaluateCandidate({
      sessions,
      random,
      c4Bytes: input.c4Bytes,
      ...(input.config === undefined ? {} : { config: input.config }),
      ...(input.segmentLengths === undefined ? {} : { segmentLengths: input.segmentLengths }),
    });
    // MUTATION-ANCHOR: null_sim_always_reject
    if (r.outcome === 'adopt') adoptedReps.push(rep);
    else if (r.outcome === 'harm') harmed += 1;
  }
  const adopted = adoptedReps.length;
  return {
    seed: input.seed,
    reps: input.reps,
    first_rep: first,
    adopted,
    harmed,
    rate: adopted / input.reps,
    cp_upper: clopperPearsonUpper(adopted, input.reps),
    adopted_reps: adoptedReps,
  };
}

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

/**
 * 生成参数 → `reps` 次判定 → 生效比例(真率比 = 1 时即误生效率)。与块 f 的同名函数同签名同语义(第 i 次种子 `<seed>:rep:<i>`,
 * 同一条缺失随机流),合并时两份收成一份;本实现只是 {@link estimateAdoptRate} 的薄包装。
 */
export function detectionRate(input: DetectionInput): DetectionResult {
  const measured = input.retryMeasured ?? 1;
  if (!(measured >= 0 && measured <= 1))
    throw new RangeError('detectionRate: retryMeasured 须在 [0, 1]');
  const maskRetry: MissingnessModel = (sessions, random) => {
    const stream = random.stream('power:retry-measured');
    return sessions.map((s) =>
      checkedUnit(stream) < measured ? s : { ...s, retry_chain_max: null },
    );
  };
  const r = estimateAdoptRate({
    source: generatedSource(input.spec),
    seed: input.seed,
    reps: input.reps,
    c4Bytes: input.c4Bytes,
    ...(measured === 1 ? {} : { missingness: maskRetry }),
    ...(input.config === undefined ? {} : { config: input.config }),
  });
  return { reps: r.reps, adopted: r.adopted, harmed: r.harmed, rate: r.rate };
}

export interface BatchCounts {
  /** 完整批次数(不足一批的尾部不计) */
  batches: number;
  /** 误生效数超过上限的批次数 */
  over: number;
  max_in_batch: number;
}

/** 「每 `size` 个候选至多 `max` 个误生效」:同一批结果按候选序号分组(R21-25.6);没有完整批次时返回 `null` */
export function batchCounts(
  result: Pick<AdoptRateResult, 'reps' | 'first_rep' | 'adopted_reps'>,
  batch: { size: number; max: number } = RSI_CALIB_FALSE_ADOPT_BATCH,
): BatchCounts | null {
  if (!(Number.isSafeInteger(batch.size) && batch.size >= 1))
    throw new RangeError('batchCounts: size 须为正整数');
  if (!(Number.isSafeInteger(batch.max) && batch.max >= 0))
    throw new RangeError('batchCounts: max 须为非负整数');
  checkShard('batchCounts', result.reps, result.first_rep);
  const end = result.first_rep + result.reps;
  if (
    !result.adopted_reps.every(
      (r) => Number.isSafeInteger(r) && r >= result.first_rep && r < end,
    ) ||
    new Set(result.adopted_reps).size !== result.adopted_reps.length
  )
    throw new RangeError('batchCounts: adopted_reps 须为分片范围内互不相同的全局序号');
  const batches = Math.floor(result.reps / batch.size);
  if (batches === 0) return null;
  const counts = new Array<number>(batches).fill(0);
  for (const rep of result.adopted_reps) {
    const i = Math.floor((rep - result.first_rep) / batch.size);
    if (i < batches) counts[i] = (counts[i] as number) + 1;
  }
  return {
    batches,
    over: counts.filter((c) => c > batch.max).length,
    max_in_batch: counts.reduce((a, c) => Math.max(a, c), 0),
  };
}

export interface NullScenario {
  name: 'strict_null' | 'hidden_harm';
  /** C1 / C3 的率比(严格无效果 = 1) */
  rr: number;
}

/** 严格无效果只报参考;隐性损害网格各格等权(R21-25.7 ②) */
export const NULL_SCENARIOS: readonly NullScenario[] = Object.freeze([
  { name: 'strict_null', rr: 1 },
  ...RSI_CALIB_HIDDEN_HARM_GRID.map((rr) => ({ name: 'hidden_harm' as const, rr })),
]);

export const scenarioKey = (s: NullScenario): string => `${s.name}:${s.rr}`;
