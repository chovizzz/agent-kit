/**
 * V1.5 块 g:双侧分层置换 p(缺失检验与阴性对照共用)。纯函数,无 I/O。
 *
 * 只读复用 `analysis/permute.ts`:`permutationP` 是单侧(统计量大 = 显著)。双侧 = 原方向与「两组互换」方向各算一次单侧 p,取 2·min(封顶 1)。
 * 互换两组后 `completeness_diff` 变号、`mh_rr` 取倒数,所以互换方向就是另一侧。两次用不同标签的随机流(可复算、互相独立)。
 */
import type { AnalysisRandom } from '../analysis/rng.js';
import { permutationP } from '../analysis/permute.js';
import type { StatKind } from '../analysis/stats.js';
import type { Stratum } from '../analysis/strata.js';

/**
 * 是否至少有一层内取值不全相同。全部层内取值恒定时,任何重分组的统计量都不变、p 恒为 1:这不是证据,调用方须按「没检验」处理。
 * 没有任何层时同样为 `false`。
 */
export function hasWithinStratumVariation(strata: readonly Stratum[]): boolean {
  return strata.some((s) => new Set([...s.treat, ...s.control]).size > 1);
}

export interface TwoSidedResult {
  observed: number;
  p: number;
}

export function twoSidedPermutationP(
  strata: readonly Stratum[],
  kind: StatKind,
  permutations: number,
  random: AnalysisRandom,
  label: string,
): TwoSidedResult {
  const hi = permutationP(strata, kind, permutations, random.stream(`${label}:hi`));
  const swapped = strata.map((s) => ({ ...s, treat: s.control, control: s.treat }));
  // MUTATION-ANCHOR: missingness_p_one_sided_wrong_direction(下一行把 swapped 改成 strata:另一侧用同方向,单侧缺口随之出现)
  const lo = permutationP(swapped, kind, permutations, random.stream(`${label}:lo`));
  return { observed: hi.observed, p: Math.min(1, 2 * Math.min(hi.p, lo.p)) };
}
