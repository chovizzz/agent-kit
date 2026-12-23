/**
 * V1.5 块 d 的测试夹具:全部合成数据(只放参数与种子,由生成器当场生成)。不读 HOME、不读真实信号。
 */
import { seededRandom } from '../../../src/rsi/analysis/rng.js';
import { generateSessions, type GenSpec } from '../../../src/rsi/calib/generate.js';
import type { SimSession } from '../../../src/rsi/calib/sim-types.js';

/** 夹具置换次数:小值以便快速;各性质对任意置换次数成立 */
export const SIM_PERMS = 99;

/** 每组 120 会话(到上限),三个层;处理组全面优于对照组(所有指标都比对照好),工具调用降幅 10% */
export const EFFECTIVE_SPEC: GenSpec = {
  strata: [
    { agent: 'claude', project: 'p1', n_treat: 50, n_control: 50 },
    { agent: 'claude', project: 'p2', n_treat: 40, n_control: 40 },
    { agent: 'pi', project: 'p1', n_treat: 30, n_control: 30 },
  ],
  primary: { control_rate: 1.0, rate_ratio: 0.3, dispersion: 0.3 },
  c1: { control_rate: 1.0, rate_ratio: 0.5, dispersion: 0.3 },
  c3: { control_rate: 0.6, rate_ratio: 0.5, dispersion: 0.3 },
  retry_chain: { control_rate: 1.0, rate_ratio: 0.5, dispersion: 0.3 },
  tool_calls: { control_rate: 5, rate_ratio: 0.9, dispersion: 0.2 },
  c6: { control_complete: 0.9, treat_complete: 0.97 },
};

export function effectiveSessions(seed = 'sim-fixture:effective'): SimSession[] {
  return generateSessions(EFFECTIVE_SPEC, seededRandom(seed), 'gen');
}

/** 整列替换某个字段(其余不变) */
export function mapSessions(
  sessions: readonly SimSession[],
  f: (s: SimSession, i: number) => Partial<SimSession>,
): SimSession[] {
  return sessions.map((s, i) => ({ ...s, ...f(s, i) }));
}

/** 精确二项双侧尾概率:2 × min(P(X ≤ k), P(X ≥ k)),上限 1(对数阶乘表,n ≤ 1e5) */
export function binomTwoSided(n: number, k: number, p: number): number {
  // 退化分布单列:下面的对数式在 p = 0 / 1 处是 0 × −∞ = NaN
  if (p === 0) return k === 0 ? 1 : 0;
  if (p === 1) return k === n ? 1 : 0;
  const lf = new Float64Array(n + 1);
  for (let i = 2; i <= n; i++) lf[i] = (lf[i - 1] as number) + Math.log(i);
  const f = (m: number): number => lf[m] as number;
  let lower = 0;
  let upper = 0;
  for (let j = 0; j <= n; j++) {
    const q = Math.exp(f(n) - f(j) - f(n - j) + j * Math.log(p) + (n - j) * Math.log(1 - p));
    if (j <= k) lower += q;
    if (j >= k) upper += q;
  }
  return Math.min(1, 2 * Math.min(lower, upper));
}
