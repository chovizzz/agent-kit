/**
 * V1.5 块 d:`simDecide` 调的是 `analysis/*` 与 `calib/interval`,不另写统计(计划 §10 评审 #3)。
 * 两道守卫:① 源码守卫(导入、不自定义统计函数);② 「同输入同统计量」对照:用 analysis 模块在测试里独立重算追踪里的每个 p 与区间端点,逐位相等。
 * 变异锚点:sim_stats_reimplemented(绕开 analysis/* 另写统计,由 ② 杀)。
 */
import { describe, expect, it } from 'vitest';
import { readTextSync } from '../../../src/io/read-fs.js';
import { REPO_ROOT } from '../../helpers/tmp.js';
import { informationTime, obfCumulativeAlpha } from '../../../src/rsi/analysis/math.js';
import { permutationP } from '../../../src/rsi/analysis/permute.js';
import { seededRandom, type AnalysisRandom } from '../../../src/rsi/analysis/rng.js';
import { cellOf, type StatKind } from '../../../src/rsi/analysis/stats.js';
import { buildStrata } from '../../../src/rsi/analysis/strata.js';
import { ALPHA_PER_METRIC, type Unit } from '../../../src/rsi/analysis/types.js';
import { constructInterval } from '../../../src/rsi/calib/interval.js';
import { simDecide, type SimDecision } from '../../../src/rsi/calib/sim-decide.js';
import type { SimSession } from '../../../src/rsi/calib/sim-types.js';
import { SIM_PERMS, effectiveSessions } from './sim-fixtures.js';

const SEED = 'sim-decide-stats:t';
const read = (rel: string): string => readTextSync(`${REPO_ROOT}/src/rsi/calib/${rel}`);

describe('源码守卫:不另写统计内核', () => {
  const decideSrc = read('sim-decide.ts');
  const monitorSrc = read('sim-monitor.ts');

  it('sim-decide 导入 analysis/{strata,stats,permute,math} 与 calib/interval', () => {
    for (const m of ['strata', 'stats', 'permute', 'math']) {
      expect(decideSrc, `缺 analysis/${m}`).toMatch(new RegExp(`from '\\.\\./analysis/${m}\\.js'`));
    }
    expect(decideSrc).toMatch(/from '\.\/interval\.js'/);
  });

  it('sim-monitor 导入 analysis/{strata,stats,math} 与 calib/interval(区间不另写)', () => {
    for (const m of ['strata', 'stats', 'math']) {
      expect(monitorSrc, `缺 analysis/${m}`).toMatch(
        new RegExp(`from '\\.\\./analysis/${m}\\.js'`),
      );
    }
    expect(monitorSrc).toMatch(/from '\.\/interval\.js'/);
  });

  it('两个文件都不自定义置换 / MH / OBF / 正态函数,也不用 Math.random', () => {
    for (const [name, src] of [
      ['sim-decide', decideSrc],
      ['sim-monitor', monitorSrc],
    ] as const) {
      expect(src, name).not.toMatch(
        /function\s+\w*(permut|mantel|haenszel|mhRr|obf|spend|erf|cdf)/i,
      );
      expect(src, name).not.toMatch(/Math\.random/);
    }
  });
});

const KIND: Record<'c1' | 'c2' | 'c3' | 'c6', StatKind> = {
  c1: 'mh_rr',
  c2: 'mean_diff',
  c3: 'mh_rr',
  c6: 'completeness_diff',
};

function unitsFor(
  metric: 'primary' | 'c1' | 'c2' | 'c3' | 'c6',
  ss: readonly SimSession[],
): Unit[] {
  const out: Unit[] = [];
  for (const s of ss) {
    let v: number | null;
    if (metric === 'primary') v = s.primary;
    else if (metric === 'c1') v = s.c1;
    else if (metric === 'c3') v = s.c3;
    else if (metric === 'c2') v = s.retry_chain_max === null ? null : Math.log1p(s.retry_chain_max);
    else v = s.complete === null ? null : s.complete ? 1 : 0;
    if (v !== null)
      out.push({ agent: s.agent, project: metric === 'c6' ? '*' : s.project, arm: s.arm, v });
  }
  return out;
}

/** 第 k 个检查点的区间随机源(在测试里独立写出标签规则,不导入被测实现) */
const ciRandom = (k: number): AnalysisRandom => ({
  seed: SEED,
  stream: (label) => seededRandom(SEED).stream(`sim-ci:${k}:${label}`),
});

describe('同输入同统计量:追踪里的 p 与区间等于 analysis / interval 独立重算', () => {
  const sessions = effectiveSessions('sim-decide-stats:data');
  const decision: SimDecision = simDecide({
    sessions,
    random: seededRandom(SEED),
    c4Bytes: 500,
    config: { permutations: SIM_PERMS },
  });

  it('前提:数据生效且追踪非空(对照不是空集恒真)', () => {
    expect(decision.outcome, JSON.stringify(decision.failed)).toBe('adopt');
    expect(decision.harm_trace.length).toBeGreaterThan(5);
    expect(decision.look_trace.length).toBeGreaterThanOrEqual(1);
  });

  it('变差序贯:每个检查点的信息时间、边界与每项 p 逐位等于 permutationP / obfCumulativeAlpha', () => {
    let tested = 0;
    for (const h of decision.harm_trace) {
      const prefix = sessions.slice(0, h.n);
      const controlN = prefix.filter((s) => s.arm === 'control').length;
      const t = informationTime(controlN, 120);
      expect(h.t).toBe(t);
      expect(h.boundary).toBe(obfCumulativeAlpha(ALPHA_PER_METRIC, t));
      for (const m of h.metrics) {
        if (m.status !== 'tested') continue;
        tested += 1;
        const built = buildStrata(unitsFor(m.metric, prefix));
        const r = permutationP(
          built.strata,
          KIND[m.metric],
          SIM_PERMS,
          seededRandom(SEED).stream(m.label),
        );
        expect(m.p, `${m.metric} k=${h.k}`).toBe(r.p);
        expect(m.crossed).toBe(r.p <= h.boundary);
      }
    }
    expect(tested).toBeGreaterThan(20);
  });

  it('正向查看:主判据 p(变好方向 = 两组对调后的上尾)与 90% / 95% 区间端点逐位相等', () => {
    for (const lk of decision.look_trace) {
      const prefix = sessions.slice(0, lk.n);
      const units = unitsFor('primary', prefix);
      const built = buildStrata(units);
      expect(cellOf(built.strata[0] as (typeof built.strata)[number]).n1).toBeGreaterThan(0);
      if (lk.evidence.primary_p !== undefined && lk.evidence.primary_p !== null) {
        const swapped = built.strata.map((s) => ({ ...s, treat: s.control, control: s.treat }));
        const r = permutationP(
          swapped,
          'mh_rr',
          SIM_PERMS,
          seededRandom(SEED).stream(lk.primary_p_label),
        );
        expect(lk.evidence.primary_p).toBe(r.p);
      }
      const bounds = (alpha: number) => {
        const r = constructInterval(units, 'primary', ciRandom(lk.k), {
          alpha,
          permutations: SIM_PERMS,
        });
        return r.status === 'undecidable' ? null : { lower: r.lower, upper: r.upper };
      };
      expect(lk.evidence.ci90).toEqual(bounds(0.1));
      if (lk.evidence.primary_ci95 !== undefined)
        expect(lk.evidence.primary_ci95).toEqual(bounds(0.05));
    }
  });

  it('生效查看一定带主判据 p 与 95% 区间(上面的对照没有被跳过)', () => {
    const lk = decision.look_trace[decision.look_trace.length - 1];
    expect(lk?.failed).toEqual([]);
    expect(typeof lk?.evidence.primary_p).toBe('number');
    expect(lk?.evidence.primary_ci95).toBeDefined();
    expect(lk?.evidence.primary_ci95).not.toBeNull();
  });

  it('保护指标的 95% 区间端点来自 constructInterval(C6 用 MN 得分检验,同一入口)', () => {
    const lk = decision.look_trace[decision.look_trace.length - 1];
    expect(lk).toBeDefined();
    const prefix = sessions.slice(0, lk?.n ?? 0);
    for (const m of ['c1', 'c2', 'c3', 'c6'] as const) {
      const r = constructInterval(unitsFor(m, prefix), m, ciRandom(lk?.k ?? 0), {
        alpha: 0.05,
        permutations: SIM_PERMS,
      });
      const expected = r.status === 'undecidable' ? null : { lower: r.lower, upper: r.upper };
      expect(lk?.evidence[m], m).toEqual(expected);
    }
  });
});
