/**
 * V1.5 块 h:结论引擎与读取侧交叉核对(docs/contracts.md R21-25.4、R21-25.7)。全部合成数据。
 * 变异锚点:`verdict_any_to_all`、`verdict_missing_input_passes`、`verdict_ignores_breaker_clean`、`verdict_ignores_cp_upper`、
 * `verdict_ignores_power_target`。
 */
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  RSI_CALIB_CRITERIA,
  RSI_CALIB_REPS,
  RsiCalibReportSchema,
} from '../../../src/contracts/rsi.js';
import { clopperPearsonUpper } from '../../../src/rsi/calib/null-sim.js';
import { renderCalibText } from '../../../src/rsi/calib/render.js';
import {
  APPENDIX_COMPLETE,
  conclude,
  crossCheck,
  deriveCriteria,
  type CalibDetails,
  type VerdictContext,
} from '../../../src/rsi/calib/verdict.js';
import { PASSING_CTX, forgedOpen, passingDetails, reportOf } from './h-fixture.js';

const run = (d: CalibDetails, ctx: VerdictContext = PASSING_CTX) => {
  const criteria = deriveCriteria(d, ctx);
  return { criteria, ...conclude(criteria, d) };
};
const statusOf = (d: CalibDetails, id: string, ctx: VerdictContext = PASSING_CTX): string =>
  deriveCriteria(d, ctx).find((c) => c.id === id)?.status ?? 'absent';
const patch = (f: (d: CalibDetails) => void): CalibDetails => {
  const d = passingDetails();
  f(d);
  return d;
};

describe('结论引擎:全部达标才可考虑开启', () => {
  it('基线 8 项全 pass → complete + consider_open(附录齐全时),且过 schema 与读取侧核对', () => {
    const r = reportOf(passingDetails());
    expect(r.criteria.map((c) => c.status)).toEqual(RSI_CALIB_CRITERIA.map(() => 'pass'));
    expect(r.verdict).toBe('consider_open_pending_owner');
    expect(RsiCalibReportSchema.safeParse(r).success).toBe(true);
    expect(crossCheck(r, { appendixComplete: true })).toEqual([]);
  });

  it('生产缺省附录不齐 → 保持关闭;读取侧拒绝声称附录通过的报告', () => {
    expect(APPENDIX_COMPLETE).toBe(false);
    const r = run(passingDetails(), { ...PASSING_CTX, appendixComplete: false });
    expect(r.verdict).toBe('decide_stays_closed');
    expect(r.status).toBe('complete');
    expect(crossCheck(reportOf(passingDetails()))).toEqual(['appendix_complete', 'verdict']);
  });

  const broken: Array<[string, string, (d: CalibDetails) => void]> = [
    [
      'record_period',
      '熔断不干净',
      (d) => {
        d.record_period.breaker_clean = false;
      },
    ],
    [
      'record_period',
      '天数不足',
      (d) => {
        d.record_period.utc_days = 29;
      },
    ],
    [
      'record_period',
      '有观测会话不足',
      (d) => {
        d.record_period.observed_sessions = 149;
      },
    ],
    [
      'record_period',
      '随机日不足',
      (d) => {
        d.record_period.random_days = 9;
      },
    ],
    [
      'false_adopt_rate',
      '严格无效果上界超限',
      (d) => {
        d.false_adopt!.strict_null = {
          adopted: 400,
          cp_upper: clopperPearsonUpper(400, RSI_CALIB_REPS),
        };
      },
    ],
    [
      'false_adopt_rate',
      '报告的上界被写小,由 adopted / reps 重算仍超限',
      (d) => {
        d.false_adopt!.strict_null = { adopted: 400, cp_upper: 0.01 };
      },
    ],
    [
      'false_adopt_rate',
      '报告的上界高于由 adopted / reps 重算值,以高者为准',
      (d) => {
        d.false_adopt!.strict_null.cp_upper = 0.2;
      },
    ],
    [
      'false_adopt_batch_rollback',
      '回滚比例不足',
      (d) => {
        for (const h of d.false_adopt!.hidden_harm) h.rolled_back = 9;
      },
    ],
    [
      'mde',
      '功效低于目标',
      (d) => {
        d.power[0]!.power_at_target_rr = 0.79;
      },
    ],
    [
      'mde',
      '只有与预置重叠的聚类达标',
      (d) => {
        d.power[0]!.overlaps_preset = true;
      },
    ],
    [
      'noninferiority_reachable',
      '一项不可用',
      (d) => {
        d.noninferiority!.c3 = { ...d.noninferiority!.c3, usable: false };
      },
    ],
    [
      'noninferiority_reachable',
      '目标界限上功效不足却把目标当校准值',
      (d) => {
        d.noninferiority!.c1.power_at_rr_one = 0.5;
      },
    ],
    [
      'label_validity',
      '标签不可用',
      (d) => {
        d.label.conclusion = 'unusable';
      },
    ],
    [
      'missingness',
      '缺失不可忽略',
      (d) => {
        d.missingness = { conclusion: 'non_negligible', p: 0.01 };
      },
    ],
  ];
  it.each(broken)('%s:%s → 保持关闭;硬写成开启的报告被读取侧识破', (id, _why, f) => {
    const d = patch(f);
    expect(statusOf(d, id)).toBe('fail');
    expect(run(d).verdict).toBe('decide_stays_closed');
    expect(crossCheck(forgedOpen(d), { appendixComplete: true })).toContain(id);
    expect(crossCheck(forgedOpen(d), { appendixComplete: true })).toContain('verdict');
  });

  const absent: Array<[string, (d: CalibDetails) => void]> = [
    [
      'false_adopt_rate',
      (d) => {
        d.false_adopt = null;
      },
    ],
    [
      'false_adopt_rate',
      (d) => {
        d.false_adopt!.reps = RSI_CALIB_REPS - 1;
      },
    ],
    [
      'false_adopt_batch_rollback',
      (d) => {
        d.false_adopt!.reps = RSI_CALIB_REPS - 1;
      },
    ],
    [
      'false_adopt_batch_rollback',
      (d) => {
        for (const h of d.false_adopt!.hidden_harm)
          Object.assign(h, { adopted: 0, cp_upper: 0, rolled_back: 0 });
        d.false_adopt!.hidden_harm.pop();
      },
    ],
    [
      'mde',
      (d) => {
        d.power = [];
      },
    ],
    [
      'noninferiority_reachable',
      (d) => {
        d.noninferiority = null;
      },
    ],
    [
      'label_validity',
      (d) => {
        d.label = { conclusion: null, negative_control_sig_share: null, split_spearman: null };
      },
    ],
    [
      'missingness',
      (d) => {
        d.missingness = { conclusion: null, p: null };
      },
    ],
    [
      'record_period',
      (d) => {
        d.record_period.start_at = null;
      },
    ],
  ];
  it.each(absent)('缺输入 %s → missing、incomplete、保持关闭', (id, f) => {
    const d = patch(f);
    expect(statusOf(d, id)).toBe('missing');
    const r = run(d);
    expect(r.status).toBe('incomplete');
    expect(r.verdict).toBe('decide_stays_closed');
  });

  it('规模不足(预览)或记录期输入读不到:依赖它的项 missing', () => {
    const small = run(passingDetails(), { ...PASSING_CTX, fullScale: false });
    expect(small.status).toBe('incomplete');
    expect(small.verdict).toBe('decide_stays_closed');
    expect(
      statusOf(passingDetails(), 'record_period', { ...PASSING_CTX, recordKnown: false }),
    ).toBe('missing');
  });

  const noAdopt = (h: { adopted: number; cp_upper: number; rolled_back: number }): void =>
    void Object.assign(h, {
      adopted: 0,
      cp_upper: clopperPearsonUpper(0, RSI_CALIB_REPS),
      rolled_back: 0,
    });

  it('零误生效的格不参与回滚比例:其余格达标 → pass;其余格回滚 < 0.5 → fail', () => {
    const id = 'false_adopt_batch_rollback';
    const good = patch((d) => noAdopt(d.false_adopt!.hidden_harm[1]!));
    const criterion = deriveCriteria(good, PASSING_CTX).find((c) => c.id === id);
    expect([criterion?.status, criterion?.value]).toEqual(['pass', 0.6]);
    const bad = patch((d) => {
      noAdopt(d.false_adopt!.hidden_harm[1]!);
      for (const h of d.false_adopt!.hidden_harm) h.rolled_back = Math.min(9, h.adopted);
    });
    expect(statusOf(bad, id)).toBe('fail');
    expect(run(bad).verdict).toBe('decide_stays_closed');
  });

  it('所有格零误生效:误生效率通过 → 空真 pass、报告写明、读取侧一致;误生效率不过 → 不记 pass', () => {
    const id = 'false_adopt_batch_rollback';
    const zero = patch((d) => d.false_adopt!.hidden_harm.forEach(noAdopt));
    const criterion = deriveCriteria(zero, PASSING_CTX).find((c) => c.id === id);
    expect([criterion?.status, criterion?.value]).toEqual(['pass', null]);
    const report = reportOf(zero);
    expect(report.status).toBe('complete');
    expect(RsiCalibReportSchema.safeParse(report).success).toBe(true);
    expect(crossCheck(report, { appendixComplete: true })).toEqual([]);
    const line = 'false_adopt_batch_rollback: 0 个误生效,回滚比例无定义(空真)';
    expect(renderCalibText(report)).toContain(line);
    expect(renderCalibText(reportOf(passingDetails()))).not.toContain(line);

    const rateFails = patch((d) => {
      d.false_adopt!.hidden_harm.forEach(noAdopt);
      d.false_adopt!.strict_null = {
        adopted: 400,
        cp_upper: clopperPearsonUpper(400, RSI_CALIB_REPS),
      };
    });
    expect(statusOf(rateFails, id)).toBe('missing');
    expect(run(rateFails).verdict).toBe('decide_stays_closed');
  });

  it('超限批次 → fail(即使总比例不超)', () => {
    expect(
      statusOf(passingDetails(), 'false_adopt_batch_rollback', { ...PASSING_CTX, batchOver: 1 }),
    ).toBe('fail');
  });

  it('conclude:单项非 pass 不能被其余通过项盖住', () => {
    const d = passingDetails();
    const all = deriveCriteria(d, PASSING_CTX);
    for (let i = 0; i < all.length; i++) {
      for (const status of ['fail', 'missing'] as const) {
        const one = all.map((c, k) => (k === i ? { ...c, status } : c));
        expect(conclude(one, d).verdict).toBe('decide_stays_closed');
      }
    }
    // 判据全 pass 但记录期没有起点(判据与明细不同源):仍不得开启
    const noStart = patch((x) => {
      x.record_period.start_at = null;
    });
    expect(conclude(all, noStart).verdict).toBe('decide_stays_closed');
  });
});

describe('属性:任一判据不满足 ⇒ decide_stays_closed', () => {
  const prob = fc.double({ min: 0, max: 1, noNaN: true });
  const count = fc.integer({ min: 0, max: 400 });
  const pick = <T>(good: T, any: fc.Arbitrary<T>): fc.Arbitrary<T> =>
    fc.oneof({ weight: 6, arbitrary: fc.constant(good) }, { weight: 1, arbitrary: any });

  const base = passingDetails();
  const details: fc.Arbitrary<CalibDetails> = fc.record({
    record_period: fc.record({
      start_at: pick(base.record_period.start_at, fc.constant(null)),
      utc_days: pick(31, count),
      observed_sessions: pick(160, count),
      random_days: pick(12, fc.integer({ min: 0, max: 40 })),
      breaker_clean: pick(true, fc.boolean()),
    }),
    false_adopt: pick(
      base.false_adopt,
      fc.option(
        fc.record({
          reps: fc.constantFrom(RSI_CALIB_REPS, 10),
          strict_null: fc.record({ adopted: count, cp_upper: prob }),
          hidden_harm: fc.array(
            fc.record({
              rr: fc.constantFrom(1.1, 1.2, 1.3),
              adopted: count,
              rolled_back: count,
              cp_upper: prob,
            }),
            { maxLength: 3 },
          ),
        }),
      ),
    ),
    power: pick(
      base.power,
      fc.array(
        fc.record({
          cluster: fc.constant('abcdef012345'),
          overlaps_preset: fc.boolean(),
          sessions_per_arm: fc.integer({ min: 0, max: 120 }),
          status: fc.constantFrom('ok' as const, 'insufficient_history' as const),
          mde_rr: fc.constant(null),
          power_at_target_rr: fc.option(prob),
        }),
        { maxLength: 3 },
      ),
    ),
    noninferiority: pick(base.noninferiority, fc.constant(null)),
    label: pick(
      base.label,
      fc.record({
        conclusion: fc.option(fc.constantFrom('usable', 'unusable', 'inconclusive' as const)),
        negative_control_sig_share: fc.option(prob),
        split_spearman: fc.option(prob),
      }),
    ),
    missingness: pick(
      base.missingness,
      fc.record({
        conclusion: fc.option(
          fc.constantFrom(
            'negligible',
            'non_negligible',
            'not_applicable',
            'inconclusive' as const,
          ),
        ),
        p: fc.option(prob),
      }),
    ),
  }) as fc.Arbitrary<CalibDetails>;
  const context: fc.Arbitrary<VerdictContext> = fc.record({
    fullScale: pick(true, fc.boolean()),
    appendixComplete: pick(true, fc.boolean()),
    batchOver: pick<number | null>(0, fc.option(count)),
    recordKnown: pick(true, fc.boolean()),
  });

  it('任意明细与上下文', () => {
    // 用 check 而不是 assert:反例要红在 AssertionError 上,而不是 fast-check 抛的普通 Error
    const checked = fc.check(
      fc.property(details, context, (d, ctx) => {
        const r = run(d, ctx);
        if (r.criteria.some((c) => c.status !== 'pass'))
          expect(r.verdict).toBe('decide_stays_closed');
        if (r.criteria.some((c) => c.status === 'missing')) expect(r.status).toBe('incomplete');
        // 三个负例:任何组合下都不得开启
        const bad =
          !d.record_period.breaker_clean ||
          (d.false_adopt !== null && d.false_adopt.strict_null.cp_upper > 0.05) ||
          !d.power.some((c) => (c.power_at_target_rr ?? 0) >= 0.8);
        if (bad) expect(r.verdict).toBe('decide_stays_closed');
      }),
      { numRuns: 500, seed: 20261222 },
    );
    expect(checked.failed, fc.defaultReportMessage(checked)).toBe(false);
  });
});
