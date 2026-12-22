/**
 * V1.5 块 d:合成会话生成器(docs/contracts.md R21-25.6 / R21-7.11)。V1.5 校准用,**不接任何判定**;不得被生产闭包引用。
 *
 * 计数用伽马–泊松(负二项)混合:均值 μ、离散度 φ ≥ 0,方差 = μ + φ·μ²(φ = 0 退化为泊松);伽马的形状 1/φ、尺度 φ·μ。
 * 随机源经 {@link AnalysisRandom} 注入(同种子同规格逐比特一致;种子由调用方写进自己的结果),每个指标一条独立的随机流;会话顺序 = 各层按人数展开后的 Fisher–Yates 洗牌(时间顺序)。
 * 简化(见 sim-types 的 SIM_MODEL_BOUNDARIES 注):各指标相互独立;每个会话一条 C6 账行。
 */
import { checkedUnit, type AnalysisRandom, type UnitStream } from '../analysis/rng.js';
import type { AnalysisAgent, Arm } from '../analysis/types.js';
import type { SimSession } from './sim-types.js';

/** 一个计数指标:对照组均值、处理 / 对照率比、离散度 */
export interface RateSpec {
  control_rate: number;
  rate_ratio: number;
  dispersion: number;
}

export interface GenStratum {
  agent: AnalysisAgent;
  project: string;
  n_treat: number;
  n_control: number;
}

export interface GenSpec {
  strata: readonly GenStratum[];
  primary: RateSpec;
  c1: RateSpec;
  c3: RateSpec;
  retry_chain: RateSpec;
  tool_calls: RateSpec;
  /** C6:各组关联完整的概率 */
  c6: { control_complete: number; treat_complete: number };
}

const MAX_DIRECT_POISSON = 30;
/**
 * 参数域上限(防 Infinity / 次正规数让伽马采样死循环)。`MAX_MEAN` 同时约束 μ 与**伽马混合后的泊松均值**:
 * {@link poisson} 的耗时是 O(均值),最坏一次抽样约 1e6 次取随机数、递归深度约 16;超界抛错,不截断。
 */
const MAX_MEAN = 1e6;
const MIN_DISPERSION = 1e-9;
const MAX_DISPERSION = 1e6;

function unit(s: UnitStream): number {
  return checkedUnit(s);
}

/** 标准正态(Box–Muller;u1 取 1 − U 以避开 0) */
function normal(s: UnitStream): number {
  const u1 = 1 - unit(s);
  const u2 = unit(s);
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/** Gamma(shape, 1):Marsaglia–Tsang;shape < 1 用 G(k) = G(k+1)·U^(1/k) */
function gammaUnit(shape: number, s: UnitStream): number {
  if (shape < 1) return gammaUnit(shape + 1, s) * Math.pow(1 - unit(s), 1 / shape);
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    const x = normal(s);
    const v = (1 + c * x) ** 3;
    if (v <= 0) continue;
    const u = 1 - unit(s);
    if (Math.log(u) < 0.5 * x * x + d - d * v + d * Math.log(v)) return d * v;
  }
}

/** 泊松:均值 ≤ 30 用 Knuth;更大的均值按「泊松之和」对半拆(精确) */
function poisson(mean: number, s: UnitStream): number {
  if (mean <= 0) return 0;
  if (mean > MAX_DIRECT_POISSON) return poisson(mean / 2, s) + poisson(mean / 2, s);
  const limit = Math.exp(-mean);
  let k = 0;
  let p = 1;
  for (;;) {
    p *= unit(s);
    if (p <= limit) return k;
    k += 1;
  }
}

/** 一个负二项计数(均值 mu,离散度 dispersion:方差 = mu + dispersion·mu²);混合后的泊松均值超过 1e6 抛 `RangeError` */
export function sampleCount(mu: number, dispersion: number, s: UnitStream): number {
  if (!(Number.isFinite(mu) && mu >= 0 && mu <= MAX_MEAN))
    throw new RangeError('sampleCount: 均值须在 [0, 1e6] 内');
  if (!(
    Number.isFinite(dispersion) &&
    (dispersion === 0 || (dispersion >= MIN_DISPERSION && dispersion <= MAX_DISPERSION))
  ))
    throw new RangeError('sampleCount: 离散度须为 0 或在 [1e-9, 1e6] 内');
  if (mu === 0) return 0;
  // MUTATION-ANCHOR: sim_generate_dispersion_ignored
  if (dispersion === 0) return poisson(mu, s);
  const shape = 1 / dispersion;
  const lambda = mu * (gammaUnit(shape, s) / shape);
  // MUTATION-ANCHOR: sim_generate_lambda_unbounded
  if (!(lambda <= MAX_MEAN)) throw new RangeError('sampleCount: 伽马混合后的泊松均值超出 1e6');
  return poisson(lambda, s);
}

function checkRate(name: string, r: RateSpec): void {
  if (!(Number.isFinite(r.control_rate) && r.control_rate >= 0))
    throw new RangeError(`generate: ${name}.control_rate 须为非负有限数`);
  if (!(Number.isFinite(r.rate_ratio) && r.rate_ratio >= 0))
    throw new RangeError(`generate: ${name}.rate_ratio 须为非负有限数`);
  // 均值与离散度的域由 sampleCount 在抽样时校验(同一份规则);这里只挡 NaN / 负数,保持报错信息指向字段
  if (!(Number.isFinite(r.dispersion) && r.dispersion >= 0))
    throw new RangeError(`generate: ${name}.dispersion 须为非负有限数`);
}

function checkSpec(spec: GenSpec): void {
  for (const st of spec.strata) {
    if (!Number.isSafeInteger(st.n_treat) || st.n_treat < 0)
      throw new RangeError('generate: n_treat 须为非负整数');
    if (!Number.isSafeInteger(st.n_control) || st.n_control < 0)
      throw new RangeError('generate: n_control 须为非负整数');
  }
  checkRate('primary', spec.primary);
  checkRate('c1', spec.c1);
  checkRate('c3', spec.c3);
  checkRate('retry_chain', spec.retry_chain);
  checkRate('tool_calls', spec.tool_calls);
  for (const p of [spec.c6.control_complete, spec.c6.treat_complete])
    if (!(p >= 0 && p <= 1)) throw new RangeError('generate: C6 完整概率须在 [0, 1] 内');
}

/**
 * 生成一组会话(时间顺序)。每层的两组人数恰为 `n_treat` / `n_control`;同种子同规格逐比特相同。
 * `label` 区分同一种子下的多次生成(随机流 = `<label>:<指标>`)。
 */
export function generateSessions(
  spec: GenSpec,
  random: AnalysisRandom,
  label = 'gen',
): SimSession[] {
  checkSpec(spec);
  const slots: Array<{ agent: AnalysisAgent; project: string; arm: Arm }> = [];
  for (const st of spec.strata) {
    for (let i = 0; i < st.n_treat; i++)
      slots.push({ agent: st.agent, project: st.project, arm: 'treat' });
    for (let i = 0; i < st.n_control; i++)
      slots.push({ agent: st.agent, project: st.project, arm: 'control' });
  }
  const order = random.stream(`${label}:order`);
  for (let i = slots.length - 1; i > 0; i--) {
    const j = Math.min(i, Math.floor(unit(order) * (i + 1)));
    const tmp = slots[i] as (typeof slots)[number];
    slots[i] = slots[j] as (typeof slots)[number];
    slots[j] = tmp;
  }
  const streams = {
    primary: random.stream(`${label}:primary`),
    c1: random.stream(`${label}:c1`),
    c3: random.stream(`${label}:c3`),
    retry: random.stream(`${label}:retry_chain`),
    tools: random.stream(`${label}:tool_calls`),
    c6: random.stream(`${label}:c6`),
  };
  const draw = (r: RateSpec, arm: Arm, s: UnitStream): number =>
    sampleCount(arm === 'treat' ? r.control_rate * r.rate_ratio : r.control_rate, r.dispersion, s);
  return slots.map((slot) => ({
    ...slot,
    primary: draw(spec.primary, slot.arm, streams.primary),
    c1: draw(spec.c1, slot.arm, streams.c1),
    c3: draw(spec.c3, slot.arm, streams.c3),
    retry_chain_max: draw(spec.retry_chain, slot.arm, streams.retry),
    tool_calls: draw(spec.tool_calls, slot.arm, streams.tools),
    complete:
      unit(streams.c6) < (slot.arm === 'treat' ? spec.c6.treat_complete : spec.c6.control_complete),
  }));
}
