/**
 * V1.5 块 g:标签有效性(R21-25.7 ⑤;计划 §4 g)。纯函数,无 I/O;随机源由调用方注入,种子写进结果。
 *
 *  - 分半稳定性:会话随机分成**不相交**的两半,各目标聚类在两半里的事件率做 Spearman(平均秩);重复 `splits` 次取中位数。聚类数 < 3 无定义(2 点只能是 ±1)→ `null`。
 *  - 阴性对照:一批与目标签名**不相交**的随机无关聚类,在(A/A)数据上做双侧分层置换检验(复用 `analysis/{strata,stats,permute}.ts`),
 *    显著 = 双侧 p ≤ α,α = `RSI_CALIB_NEG_CONTROL_MAX_SIG` / 2(判据是「名义 α 的两倍」)。显著比例 = 显著数 / 可检验数。
 *    保留层内取值全部恒定(含零事件、没有保留层)的阴性聚类记 `skipped`,不计入可检验数。
 *    可检验数须 ≥ ⌈1 / `RSI_CALIB_NEG_CONTROL_MAX_SIG`⌉(比例的分辨率不得粗于判据本身;这是由判据推出的下限,不是新常量)。
 *  - 结论:有观测会话 < `RSI_CALIB_MIN_OBSERVED_SESSIONS` → `inconclusive`;分半 Spearman < `RSI_CALIB_SPLIT_SPEARMAN_MIN` 或显著比例 > `RSI_CALIB_NEG_CONTROL_MAX_SIG` → `unusable`
 *    (任一项有足够数据地不达标即不可用);否则任一项缺数据 → `inconclusive`;两项都达标 → `usable`。
 *  - 重试对一致性、Jaccard 阈值敏感性只是描述性输出:契约没有它们的阈值,不进结论。
 */
import {
  RSI_CALIB_MIN_OBSERVED_SESSIONS,
  RSI_CALIB_NEG_CONTROL_MAX_SIG,
  RSI_CALIB_SPLIT_SPEARMAN_MIN,
  RSI_LESSON_JACCARD,
  RSI_PERMUTATIONS,
} from '../../contracts/rsi.js';
import { checkedUnit, seededRandom, type AnalysisRandom } from '../analysis/rng.js';
import { buildStrata } from '../analysis/strata.js';
import { AnalysisInputError, type Arm, type Unit } from '../analysis/types.js';
import { hasWithinStratumVariation, twoSidedPermutationP } from './two-sided.js';

export interface LabelSession {
  agent: string;
  project: string;
  arm: Arm;
  /** 聚类 id → 该会话命中事件数(缺省 0) */
  counts: Readonly<Record<string, number>>;
}

export type LabelConclusion = 'usable' | 'unusable' | 'inconclusive';

export interface LabelOptions {
  random?: AnalysisRandom;
  permutations?: number;
  /** 分半重复次数(缺省 25) */
  splits?: number;
  retryPairs?: readonly RetryPair[];
  jaccard?: { candidates: readonly (readonly string[])[]; signature: readonly string[] };
}

export interface LabelInput {
  sessions: readonly LabelSession[];
  targetClusters: readonly string[];
  negativeClusters: readonly string[];
}

export interface RetryPair {
  first: string | null;
  second: string | null;
}

export interface LabelResult {
  conclusion: LabelConclusion;
  seed: string;
  sessions: number;
  split: { spearman: number | null; splits_used: number };
  negative_control: {
    alpha: number;
    tested: number;
    significant: number;
    skipped: number;
    dropped_sessions: number;
    sig_share: number | null;
  };
  retry_consistency: { both_known: number; consistent: number; share: number | null } | null;
  jaccard_sensitivity: { thresholds: number[]; hits: number[] } | null;
}

const NEG_ALPHA = RSI_CALIB_NEG_CONTROL_MAX_SIG / 2;
const MIN_NEG_TESTED = Math.ceil(1 / RSI_CALIB_NEG_CONTROL_MAX_SIG - 1e-9);

function countOf(s: LabelSession, id: string): number {
  // 缺键 = 0;显式给了的值(含 null / undefined)必须是合法计数
  if (!Object.hasOwn(s.counts, id)) return 0;
  const v: unknown = s.counts[id];
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0)
    throw new AnalysisInputError('label count');
  return v;
}

/** 平均秩(并列取平均) */
export function averageRanks(xs: readonly number[]): number[] {
  const idx = xs.map((_, i) => i).sort((a, b) => (xs[a] as number) - (xs[b] as number));
  const ranks = new Array<number>(xs.length).fill(0);
  let i = 0;
  while (i < idx.length) {
    let j = i;
    while (j + 1 < idx.length && xs[idx[j + 1] as number] === xs[idx[i] as number]) j++;
    const r = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[idx[k] as number] = r;
    i = j + 1;
  }
  return ranks;
}

/** Spearman 相关;长度 < 3 或任一侧取值全相同(秩无方差)→ `null` */
export function spearman(a: readonly number[], b: readonly number[]): number | null {
  if (a.length !== b.length) throw new AnalysisInputError('spearman length');
  if (a.length < 3) return null;
  const ra = averageRanks(a);
  const rb = averageRanks(b);
  const m = (a.length + 1) / 2;
  let sab = 0;
  let saa = 0;
  let sbb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = (ra[i] as number) - m;
    const y = (rb[i] as number) - m;
    sab += x * y;
    saa += x * x;
    sbb += y * y;
  }
  if (saa === 0 || sbb === 0) return null;
  return sab / Math.sqrt(saa * sbb);
}

const median = (xs: readonly number[]): number => {
  const s = [...xs].sort((p, q) => p - q);
  const m = s.length >> 1;
  return s.length % 2 === 1 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
};

function splitSpearman(
  sessions: readonly LabelSession[],
  clusters: readonly string[],
  splits: number,
  random: AnalysisRandom,
): { spearman: number | null; used: number } {
  if (clusters.length < 3 || sessions.length < 2) return { spearman: null, used: 0 };
  const vals: number[] = [];
  for (let k = 0; k < splits; k++) {
    const stream = random.stream(`label:split:${k}`);
    const order = sessions.map((_, i) => i);
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(checkedUnit(stream) * (i + 1));
      const t = order[i] as number;
      order[i] = order[j] as number;
      order[j] = t;
    }
    const half = order.length >> 1;
    const a = order.slice(0, half);
    // MUTATION-ANCHOR: label_split_reuses_same_half(下一行 slice(half) 改成 slice(0, half):两半是同一批会话,稳定性恒为 1)
    const b = order.slice(half);
    const rates = (ids: readonly number[]): number[] =>
      clusters.map((c) => {
        let s = 0;
        for (const i of ids) s += countOf(sessions[i] as LabelSession, c);
        return s / ids.length;
      });
    const r = spearman(rates(a), rates(b));
    if (r !== null) vals.push(r);
  }
  return vals.length === 0
    ? { spearman: null, used: 0 }
    : { spearman: median(vals), used: vals.length };
}

function negativeControl(
  sessions: readonly LabelSession[],
  negatives: readonly string[],
  perms: number,
  random: AnalysisRandom,
): LabelResult['negative_control'] {
  let tested = 0;
  let significant = 0;
  let skipped = 0;
  const toUnits = (value: (s: LabelSession) => number): Unit[] =>
    sessions.map((s) => ({ agent: s.agent, project: s.project, arm: s.arm, v: value(s) }));
  // 分层与丢弃只看 (agent, project, arm),与取值无关:只算一次,不按阴性聚类数累加
  const dropped = buildStrata(toUnits(() => 0)).dropped_sessions;
  // MUTATION-ANCHOR: negative_control_uses_target_signature(循环改成遍历目标聚类:阴性对照吃进真效应,显著比例虚高)
  for (const id of negatives) {
    const { strata } = buildStrata(toUnits((x) => countOf(x, id)));
    const retained = strata.reduce((n, x) => n + x.treat.length + x.control.length, 0);
    // MUTATION-ANCHOR: negative_control_constant_tested(下面的层内变异判断换成 strata.length === 0:恒定命中的聚类凑够可检验数,静默 usable)
    if (retained < RSI_CALIB_MIN_OBSERVED_SESSIONS || !hasWithinStratumVariation(strata)) {
      skipped += 1;
      continue;
    }
    tested += 1;
    const t = twoSidedPermutationP(strata, 'mh_rr', perms, random, `label:neg:${id}`);
    if (t.p <= NEG_ALPHA) significant += 1;
  }
  return {
    alpha: NEG_ALPHA,
    tested,
    significant,
    skipped,
    dropped_sessions: dropped,
    sig_share: tested === 0 ? null : significant / tested,
  };
}

export function retryPairConsistency(
  pairs: readonly RetryPair[],
): NonNullable<LabelResult['retry_consistency']> {
  let both = 0;
  let ok = 0;
  for (const p of pairs) {
    if (p.first === null || p.second === null) continue;
    both += 1;
    if (p.first === p.second) ok += 1;
  }
  return { both_known: both, consistent: ok, share: both === 0 ? null : ok / both };
}

const jaccard = (a: ReadonlySet<string>, b: ReadonlySet<string>): number => {
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  const uni = a.size + b.size - inter;
  return uni === 0 ? 0 : inter / uni;
};

/** 在 `RSI_LESSON_JACCARD` 上下各 0.1 / 0.2 处数命中(Jaccard ≥ 阈值),看签名对阈值有多敏感 */
export function jaccardSensitivity(
  candidates: readonly (readonly string[])[],
  signature: readonly string[],
): NonNullable<LabelResult['jaccard_sensitivity']> {
  const sig = new Set(signature);
  const sims = candidates.map((c) => jaccard(new Set(c), sig));
  const thresholds = [-0.2, -0.1, 0, 0.1, 0.2].map(
    (d) => Math.round((RSI_LESSON_JACCARD + d) * 1e6) / 1e6,
  );
  return { thresholds, hits: thresholds.map((t) => sims.filter((s) => s >= t).length) };
}

export function assessLabelValidity(input: LabelInput, options: LabelOptions = {}): LabelResult {
  const random = options.random ?? seededRandom('rsi-calib-v1:label');
  const perms = options.permutations ?? RSI_PERMUTATIONS;
  const splits = options.splits ?? 25;
  if (!Number.isInteger(splits) || splits < 1) throw new AnalysisInputError('splits');
  if (!Number.isInteger(perms) || perms < 1) throw new AnalysisInputError('permutations');
  if (new Set(input.targetClusters).size !== input.targetClusters.length)
    throw new AnalysisInputError('duplicate target cluster');
  if (new Set(input.negativeClusters).size !== input.negativeClusters.length)
    throw new AnalysisInputError('duplicate negative cluster');
  const targets = new Set(input.targetClusters);
  if (input.negativeClusters.some((c) => targets.has(c)))
    throw new AnalysisInputError('negative control overlaps target signature');
  for (const s of input.sessions) {
    if (s.arm !== 'treat' && s.arm !== 'control') throw new AnalysisInputError('label session arm');
    if (
      typeof s.agent !== 'string' ||
      s.agent === '' ||
      typeof s.project !== 'string' ||
      s.project === ''
    )
      throw new AnalysisInputError('label session stratum');
  }
  for (const s of input.sessions) {
    if (typeof s.counts !== 'object' || s.counts === null || Array.isArray(s.counts))
      throw new AnalysisInputError('label counts');
    for (const id of [...input.targetClusters, ...input.negativeClusters]) countOf(s, id);
  }
  // 双侧置换 p 的下限 2/(1+B) > α 时没有任何阴性聚类能显著,显著比例恒 0 会静默放行:fail-closed 抛错
  if (input.negativeClusters.length > 0 && 2 / (1 + perms) > NEG_ALPHA)
    throw new AnalysisInputError('permutations too few for negative-control alpha');
  const sp0 = splitSpearman(input.sessions, input.targetClusters, splits, random);
  // 多数次分半有定义才采信中位数(稀疏聚类下少数几次有定义的分半不足以下结论)
  const sp = sp0.used * 2 > splits ? sp0 : { spearman: null, used: sp0.used };
  const nc = negativeControl(input.sessions, input.negativeClusters, perms, random);
  const result = (conclusion: LabelConclusion): LabelResult => ({
    conclusion,
    seed: random.seed,
    sessions: input.sessions.length,
    split: { spearman: sp.spearman, splits_used: sp.used },
    negative_control: nc,
    retry_consistency:
      options.retryPairs === undefined ? null : retryPairConsistency(options.retryPairs),
    jaccard_sensitivity:
      options.jaccard === undefined
        ? null
        : jaccardSensitivity(options.jaccard.candidates, options.jaccard.signature),
  });
  if (input.sessions.length < RSI_CALIB_MIN_OBSERVED_SESSIONS) return result('inconclusive');
  const splitKnown = sp.spearman !== null;
  const negKnown = nc.tested >= MIN_NEG_TESTED && nc.sig_share !== null;
  // MUTATION-ANCHOR: label_threshold_inverted(两处比较方向对调:低稳定性 / 高显著比例反被判可用)
  const splitBad = splitKnown && (sp.spearman as number) < RSI_CALIB_SPLIT_SPEARMAN_MIN;
  const negBad = negKnown && (nc.sig_share as number) > RSI_CALIB_NEG_CONTROL_MAX_SIG;
  if (splitBad || negBad) return result('unusable');
  if (!splitKnown || !negKnown) return result('inconclusive');
  return result('usable');
}
