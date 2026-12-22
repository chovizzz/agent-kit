/**
 * V1.5 块 c:区间构造的数值夹具、常量绑定与负例(docs/contracts.md §21.7a ①③④,R21-7.13)。
 * 统计性质(fast-check)在 interval-props.test.ts,精确置换反演对照在 interval-exact.test.ts。
 * 变异锚点 → 应变红的用例见各 it 标题里的 [锚点名]。
 */
import { describe, expect, it } from 'vitest';
import { seededRandom } from '../../../src/rsi/analysis/rng.js';
import { cellOf, statistic } from '../../../src/rsi/analysis/stats.js';
import { buildStrata } from '../../../src/rsi/analysis/strata.js';
import {
  C6_GRID_PP,
  INTERVAL_ALPHA_90,
  INTERVAL_ALPHA_95,
  INTERVAL_METRICS,
  LOG_GRID,
  gridOf,
  gridValue,
  nearestIndex,
} from '../../../src/rsi/calib/grid.js';
import {
  constructInterval,
  inversionP,
  type IntervalFound,
  type IntervalResult,
} from '../../../src/rsi/calib/interval.js';
import { FULL, tableAfter } from '../../contracts/r21-w0-doc.js';
import { EXPECTED, FIXTURES, FIXTURE_SEED, unitsOf, type Fixture } from './interval-fixtures.js';

const compute = (f: Fixture, alpha: number = f.alpha): IntervalResult =>
  constructInterval(unitsOf(f), f.metric, seededRandom(FIXTURE_SEED), { alpha });
/**
 * 同一 (夹具, alpha) 在本文件里只算一次:多个用例遍历整张夹具表,重复计算(缺省置换次数)是高负载下超时的来源。
 * 结果只读;验证「重算结果相同」的用例必须直接调 compute,不得走缓存(否则是拿对象和它自己比)。
 */
const memo = new Map<string, IntervalResult>();
const run = (f: Fixture, alpha: number = f.alpha): IntervalResult => {
  const key = `${f.id}@${alpha}`;
  let r = memo.get(key);
  if (r === undefined) {
    r = Object.freeze(compute(f, alpha));
    memo.set(key, r);
  }
  return r;
};
const fx = (id: string): Fixture => {
  const f = FIXTURES.find((x) => x.id === id);
  if (f === undefined) throw new Error(`没有夹具 ${id}`);
  return f;
};
const found = (r: IntervalResult): IntervalFound => {
  expect(r.status === 'ok' || r.status === 'unbounded', `状态 ${r.status}`).toBe(true);
  return r as IntervalFound;
};

describe('R21-7.13 ① 网格常量(绑定)', () => {
  it('[interval_grid_step_coarse] 对数网格步长 0.01、半宽 300 点;C6 网格 0.5 个百分点、半宽 200 点;均冻结', () => {
    expect(LOG_GRID).toEqual({ step: 0.01, halfSteps: 300 });
    expect(C6_GRID_PP).toEqual({ step: 0.5, halfSteps: 200 });
    expect(Object.isFrozen(LOG_GRID)).toBe(true);
    expect(Object.isFrozen(C6_GRID_PP)).toBe(true);
    for (const m of INTERVAL_METRICS) expect(gridOf(m)).toBe(m === 'c6' ? C6_GRID_PP : LOG_GRID);
  });

  it('网格范围:率比 [e^-3, e^3]、C6 [-100, 100] 个百分点;越界下标抛错;最近下标夹到边界', () => {
    expect(gridValue('c1', 0)).toBe(1);
    expect(gridValue('c1', 300)).toBeCloseTo(Math.exp(3), 12);
    expect(gridValue('c1', -300)).toBeCloseTo(Math.exp(-3), 12);
    expect(gridValue('c2', 100)).toBeCloseTo(Math.exp(1), 12);
    expect(gridValue('c6', 200)).toBe(100);
    expect(gridValue('c6', -200)).toBe(-100);
    expect(gridValue('c6', 1)).toBe(0.5);
    expect(() => gridValue('c1', 301)).toThrow(RangeError);
    expect(() => gridValue('c6', -201)).toThrow(RangeError);
    expect(() => gridValue('c1', 0.5)).toThrow(RangeError);
    expect(nearestIndex('c1', 1)).toBe(0);
    expect(nearestIndex('c1', Math.exp(0.05))).toBe(5);
    expect(nearestIndex('c1', 1000)).toBe(300);
    expect(nearestIndex('c1', Infinity)).toBe(300);
    expect(nearestIndex('c1', 0)).toBe(-300);
    expect(nearestIndex('c6', 5)).toBe(10);
    expect(nearestIndex('c6', -250)).toBe(-200);
    expect(() => nearestIndex('c1', Number.NaN)).toThrow(RangeError);
  });

  it('显著性水平常量:双侧 90% = 0.10,双侧 95% = 0.05', () => {
    expect(INTERVAL_ALPHA_90).toBe(0.1);
    expect(INTERVAL_ALPHA_95).toBe(0.05);
    expect([...INTERVAL_METRICS]).toEqual(['c1', 'c2', 'c3', 'primary', 'c6']);
  });
});

describe('R21-7.13 ④ 数值夹具:给定输入 → 唯一的区间与判定', () => {
  it('夹具表至少 12 行,覆盖零事件 / 单层 / 稀疏层并入「其它」 / 极稀疏 / 两种水平 / C6;id 唯一且都有期望值', () => {
    expect(FIXTURES.length).toBeGreaterThanOrEqual(12);
    expect(new Set(FIXTURES.map((f) => f.id)).size).toBe(FIXTURES.length);
    expect(Object.keys(EXPECTED).sort()).toEqual(FIXTURES.map((f) => f.id).sort());
    expect(new Set(FIXTURES.map((f) => f.alpha))).toEqual(new Set([0.1, 0.05]));
    expect(new Set(FIXTURES.map((f) => f.metric))).toEqual(new Set(INTERVAL_METRICS));
  });

  for (const f of FIXTURES) {
    it(`${f.id} ${f.metric} α=${f.alpha}:${f.note}`, () => {
      const want = EXPECTED[f.id];
      expect(want, `缺期望值 ${f.id}`).toBeDefined();
      if (want === undefined) return;
      const r = run(f);
      expect(r.status).toBe(want.status);
      expect(r.pooled_sessions).toBe(want.pooled_sessions);
      expect(r.dropped_sessions).toBe(want.dropped_sessions);
      if (r.status === 'undecidable') {
        expect(r.reason).toBe(want.reason);
        return;
      }
      expect(want.reason).toBeNull();
      if (want.estimate !== null) expect(r.estimate).toBeCloseTo(want.estimate, 4);
      expect(r.lower_k).toBe(want.lower_k);
      expect(r.upper_k).toBe(want.upper_k);
      expect(r.lower_unbounded).toBe(want.lower_unbounded);
      expect(r.upper_unbounded).toBe(want.upper_unbounded);
      expect(r.out_of_grid).toBe(want.out_of_grid);
      expect(r.lower).toBe(r.lower_k === null ? null : gridValue(f.metric, r.lower_k));
      expect(r.upper).toBe(r.upper_k === null ? null : gridValue(f.metric, r.upper_k));
    });
  }

  it('[interval_swap_upper_lower] 有限区间的下端 < 上端,点估计夹在两端之间(半个步长内)', () => {
    let checked = 0;
    for (const f of FIXTURES) {
      const r = run(f);
      if (r.status !== 'ok') continue;
      checked += 1;
      expect(r.lower_k as number).toBeLessThan(r.upper_k as number);
      expect(r.lower as number).toBeLessThan(r.upper as number);
      const h = gridOf(f.metric).step;
      const c6 = f.metric === 'c6';
      const slack = c6 ? h / 2 : Math.exp(h / 2);
      expect(
        c6 ? r.estimate >= (r.lower as number) - slack : r.estimate * slack >= (r.lower as number),
      ).toBe(true);
      expect(
        c6 ? r.estimate <= (r.upper as number) + slack : r.estimate <= (r.upper as number) * slack,
      ).toBe(true);
    }
    expect(checked).toBeGreaterThanOrEqual(8);
  });

  it('[interval_level_ignored][interval_alpha_one_sided] 同一份数据 95% 区间包含 90% 区间且更宽(F01/F02、F03/F04、F05/F06、F08/F09、F10/F11 两端都严格更宽)', () => {
    for (const [a, b] of [
      ['F01', 'F02'],
      ['F03', 'F04'],
      ['F05', 'F06'],
      ['F08', 'F09'],
      ['F10', 'F11'],
    ] as const) {
      const r90 = found(run(fx(a)));
      const r95 = found(run(fx(b)));
      expect(r95.lower_k as number, `${a}/${b} 下端`).toBeLessThan(r90.lower_k as number);
      expect(r95.upper_k as number, `${a}/${b} 上端`).toBeGreaterThan(r90.upper_k as number);
    }
  });

  it('alpha 参数真的在用:同一份数据以 alpha 作调用参数,0.10 与 0.05 与夹具一致,0.20 比 0.10 窄', () => {
    const f = fx('F01');
    const r10 = found(run(f, 0.1));
    const r20 = found(run(f, 0.2));
    expect(r20.lower_k as number).toBeGreaterThan(r10.lower_k as number);
    expect(r20.upper_k as number).toBeLessThan(r10.upper_k as number);
    expect(found(run(f, 0.05)).alpha).toBe(0.05);
    expect(r10.alpha).toBe(0.1);
  });

  it('[interval_c6_direction_flipped] C6 方向(control − treat,越大越差):处理组完整率更低 → 点估计与区间为正;两组对调 → 为负', () => {
    const pos = found(run(fx('F10')));
    expect(pos.estimate).toBeCloseTo(40, 6); // 对照完整率 80% − 处理 40%
    expect(pos.lower as number).toBeGreaterThanOrEqual(0);
    expect(pos.upper as number).toBeGreaterThan(0);
    const neg = found(run(fx('F12')));
    expect(neg.estimate).toBeCloseTo(-40, 6);
    expect(neg.lower as number).toBeLessThan(0);
    expect(neg.upper as number).toBeLessThanOrEqual(0);
    expect(neg.lower_k).toBe(-(pos.upper_k as number) + 0);
    expect(neg.upper_k).toBe(-(pos.lower_k as number) + 0);
    // 点估计的符号也钉住:F18(处理组全 0、对照组全 1)为 +100,F19 为 −100
    expect(found(run(fx('F18'))).estimate).toBeCloseTo(100, 6);
    expect(found(run(fx('F19'))).estimate).toBeCloseTo(-100, 6);
  });

  it('点估计与 analysis/stats.ts 同一实现:F01 = MH 率比;F08 = exp(mean_diff);F10 = completeness_diff × 100', () => {
    const est = (id: string): number => found(run(fx(id))).estimate;
    const cells = (id: string): ReturnType<typeof cellOf>[] =>
      buildStrata(unitsOf(fx(id))).strata.map(cellOf);
    expect(est('F01')).toBe(statistic('mh_rr', cells('F01')));
    expect(est('F03')).toBe(statistic('mh_rr', cells('F03')));
    expect(est('F08')).toBe(Math.exp(statistic('mean_diff', cells('F08'))));
    expect(est('F10')).toBe(statistic('completeness_diff', cells('F10')) * 100);
  });

  it('审计记方法名:C6 = mn_score(F10 / F18 / F23,含不可判的 F20),其余 = permutation', () => {
    for (const f of FIXTURES) {
      const r = run(f);
      expect(r.method, f.id).toBe(f.metric === 'c6' ? 'mn_score' : 'permutation');
    }
  });

  it('同种子同输入逐字段相同(包括审计字段);不同种子字符串仍给出合法结果', () => {
    const f = fx('F03');
    expect(compute(f)).toEqual(compute(f));
    const other = constructInterval(unitsOf(f), f.metric, seededRandom('another-seed'), {
      alpha: f.alpha,
    });
    expect(['ok', 'unbounded']).toContain(other.status);
  });

  it('夹具与契约附录 §21.7a 的数值表逐行一致(状态 / 原因 / 端点下标 / 端点值)', () => {
    const rows = tableAfter(FULL, '<!-- V15-INTERVAL-FIXTURES -->');
    expect(rows.map((r) => r[0])).toEqual(FIXTURES.map((f) => f.id));
    const fmt = (m: Fixture['metric'], k: number | null): string =>
      k === null ? '—' : gridValue(m, k).toFixed(m === 'c6' ? 1 : 4);
    for (const f of FIXTURES) {
      const row = rows.find((r) => r[0] === f.id) as string[];
      const want = EXPECTED[f.id];
      expect(want).toBeDefined();
      if (want === undefined) continue;
      const status = want.status === 'undecidable' ? `不可判(${want.reason})` : want.status;
      expect(row.slice(1), f.id).toEqual([
        f.metric,
        String(f.alpha),
        status,
        want.lower_k === null ? '—' : String(want.lower_k),
        want.upper_k === null ? '—' : String(want.upper_k),
        fmt(f.metric, want.lower_k),
        fmt(f.metric, want.upper_k),
      ]);
    }
  });

  it('夹具样本与契约附录的样本表逐行一致', () => {
    const rows = tableAfter(FULL, '<!-- V15-INTERVAL-SAMPLES -->');
    const want = FIXTURES.flatMap((f) =>
      f.strata.map((s) => [
        f.id,
        `${s.agent}/${s.project}`,
        `[${s.treat.join(',')}]`,
        `[${s.control.join(',')}]`,
      ]),
    );
    expect(rows).toEqual(want);
  });
});

describe('R21-7.13 ③ 稀疏分层与退化输入(负例)', () => {
  it('[interval_sparse_stratum_kept] 全部层并入「其它」后仍有一组 < 2 个会话 → 不可判(no_usable_strata),不抛错', () => {
    const r = run(fx('F14'));
    expect(r.status).toBe('undecidable');
    expect(r.status === 'undecidable' && r.reason).toBe('no_usable_strata');
    expect(r.dropped_strata).toBe(2);
    expect(r.dropped_sessions).toBe(6);
    expect(r.strata).toBe(0);
  });

  it('稀疏层并入「其它」且可用 → 参与区间(pooled_sessions 记入审计);部分层被剔除 → 只用保留层并记 dropped_sessions', () => {
    const pooled = found(run(fx('F05')));
    expect(pooled.strata).toBe(2);
    expect(pooled.pooled_sessions).toBe(6);
    expect(pooled.dropped_sessions).toBe(0);
    const dropped = found(run(fx('F07')));
    expect(dropped.strata).toBe(1);
    expect(dropped.dropped_strata).toBe(1);
    expect(dropped.dropped_sessions).toBe(2);
  });

  it('两组零事件 → 不可判(zero_events);只对计数类指标;C2 / C6 全部取值相同走 no_variation', () => {
    const r = run(fx('F13'));
    expect(r.status === 'undecidable' && r.reason).toBe('zero_events');
    for (const m of ['c1', 'c3', 'primary'] as const) {
      const rr = constructInterval(unitsOf(fx('F13')), m, seededRandom('s'), { alpha: 0.1 });
      expect(rr.status === 'undecidable' && rr.reason, m).toBe('zero_events');
    }
    const flat = run(fx('F20'));
    expect(flat.status === 'undecidable' && flat.reason).toBe('no_variation');
    const c2flat = constructInterval(unitsOf(fx('F13')), 'c2', seededRandom('s'), { alpha: 0.1 });
    expect(c2flat.status === 'undecidable' && c2flat.reason).toBe('no_variation');
  });

  it('[interval_unbounded_truncated] 网格范围外 → unbounded:端点为 null、标志为真、不取边界值', () => {
    const hi = found(run(fx('F17')));
    expect(hi.status).toBe('unbounded');
    expect(hi.upper_unbounded).toBe(true);
    expect(hi.upper).toBeNull();
    expect(hi.upper_k).toBeNull();
    const c6hi = found(run(fx('F18')));
    expect(c6hi.status).toBe('unbounded');
    expect(c6hi.upper).toBeNull();
    expect(c6hi.upper_unbounded).toBe(true);
    expect(c6hi.lower_unbounded).toBe(false);
    const c6lo = found(run(fx('F19')));
    expect(c6lo.lower).toBeNull();
    expect(c6lo.lower_unbounded).toBe(true);
    expect(c6lo.upper_unbounded).toBe(false);
    for (const f of FIXTURES) {
      const r = run(f);
      if (r.status === 'ok') {
        expect(r.lower_unbounded || r.upper_unbounded).toBe(false);
        const half = gridOf(f.metric).halfSteps;
        expect(Math.abs(r.lower_k as number)).toBeLessThan(half);
        expect(Math.abs(r.upper_k as number)).toBeLessThan(half);
      }
    }
  });

  it('率比类一组零事件(率比无穷 / 0)→ 不可判 arm_zero_events,不构造区间', () => {
    for (const id of ['F15', 'F16']) {
      const r = run(fx(id));
      expect(r.status, id).toBe('undecidable');
      expect(r.status === 'undecidable' && r.reason, id).toBe('arm_zero_events');
    }
  });

  it('[interval_c6_edge_fallback] C6 点估计在 [99.75, 100)pp 被舍入到边界点且边界点被拒绝 → 退到内侧点 k = ±199 继续,不报 out_of_grid', () => {
    // 每组 500 个会话:处理组 1 个完整、对照组全完整,点估计 99.8pp → 最近网格点 k = 200;k = 200 要求数据完全相容,被拒绝
    const mk = (
      tArm: 'treat' | 'control',
      cArm: 'treat' | 'control',
    ): ReturnType<typeof unitsOf> => [
      ...Array.from({ length: 500 }, (_, i) => ({
        agent: 'claude',
        project: 'p',
        arm: tArm,
        v: i === 0 ? 1 : 0,
      })),
      ...Array.from({ length: 500 }, () => ({ agent: 'claude', project: 'p', arm: cArm, v: 1 })),
    ];
    const rnd = seededRandom('s');
    const hi = constructInterval(mk('treat', 'control'), 'c6', rnd, { alpha: 0.1 });
    const hi95 = constructInterval(mk('treat', 'control'), 'c6', rnd, { alpha: 0.05 });
    const lo = constructInterval(mk('control', 'treat'), 'c6', rnd, { alpha: 0.1 });
    expect(found(hi)).toMatchObject({
      lower_k: 199,
      upper_k: 199,
      lower: 99.5,
      upper: 99.5,
      out_of_grid: null,
    });
    expect(found(hi95)).toMatchObject({ lower_k: 198, upper_k: 199, out_of_grid: null });
    expect(found(lo)).toMatchObject({ lower_k: -199, upper_k: -199, out_of_grid: null });
    expect(found(hi).estimate).toBeCloseTo(99.8, 6);
  });

  it('点估计越出网格范围且边界点被拒绝 → out_of_grid:above / below,两端 null 且都标 unbounded', () => {
    const above = found(run(fx('F21')));
    expect(above.out_of_grid).toBe('above');
    expect(above.estimate).toBeGreaterThan(Math.exp(3));
    const below = found(run(fx('F22')));
    expect(below.out_of_grid).toBe('below');
    expect(below.estimate).toBeLessThan(Math.exp(-3));
    for (const r of [above, below]) {
      expect([r.lower, r.upper, r.lower_k, r.upper_k]).toEqual([null, null, null, null]);
      expect([r.lower_unbounded, r.upper_unbounded]).toEqual([true, true]);
    }
  });

  it('非法输入快速失败:alpha 越界、取值为负 / 非有限、C6 取值不是 0 / 1、inversionP 无可用层', () => {
    const u = unitsOf(fx('F01'));
    const rnd = seededRandom('s');
    for (const alpha of [0, 0.5, 1, -0.1, Number.NaN])
      expect(() => constructInterval(u, 'c1', rnd, { alpha }), String(alpha)).toThrow(RangeError);
    const bad = (v: number): ReturnType<typeof unitsOf> => [
      ...u,
      { agent: 'claude', project: 'p1', arm: 'treat', v },
    ];
    expect(() => constructInterval(bad(-1), 'c1', rnd, { alpha: 0.1 })).toThrow(RangeError);
    expect(() => constructInterval(bad(Number.NaN), 'c1', rnd, { alpha: 0.1 })).toThrow(RangeError);
    expect(() => constructInterval(bad(Infinity), 'c1', rnd, { alpha: 0.1 })).toThrow(RangeError);
    expect(() => constructInterval(bad(2), 'c6', rnd, { alpha: 0.1 })).toThrow(RangeError);
    expect(() => inversionP(unitsOf(fx('F14')), 'c1', 0, rnd, 99)).toThrow(RangeError);
    expect(() => inversionP(u, 'c1', 301, rnd, 99)).toThrow(RangeError);
  });

  it('[interval_checkunits_integer] 率比类(c1 / c3 / primary)取值须为非负安全整数;C2 的 log1p 取值不受限', () => {
    const u = unitsOf(fx('F01'));
    const rnd = seededRandom('s');
    const withV = (v: number): ReturnType<typeof unitsOf> => [
      ...u,
      { agent: 'claude', project: 'p1', arm: 'treat', v },
    ];
    for (const m of ['c1', 'c3', 'primary'] as const)
      for (const v of [0.5, 1.5, 2 ** 53, 1e20])
        expect(() => constructInterval(withV(v), m, rnd, { alpha: 0.1 }), `${m} ${v}`).toThrow(
          RangeError,
        );
    expect(() =>
      constructInterval(withV(3), 'c1', rnd, { alpha: 0.1, permutations: 99 }),
    ).not.toThrow();
    expect(() =>
      constructInterval(withV(0.5), 'c2', rnd, { alpha: 0.1, permutations: 99 }),
    ).not.toThrow();
  });

  it('[interval_shift_safe_total] 率比类缩放后的层内总和超出安全整数 → RangeError;恰在上限内不抛', () => {
    const rnd = seededRandom('s');
    const mk = (t: number[], c: number[]): ReturnType<typeof unitsOf> => [
      ...t.map((v) => ({ agent: 'claude', project: 'p', arm: 'treat' as const, v })),
      ...c.map((v) => ({ agent: 'claude', project: 'p', arm: 'control' as const, v })),
    ];
    // 总和含单值:k = -300 时缩放因子 e^3 · 2^36 ≈ 1.38e12,7000 × 1.38e12 > 2^53 − 1;k = 300 时因子 e^-3 · 2^36,同样的取值不越界
    const big = mk([7000, 1], [1, 2]);
    expect(() => inversionP(big, 'c1', -300, rnd, 9)).toThrow(RangeError);
    expect(() => inversionP(big, 'c1', 300, rnd, 9)).not.toThrow();
    // 层内总和:k = 0 时因子 2^36。缩放处理组 + 对照组 = 131071 · 2^36 = 2^53 − 2^36 ≤ MAX_SAFE;131072 · 2^36 = 2^53 > MAX_SAFE
    expect(() => inversionP(mk([0, 65535], [0, 65536]), 'c1', 0, rnd, 9)).not.toThrow();
    expect(() => inversionP(mk([0, 65535], [0, 65537]), 'c1', 0, rnd, 9)).toThrow(RangeError);
    expect(() =>
      constructInterval(mk([0, 65535], [0, 65537]), 'c1', rnd, { alpha: 0.1, permutations: 9 }),
    ).toThrow(RangeError);
  });

  it('permutations 非正整数 → RangeError(含 C6 路径,fail-closed)', () => {
    const rnd = seededRandom('s');
    const u = unitsOf(fx('F01'));
    const c6 = unitsOf(fx('F10'));
    for (const bad of [0, -1, 1.5, Number.NaN, Infinity]) {
      expect(
        () => constructInterval(u, 'c1', rnd, { alpha: 0.1, permutations: bad }),
        String(bad),
      ).toThrow(RangeError);
      expect(
        () => constructInterval(c6, 'c6', rnd, { alpha: 0.1, permutations: bad }),
        String(bad),
      ).toThrow(RangeError);
      expect(() => inversionP(u, 'c1', 0, rnd, bad), String(bad)).toThrow(RangeError);
      expect(() => inversionP(c6, 'c6', 0, rnd, bad), String(bad)).toThrow(RangeError);
    }
  });

  it('置换次数参数生效:permutations 越小,p 的分辨率越粗(p = (1 + 计数) / (1 + 次数))', () => {
    const u = unitsOf(fx('F01'));
    const p = inversionP(u, 'c1', 0, seededRandom('s'), 99);
    // 双侧 p = 2 × min(单侧) ,单侧 p 是 (1 + n) / 100 的倍数
    const scaled = (p / 2) * 100;
    expect(Math.abs(scaled - Math.round(scaled))).toBeLessThan(1e-9);
  });
});
