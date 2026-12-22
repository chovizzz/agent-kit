/**
 * V1.5 块 f:功效模拟(检出率、MDE 搜索、按聚类估计、非劣效可达性、整个研究)。合成数据、固定种子;小样本配置见 power-fixtures。
 * 变异锚点:power_dispersion_ignored、power_cap_not_applied、power_target_inverted、power_history_floor_ignored、power_bound_cap_ignored。
 */
import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { RSI_MAX_SESSIONS_PER_ARM } from '../../../src/contracts/rsi.js';
import { seededRandom } from '../../../src/rsi/analysis/rng.js';
import { generateSessions } from '../../../src/rsi/calib/generate.js';
import { gridValue } from '../../../src/rsi/calib/grid.js';
import { estimateRate } from '../../../src/rsi/calib/history-clusters.js';
import { loadSimHistory } from '../../../src/rsi/calib/history-port.js';
import {
  allocateStrata,
  armCapacity,
  clusterMde,
  detectionRate,
  historySufficient,
  niResult,
  powerStudy,
  profileOf,
  searchMde,
  specFor,
  type ClusterProfile,
  type PowerOptions,
} from '../../../src/rsi/calib/power.js';
import { simDecide } from '../../../src/rsi/calib/sim-decide.js';
import { POWER_TEST_CONFIG, SINCE, historyRows, sourceOf } from './power-fixtures.js';

// 透传的间谍:行为与真实现一致,只为看到 detectionRate 实际喂给判定的会话
vi.mock('../../../src/rsi/calib/sim-decide.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/rsi/calib/sim-decide.js')>();
  return { ...real, simDecide: vi.fn(real.simDecide) };
});

const FC = { seed: 20261221, numRuns: 100 } as const;
const OPTS: PowerOptions = {
  assumptions: { c4Bytes: 500, c6Complete: 0.9 },
  config: POWER_TEST_CONFIG,
};

function profile(perArm: number, rate = 1, dispersion = 0): ClusterProfile {
  const e = { rate: 1, dispersion: 0 };
  return {
    strata: [{ agent: 'claude', project: 'p1', n_treat: perArm, n_control: perArm }],
    primary: { rate, dispersion },
    c1: e,
    c3: e,
    retry_chain: e,
    retry_measured: 1,
    tool_calls: { rate: 5, dispersion: 0 },
  };
}

/**
 * 检出率用例的轻配置:`lookEvery` 大于任何用例的会话总数,所以只在到上限时查看一次。
 * 被比较的仍是整套 `simDecide`;每个用例只留一组对比,耗时远离用例超时。
 */
const AT_CAP: PowerOptions['config'] = { ...POWER_TEST_CONFIG, lookEvery: 1000 };

/** 同一种子(公共随机数):两档之间的差来自参数,不来自抽样;结果逐比特可复算 */
const power = (rr: number, perArm: number, reps: number, rate = 1, dispersion = 0): number =>
  detectionRate({
    spec: specFor(profile(perArm, rate, dispersion), rr, 0.9),
    seed: 'v15-power:t',
    reps,
    c4Bytes: 500,
    config: { ...AT_CAP, maxPerArm: perArm },
  }).rate;

describe('MDE 搜索', () => {
  const stepPower = (edge: number) => (rr: number) => (Math.round(rr * 100) <= edge ? 0.9 : 0.1);

  it('阶跃功效 → 恰好是最大的达标率比;最强效应也达不到 → null', () => {
    const out = fc.check(
      fc.property(fc.integer({ min: 0, max: 99 }), (edge) => {
        return searchMde(stepPower(edge), 0.8) === (edge === 0 ? null : edge / 100);
      }),
      FC,
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
  });

  it('功效不单调(两端不达标、中间达标)→ 仍找到最大达标率比', () => {
    const band = (rr: number) => (rr >= 0.2 && rr <= 0.55 ? 0.9 : 0.1);
    expect(searchMde(band, 0.8)).toBe(0.55);
  });

  it('达标区间之上还有一个达标点(同一档内)→ 取更大的那个;整段夹在两档之间的窄区间偏保守', () => {
    const two = (rr: number) => (rr <= 0.7 || (rr >= 0.77 && rr <= 0.78) ? 0.9 : 0.1);
    expect(searchMde(two, 0.8)).toBe(0.78);
    const narrow = (rr: number) => (rr >= 0.73 && rr <= 0.77 ? 0.9 : 0.1);
    expect(searchMde(narrow, 0.8)).toBeNull();
  });

  it('功效逐点更高 ⇒ MDE 的率比不更小(效应量不更大)', () => {
    const curve = fc
      .array(fc.double({ min: 0, max: 1, noNaN: true }), { minLength: 100, maxLength: 100 })
      .map((a) => [...a].sort((x, y) => y - x));
    const out = fc.check(
      fc.property(curve, fc.double({ min: 0, max: 0.5, noNaN: true }), (c, lift) => {
        const lo = searchMde((rr) => c[Math.round(rr * 100)] as number, 0.8);
        const hi = searchMde((rr) => Math.min(1, (c[Math.round(rr * 100)] as number) + lift), 0.8);
        return (hi ?? 0) >= (lo ?? 0);
      }),
      FC,
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
  });
});

describe('检出率(与误生效率同一个函数)', () => {
  // 带过度离散(φ = 3);12 次里有生效也有不生效,相等断言两类都覆盖到
  const sameInput = () => ({
    spec: specFor(profile(40, 1, 3), 0.4, 0.9),
    seed: 'v15-power:t',
    reps: 12,
    c4Bytes: 500,
    config: { ...AT_CAP, maxPerArm: 40 },
  });

  it('等于逐次 simDecide 的生效比例', () => {
    const { spec, config } = sameInput();
    const got = detectionRate(sameInput());
    let adopted = 0;
    for (let i = 0; i < 12; i++) {
      const random = seededRandom(`v15-power:t:rep:${i}`);
      const d = simDecide({
        sessions: generateSessions(spec, random),
        random,
        c4Bytes: 500,
        config,
      });
      if (d.outcome === 'adopt') adopted += 1;
    }
    expect(adopted).toBeGreaterThan(0);
    expect(adopted).toBeLessThan(12);
    expect([got.adopted, got.rate]).toEqual([adopted, adopted / 12]);
  });

  it('同种子同结果', () => {
    expect(detectionRate(sameInput())).toEqual(detectionRate(sameInput()));
  });

  it('真率比 = 1 时很少生效', () => {
    expect(power(1, 60, 8)).toBeLessThanOrEqual(0.2);
  });

  it('强效应时常生效', () => {
    expect(power(0.3, 60, 8)).toBeGreaterThanOrEqual(0.6);
  });

  it('功效随每组会话数增大不降', () => {
    expect(power(0.4, 80, 8)).toBeGreaterThan(power(0.4, 20, 8));
  });

  it('功效随对照发生率增大不降', () => {
    expect(power(0.4, 40, 8, 1.5)).toBeGreaterThan(power(0.4, 40, 8, 0.3));
  });

  it('功效随过度离散增大不升', () => {
    expect(power(0.4, 40, 12, 1, 0)).toBeGreaterThan(power(0.4, 40, 12, 1, 3));
  });

  it('重试链未测不当作 0:全部未测 → C2 不可判,恒不生效', () => {
    const input = {
      spec: specFor(profile(40), 0.3, 0.9),
      seed: 'v15-power:t',
      reps: 8,
      c4Bytes: 500,
      config: { ...AT_CAP, maxPerArm: 40 },
    };
    expect(detectionRate(input).adopted).toBeGreaterThan(0);
    expect(detectionRate({ ...input, retryMeasured: 0 }).adopted).toBe(0);
  });

  it('喂给判定的未测重试链是 null 而不是 0;已测的取值原样', () => {
    const spy = vi.mocked(simDecide);
    spy.mockClear();
    const input = {
      spec: specFor(profile(20), 1, 0.9),
      seed: 'v15-power:mask',
      reps: 1,
      c4Bytes: 500,
      config: { ...AT_CAP, maxPerArm: 20 },
    };
    for (const retryMeasured of [1, 0.5, 0]) detectionRate({ ...input, retryMeasured });
    expect(spy).toHaveBeenCalledTimes(3);
    const [full = [], half = [], none = []] = spy.mock.calls.map(([call]) =>
      call.sessions.map((s) => s.retry_chain_max),
    );
    expect([full.length, half.length, none.length]).toEqual([40, 40, 40]);
    expect(full).not.toContain(null);
    expect(none).toEqual(Array.from({ length: 40 }, () => null));
    const kept = half.flatMap((v, i) => (v === null ? [] : [[v, full[i]]]));
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(40);
    for (const [got, original] of kept) expect(got).toBe(original);
  });

  it('clusterMde:同种子同结果', () => {
    const opts = { ...OPTS, reps: 2, config: AT_CAP };
    const a = clusterMde(profile(30), 30, 'v15-power:mde', opts);
    // 功效不全为 0,下面的相等才有内容
    expect(a.reference[0]?.mde_rr).not.toBeNull();
    expect(clusterMde(profile(30), 30, 'v15-power:mde', opts)).toEqual(a);
  });

  it('clusterMde:每组 0 个会话 → 不可检', () => {
    expect(clusterMde(profile(0), 0, 'v15-power:mde', { ...OPTS, reps: 2 })).toEqual({
      mde_rr: null,
      power_at_target_rr: 0,
      reference: [
        { target: 0.5, mde_rr: null },
        { target: 0.9, mde_rr: null },
      ],
    });
  });
});

describe('估计与上限', () => {
  it('过度离散 = 矩估计;不足泊松记 0', () => {
    // 均值 2,样本方差 (4+4+4+4)/3 = 16/3,φ = (16/3 − 2) / 4
    const got = estimateRate([0, 4, 0, 4]);
    expect(got.rate).toBe(2);
    expect(got.dispersion).toBeCloseTo(5 / 6, 12);
    expect(estimateRate([2, 2, 2]).dispersion).toBe(0);
    expect(estimateRate([])).toEqual({ rate: 0, dispersion: 0 });
    const spec = specFor({ ...profile(10), primary: got }, 0.5, 0.9);
    expect(spec.primary).toEqual({ control_rate: 2, rate_ratio: 0.5, dispersion: got.dispersion });
  });

  it('历史门槛:恰好 30 天、120 个资格会话即够,各少一即不够', () => {
    expect(historySufficient(120, 30)).toBe(true);
    expect(historySufficient(119, 30)).toBe(false);
    expect(historySufficient(120, 29)).toBe(false);
  });

  it('画像:未测的重试链不进发生率,实测 0 算已测', () => {
    const row = (retry: number | null) => ({
      agent: 'claude' as const,
      project: 'p',
      primary: 0,
      c1: 0,
      c3: 0,
      retry_chain_max: retry,
      tool_calls: 1,
    });
    const got = profileOf([row(null), row(0), row(4), row(null)], 2);
    expect([got.retry_measured, got.retry_chain.rate]).toEqual([0.5, 2]);
  });

  it('每组会话数不超过上限,流量不足时按 90 天两组平分', () => {
    const out = fc.check(
      fc.property(fc.nat(100_000), fc.integer({ min: 1, max: 400 }), (sessions, days) => {
        const n = armCapacity(sessions, days);
        return n <= RSI_MAX_SESSIONS_PER_ARM && n <= (sessions * 90) / days / 2;
      }),
      FC,
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
    expect(armCapacity(10_000, 30)).toBe(RSI_MAX_SESSIONS_PER_ARM);
    expect(armCapacity(100, 90)).toBe(50);
  });

  it('层分配:合计恰为每组会话数', () => {
    const out = fc.check(
      fc.property(
        fc.array(fc.constantFrom('a', 'b', 'c', 'd'), { minLength: 1, maxLength: 60 }),
        fc.nat(120),
        (projects, perArm) => {
          const strata = allocateStrata(
            projects.map((project) => ({
              agent: 'claude' as const,
              project,
              primary: 0,
              c1: 0,
              c3: 0,
              retry_chain_max: null,
              tool_calls: 0,
            })),
            perArm,
          );
          return (
            strata.reduce((a, s) => a + s.n_treat, 0) === perArm &&
            strata.every((s) => s.n_treat === s.n_control)
          );
        },
      ),
      FC,
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
  });
});

describe('非劣效界限可达性', () => {
  const at = (...ks: number[]) => ks.map((k) => gridValue('c1', k));

  it('目标界限可达 → 不改;不可达 → 最小可达网格点;超封顶 → 不可用', () => {
    expect(niResult('c1', at(5, 5, 5, 5, 30))).toEqual({
      target_bound: 1.15,
      power_at_rr_one: 0.8,
      calibrated_bound: 1.15,
      usable: true,
    });
    const moved = niResult('c1', at(10, 11, 13, 18, 18));
    expect(moved.power_at_rr_one).toBe(0.6);
    expect(moved.calibrated_bound).toBe(gridValue('c1', 19));
    expect(moved.usable).toBe(true);
    const capped = niResult('c1', at(40, 40, 40, 40, 40));
    expect(capped.calibrated_bound).toBe(gridValue('c1', 41));
    expect(capped.usable).toBe(false);
  });

  it('不可判的试验算达不到', () => {
    expect(niResult('c3', [null, null, 1])).toMatchObject({
      calibrated_bound: null,
      usable: false,
    });
  });
});

describe('整个研究', () => {
  // 这组用例只核组装(状态、排序、每组会话数、非劣效是否给出、输出脱敏),不核功效数值:
  // 正向查看的事件门槛设到达不到,省掉区间反演;判定路径由上面的 detectionRate 用例覆盖。
  const study = async (sessions: number, days: number, preset: unknown[] = []) =>
    powerStudy(
      await loadSimHistory(sourceOf(historyRows(sessions, days), preset), { sinceIso: SINCE }),
      {
        ...OPTS,
        reps: 2,
        config: { ...AT_CAP, permutations: 49, minControlEvents: 1_000_000 },
      },
    );

  it('历史跨度不足 → insufficient_history,不外推,非劣效缺', async () => {
    const s = await study(200, 20);
    expect(s.clusters.length).toBeGreaterThan(0);
    for (const c of s.clusters)
      expect([c.status, c.mde_rr, c.power_at_target_rr]).toEqual([
        'insufficient_history',
        null,
        null,
      ]);
    expect(s.noninferiority).toBeNull();
    expect(s.channel_usable).toBe(false);
  });

  it('聚类会话数不足 → insufficient_history', async () => {
    const s = await study(100, 40);
    expect(s.clusters.map((c) => c.status)).toContain('insufficient_history');
    expect(s.clusters.every((c) => c.status === 'insufficient_history')).toBe(true);
  });

  it('历史够 → 给出每个常见聚类的功效与三项非劣效;overlaps_preset 排在后面单列;输出不含签名与项目名', async () => {
    const tool = { kind: 'tool', tool_name: 'Bash', tool_error_class: 'timeout' };
    const s = await study(160, 40, [tool]);
    expect(s.clusters.map((c) => [c.status, c.overlaps_preset])).toEqual([
      ['ok', false],
      ['ok', true],
    ]);
    for (const c of s.clusters) {
      expect(c.arm_sessions).toBe(RSI_MAX_SESSIONS_PER_ARM);
      expect(c.power_at_target_rr).not.toBeNull();
    }
    expect(Object.keys(s.noninferiority ?? {})).toEqual(['c1', 'c2', 'c3']);
    const text = JSON.stringify(s);
    for (const leak of ['Bash', 'timeout', 'pnpm', 'p1', 'p2']) expect(text).not.toContain(leak);
  });
});
