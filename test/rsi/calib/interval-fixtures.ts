/**
 * 区间构造的数值夹具(docs/contracts.md §21.7a ④):手写的小样本(不是生成出的序列),固定种子,默认置换次数。
 * `EXPECTED` 是唯一事实源;契约附录的表与本表逐项一致由 interval.test.ts 的文档对照用例保证。
 * 本模块不注册测试。
 */
import type { Unit } from '../../../src/rsi/analysis/types.js';
import type { IntervalMetric } from '../../../src/rsi/calib/grid.js';

export const FIXTURE_SEED = 'rsi-calib-fixture-v1';

export type FixtureStatus = 'ok' | 'unbounded' | 'undecidable';

export interface FixtureExpect {
  status: FixtureStatus;
  reason: string | null;
  /** 点估计(报告口径),比较到 4 位小数;`null` = 不比较(不可判或数值极端) */
  estimate: number | null;
  lower_k: number | null;
  upper_k: number | null;
  lower_unbounded: boolean | null;
  upper_unbounded: boolean | null;
  out_of_grid: 'above' | 'below' | null;
  pooled_sessions: number;
  dropped_sessions: number;
}

export interface RawStratum {
  agent: string;
  project: string;
  treat: readonly number[];
  control: readonly number[];
}

export interface Fixture {
  id: string;
  metric: IntervalMetric;
  /** 双侧显著性水平:0.1 = 双侧 90%,0.05 = 双侧 95% */
  alpha: number;
  note: string;
  /** 手写样本;C2 的取值是重试链长度,送入区间构造前取 log(1 + 长度) */
  strata: readonly RawStratum[];
}

/** 样本 → 区间构造的输入单位 */
export function unitsOf(f: Fixture): Unit[] {
  const conv = (x: number): number => (f.metric === 'c2' ? Math.log1p(x) : x);
  return f.strata.flatMap((s) => [
    ...s.treat.map((v) => ({
      agent: s.agent,
      project: s.project,
      arm: 'treat' as const,
      v: conv(v),
    })),
    ...s.control.map((v) => ({
      agent: s.agent,
      project: s.project,
      arm: 'control' as const,
      v: conv(v),
    })),
  ]);
}

const st = (
  agent: string,
  project: string,
  treat: readonly number[],
  control: readonly number[],
): RawStratum => ({ agent, project, treat, control });

const C1_T = [0, 1, 0, 1, 0, 2, 1, 0, 0, 1];
const C1_C = [1, 2, 1, 3, 2, 1, 2, 2, 1, 3];
const C2_T = [0, 1, 1, 2, 0, 3, 1, 2];
const C2_C = [1, 2, 3, 2, 4, 1, 3, 2];
const C6_T = [1, 0, 0, 1, 0, 1, 0, 0, 1, 0];
const C6_C = [1, 1, 1, 0, 1, 1, 1, 1, 1, 0];
const TWO = [
  st('claude', 'pA', [1, 0, 2, 1, 0, 1], [2, 3, 1, 2, 2, 3]),
  st('pi', 'pB', [0, 1, 1, 0, 2, 0], [2, 1, 3, 2, 1, 2]),
];
const SPARSE_POOLED = [
  st('claude', 'big', [2, 1, 3, 2, 1, 2, 2, 1], [2, 3, 2, 1, 3, 2, 2, 3]),
  st('claude', 't1', [1], [2, 1]),
  st('claude', 't2', [0, 1], [3]),
];
const C6_TWO = [
  st('claude', 'pA', [1, 1, 0, 1, 0, 1, 1, 0], [1, 1, 1, 1, 0, 1, 1, 1, 1, 0]),
  st('pi', 'pB', [0, 1, 0, 0, 1, 0], [1, 1, 0, 1, 1, 1, 0]),
];
const BIG = [1000, 1200, 900, 1100, 1000, 1300];
const SMALL = [1, 0, 2, 1, 0, 1];
const ZERO_CTRL = [1, 2, 0, 1, 3, 1, 0, 2];
const ZEROS8 = [0, 0, 0, 0, 0, 0, 0, 0];

export const FIXTURES: readonly Fixture[] = [
  {
    id: 'F01',
    metric: 'c1',
    alpha: 0.1,
    note: '单层,90%',
    strata: [st('claude', 'p1', C1_T, C1_C)],
  },
  {
    id: 'F02',
    metric: 'c1',
    alpha: 0.05,
    note: '同 F01,95%',
    strata: [st('claude', 'p1', C1_T, C1_C)],
  },
  { id: 'F03', metric: 'primary', alpha: 0.1, note: '两层(两个 agent),90%', strata: TWO },
  { id: 'F04', metric: 'primary', alpha: 0.05, note: '同 F03,95%', strata: TWO },
  {
    id: 'F05',
    metric: 'c3',
    alpha: 0.1,
    note: '稀疏层并入「其它」且「其它」可用,90%',
    strata: SPARSE_POOLED,
  },
  { id: 'F06', metric: 'c3', alpha: 0.05, note: '同 F05,95%', strata: SPARSE_POOLED },
  {
    id: 'F07',
    metric: 'c3',
    alpha: 0.1,
    note: '极稀疏:pi 的「其它」仍有一组为空,被剔除,只用 claude 的层,90%',
    strata: [SPARSE_POOLED[0] as RawStratum, st('pi', 'lone', [1, 0], [])],
  },
  {
    id: 'F08',
    metric: 'c2',
    alpha: 0.1,
    note: 'C2 几何均值比,90%',
    strata: [st('claude', 'p1', C2_T, C2_C)],
  },
  {
    id: 'F09',
    metric: 'c2',
    alpha: 0.05,
    note: '同 F08,95%',
    strata: [st('claude', 'p1', C2_T, C2_C)],
  },
  {
    id: 'F10',
    metric: 'c6',
    alpha: 0.1,
    note: 'C6(分层 MN 得分检验):处理组完整率更低,差值为正,90%',
    strata: [st('claude', '*', C6_T, C6_C)],
  },
  {
    id: 'F11',
    metric: 'c6',
    alpha: 0.05,
    note: '同 F10,95%',
    strata: [st('claude', '*', C6_T, C6_C)],
  },
  {
    id: 'F12',
    metric: 'c6',
    alpha: 0.1,
    note: 'C6 方向对照:两组对调,差值为负,90%',
    strata: [st('claude', '*', C6_C, C6_T)],
  },
  {
    id: 'F13',
    metric: 'c1',
    alpha: 0.1,
    note: '两组零事件,不可判',
    strata: [st('claude', 'p1', [0, 0, 0, 0], [0, 0, 0, 0])],
  },
  {
    id: 'F14',
    metric: 'c1',
    alpha: 0.1,
    note: '极稀疏:全部层并入「其它」后仍有一组 < 2 个会话,不可判',
    strata: [st('claude', 'p1', [1], [1, 2]), st('pi', 'p2', [0, 1], [3])],
  },
  {
    id: 'F15',
    metric: 'c1',
    alpha: 0.1,
    note: '对照组零事件(率比无穷),不可判',
    strata: [st('claude', 'p1', ZERO_CTRL, ZEROS8)],
  },
  {
    id: 'F16',
    metric: 'c1',
    alpha: 0.1,
    note: '处理组零事件(率比为 0),不可判',
    strata: [st('claude', 'p1', ZEROS8, ZERO_CTRL)],
  },
  {
    id: 'F17',
    metric: 'c1',
    alpha: 0.1,
    note: '样本很小:两端都到网格边界,unbounded',
    strata: [st('claude', 'p1', [0, 1, 0, 0], [1, 0, 0, 0])],
  },
  {
    id: 'F18',
    metric: 'c6',
    alpha: 0.1,
    note: 'C6 处理组全不完整、对照组全完整:上端到网格边界(+100pp 被接受),unbounded',
    strata: [st('claude', '*', [0, 0, 0, 0, 0, 0], [1, 1, 1, 1, 1, 1])],
  },
  {
    id: 'F19',
    metric: 'c6',
    alpha: 0.1,
    note: 'C6 两组对调:下端到网格边界(−100pp 被接受),unbounded',
    strata: [st('claude', '*', [1, 1, 1, 1, 1, 1], [0, 0, 0, 0, 0, 0])],
  },
  {
    id: 'F20',
    metric: 'c6',
    alpha: 0.1,
    note: 'C6 两组全部完整:无变化,不可判',
    strata: [st('claude', '*', [1, 1, 1, 1], [1, 1, 1, 1])],
  },
  {
    id: 'F21',
    metric: 'c2',
    alpha: 0.1,
    note: 'C2 均值差远超网格范围,边界点被拒绝:整个区间在网格之上',
    strata: [st('claude', 'p1', BIG, SMALL)],
  },
  {
    id: 'F22',
    metric: 'c2',
    alpha: 0.1,
    note: 'F21 两组对调:整个区间在网格之下',
    strata: [st('claude', 'p1', SMALL, BIG)],
  },
  {
    id: 'F23',
    metric: 'c6',
    alpha: 0.1,
    note: 'C6 两层、层大小与基线率不同(层权重起作用),90%',
    strata: C6_TWO,
  },
];

/** 期望值(与契约附录 §21.7a ④ 的数值表逐行一致)。C6 行(F10 / F11 / F12 / F18 / F19 / F23)是分层 MN 得分检验的值,与测试里独立写的参考实现逐点核对过 */
export const EXPECTED: Readonly<Record<string, FixtureExpect>> = {
  F01: {
    status: 'ok',
    reason: null,
    estimate: 0.3333,
    lower_k: -207,
    upper_k: -52,
    lower_unbounded: false,
    upper_unbounded: false,
    out_of_grid: null,
    pooled_sessions: 0,
    dropped_sessions: 0,
  },
  F02: {
    status: 'ok',
    reason: null,
    estimate: 0.3333,
    lower_k: -230,
    upper_k: -41,
    lower_unbounded: false,
    upper_unbounded: false,
    out_of_grid: null,
    pooled_sessions: 0,
    dropped_sessions: 0,
  },
  F03: {
    status: 'ok',
    reason: null,
    estimate: 0.375,
    lower_k: -170,
    upper_k: -52,
    lower_unbounded: false,
    upper_unbounded: false,
    out_of_grid: null,
    pooled_sessions: 0,
    dropped_sessions: 0,
  },
  F04: {
    status: 'ok',
    reason: null,
    estimate: 0.375,
    lower_k: -194,
    upper_k: -46,
    lower_unbounded: false,
    upper_unbounded: false,
    out_of_grid: null,
    pooled_sessions: 0,
    dropped_sessions: 0,
  },
  F05: {
    status: 'ok',
    reason: null,
    estimate: 0.6667,
    lower_k: -77,
    upper_k: -11,
    lower_unbounded: false,
    upper_unbounded: false,
    out_of_grid: null,
    pooled_sessions: 6,
    dropped_sessions: 0,
  },
  F06: {
    status: 'ok',
    reason: null,
    estimate: 0.6667,
    lower_k: -82,
    upper_k: 0,
    lower_unbounded: false,
    upper_unbounded: false,
    out_of_grid: null,
    pooled_sessions: 6,
    dropped_sessions: 0,
  },
  F07: {
    status: 'ok',
    reason: null,
    estimate: 0.7778,
    lower_k: -58,
    upper_k: 0,
    lower_unbounded: false,
    upper_unbounded: false,
    out_of_grid: null,
    pooled_sessions: 0,
    dropped_sessions: 2,
  },
  F08: {
    status: 'ok',
    reason: null,
    estimate: 0.6537,
    lower_k: -80,
    upper_k: -4,
    lower_unbounded: false,
    upper_unbounded: false,
    out_of_grid: null,
    pooled_sessions: 0,
    dropped_sessions: 0,
  },
  F09: {
    status: 'ok',
    reason: null,
    estimate: 0.6537,
    lower_k: -86,
    upper_k: 3,
    lower_unbounded: false,
    upper_unbounded: false,
    out_of_grid: null,
    pooled_sessions: 0,
    dropped_sessions: 0,
  },
  F10: {
    status: 'ok',
    reason: null,
    estimate: 40,
    lower_k: 7,
    upper_k: 134,
    lower_unbounded: false,
    upper_unbounded: false,
    out_of_grid: null,
    pooled_sessions: 0,
    dropped_sessions: 0,
  },
  F11: {
    status: 'ok',
    reason: null,
    estimate: 40,
    lower_k: -8,
    upper_k: 142,
    lower_unbounded: false,
    upper_unbounded: false,
    out_of_grid: null,
    pooled_sessions: 0,
    dropped_sessions: 0,
  },
  F12: {
    status: 'ok',
    reason: null,
    estimate: -40,
    lower_k: -134,
    upper_k: -7,
    lower_unbounded: false,
    upper_unbounded: false,
    out_of_grid: null,
    pooled_sessions: 0,
    dropped_sessions: 0,
  },
  F13: {
    status: 'undecidable',
    reason: 'zero_events',
    estimate: null,
    lower_k: null,
    upper_k: null,
    lower_unbounded: null,
    upper_unbounded: null,
    out_of_grid: null,
    pooled_sessions: 0,
    dropped_sessions: 0,
  },
  F14: {
    status: 'undecidable',
    reason: 'no_usable_strata',
    estimate: null,
    lower_k: null,
    upper_k: null,
    lower_unbounded: null,
    upper_unbounded: null,
    out_of_grid: null,
    pooled_sessions: 0,
    dropped_sessions: 6,
  },
  F15: {
    status: 'undecidable',
    reason: 'arm_zero_events',
    estimate: null,
    lower_k: null,
    upper_k: null,
    lower_unbounded: null,
    upper_unbounded: null,
    out_of_grid: null,
    pooled_sessions: 0,
    dropped_sessions: 0,
  },
  F16: {
    status: 'undecidable',
    reason: 'arm_zero_events',
    estimate: null,
    lower_k: null,
    upper_k: null,
    lower_unbounded: null,
    upper_unbounded: null,
    out_of_grid: null,
    pooled_sessions: 0,
    dropped_sessions: 0,
  },
  F17: {
    status: 'unbounded',
    reason: null,
    estimate: 1,
    lower_k: null,
    upper_k: null,
    lower_unbounded: true,
    upper_unbounded: true,
    out_of_grid: null,
    pooled_sessions: 0,
    dropped_sessions: 0,
  },
  F18: {
    status: 'unbounded',
    reason: null,
    estimate: 100,
    lower_k: 122,
    upper_k: null,
    lower_unbounded: false,
    upper_unbounded: true,
    out_of_grid: null,
    pooled_sessions: 0,
    dropped_sessions: 0,
  },
  F19: {
    status: 'unbounded',
    reason: null,
    estimate: -100,
    lower_k: null,
    upper_k: -122,
    lower_unbounded: true,
    upper_unbounded: false,
    out_of_grid: null,
    pooled_sessions: 0,
    dropped_sessions: 0,
  },
  F20: {
    status: 'undecidable',
    reason: 'no_variation',
    estimate: null,
    lower_k: null,
    upper_k: null,
    lower_unbounded: null,
    upper_unbounded: null,
    out_of_grid: null,
    pooled_sessions: 0,
    dropped_sessions: 0,
  },
  F23: {
    status: 'ok',
    reason: null,
    estimate: 26.1693,
    lower_k: -5,
    upper_k: 104,
    lower_unbounded: false,
    upper_unbounded: false,
    out_of_grid: null,
    pooled_sessions: 0,
    dropped_sessions: 0,
  },
  F21: {
    status: 'unbounded',
    reason: null,
    estimate: null,
    lower_k: null,
    upper_k: null,
    lower_unbounded: true,
    upper_unbounded: true,
    out_of_grid: 'above',
    pooled_sessions: 0,
    dropped_sessions: 0,
  },
  F22: {
    status: 'unbounded',
    reason: null,
    estimate: null,
    lower_k: null,
    upper_k: null,
    lower_unbounded: true,
    upper_unbounded: true,
    out_of_grid: 'below',
    pooled_sessions: 0,
    dropped_sessions: 0,
  },
};
