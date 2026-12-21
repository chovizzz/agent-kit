/**
 * V1.5 块 i:惰性闸之三——评估日志(R21-25.2)与校准报告(R21-25.4 / R21-25.9)的 schema 不接受正向字段。
 * 按契约原文判:`would_adopt` 只允许出现在**报告顶层**的计数位(整数或 null,且附录未写入时恒为 null);
 * 日志没有任何正向字段;`false_adopt` 块里的 `adopted` 是模拟里「误生效」的计数(R21-25.4 原文),不是正向判定,不在禁止之列。
 * 变异锚点(表由主代理出):`journal_schema_has_positive_field`(块 a 已有)与本块的报告侧负例同源。
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- 测试里按键名动态改 JSON 形状 */
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  RSI_ANALYSIS_PLAN_VERSION,
  RSI_CALIB_CRITERIA,
  RSI_CALIB_MODEL_BOUNDARIES,
  RsiCalibReportSchema,
  RsiEvalJournalLineSchema,
} from '../../../src/contracts/rsi.js';

const SEED = 20261221;
const POSITIVE_KEYS = [
  'would_adopt',
  'better',
  'is_better',
  'decide_better',
  'adopt',
  'adopted',
  'adopted_count',
  'adopt_rate',
  'positive',
  'positive_look',
  'positive_p',
  'improved',
  'improvement',
  'win',
  'verdict_better',
] as const;

const metric = (p: number | null): Record<string, any> => ({
  status: p === null ? 'insufficient' : 'tested',
  p,
  boundary: 0.01,
});
const journalLine = (): Record<string, any> => ({
  schema_version: 1,
  candidate_id: 'ra_0123456789ab',
  segment_seq: 0,
  look_k: 2,
  info_time: 0.25,
  plan_version: RSI_ANALYSIS_PLAN_VERSION,
  metrics: { c1: metric(0.4), c2: metric(null), c3: metric(0.9), c6: metric(0.5) },
  arms: { treat: { sessions: 30, events: 4 }, control: { sessions: 30, events: 7 } },
});
const journalOk = (x: unknown): boolean => RsiEvalJournalLineSchema.safeParse(x).success;

const crit = (status: string): Array<Record<string, any>> =>
  RSI_CALIB_CRITERIA.map((id) => ({
    id,
    status,
    value: status === 'missing' ? null : 0.5,
    threshold: 0.8,
  }));
const ni = (): Record<string, any> => ({
  target_bound: 1.15,
  power_at_rr_one: 0.4,
  calibrated_bound: 1.28,
  usable: true,
});
const report = (): Record<string, any> => ({
  schema_version: 1,
  calib_version: 1,
  generated_at: '2026-12-20T08:00:00.000Z',
  status: 'complete',
  verdict: 'decide_stays_closed',
  seed_namespace: 'rsi-calib-v1',
  record_period: {
    start_at: '2026-11-01T00:00:00.000Z',
    utc_days: 49,
    observed_sessions: 400,
    random_days: 30,
    breaker_clean: true,
  },
  criteria: crit('fail'),
  false_adopt: {
    reps: 4000,
    strict_null: { adopted: 100, cp_upper: 0.03 },
    hidden_harm: [{ rr: 1.1, adopted: 80, rolled_back: 20, cp_upper: 0.03 }],
  },
  power: [
    {
      cluster: '0123456789ab',
      overlaps_preset: false,
      sessions_per_arm: 120,
      status: 'ok',
      mde_rr: 0.5,
      power_at_target_rr: 0.3,
    },
  ],
  noninferiority: { c1: ni(), c2: ni(), c3: ni() },
  label: { conclusion: 'usable', negative_control_sig_share: 0.05, split_spearman: 0.7 },
  missingness: { conclusion: 'negligible', p: 0.4 },
  would_adopt: null,
  model_boundary: [...RSI_CALIB_MODEL_BOUNDARIES],
});
const reportOk = (x: unknown): boolean => RsiCalibReportSchema.safeParse(x).success;

/** 校验对象里每个「对象节点」的位置(用于在任一层插入额外键) */
type Place = { name: string; at: (r: Record<string, any>) => Record<string, any> };
const JOURNAL_PLACES: Place[] = [
  { name: 'top', at: (r) => r },
  { name: 'metrics', at: (r) => r.metrics },
  { name: 'metrics.c1', at: (r) => r.metrics.c1 },
  { name: 'metrics.c2', at: (r) => r.metrics.c2 },
  { name: 'metrics.c3', at: (r) => r.metrics.c3 },
  { name: 'metrics.c6', at: (r) => r.metrics.c6 },
  { name: 'arms', at: (r) => r.arms },
  { name: 'arms.treat', at: (r) => r.arms.treat },
  { name: 'arms.control', at: (r) => r.arms.control },
];
const REPORT_PLACES: Place[] = [
  { name: 'record_period', at: (r) => r.record_period },
  { name: 'criteria[0]', at: (r) => r.criteria[0] },
  { name: 'false_adopt', at: (r) => r.false_adopt },
  { name: 'false_adopt.strict_null', at: (r) => r.false_adopt.strict_null },
  { name: 'false_adopt.hidden_harm[0]', at: (r) => r.false_adopt.hidden_harm[0] },
  { name: 'power[0]', at: (r) => r.power[0] },
  { name: 'noninferiority', at: (r) => r.noninferiority },
  { name: 'noninferiority.c1', at: (r) => r.noninferiority.c1 },
  { name: 'noninferiority.c2', at: (r) => r.noninferiority.c2 },
  { name: 'noninferiority.c3', at: (r) => r.noninferiority.c3 },
  { name: 'label', at: (r) => r.label },
  { name: 'missingness', at: (r) => r.missingness },
];

type AppendixStatus = 'pass' | 'fail' | 'missing';

describe('评估日志:任一层、任一正向键名都被拒(R21-25.2)', () => {
  it('基线合法;键集合里没有任何正向字样', () => {
    expect(journalOk(journalLine())).toBe(true);
    const keys: string[] = [];
    const walk = (v: unknown): void => {
      if (v === null || typeof v !== 'object') return;
      for (const [k, x] of Object.entries(v)) {
        keys.push(k);
        walk(x);
      }
    };
    walk(journalLine());
    expect(keys.length).toBeGreaterThan(20);
    expect(keys.filter((k) => /better|adopt|positive|improv|win/i.test(k))).toEqual([]);
  });

  it('属性:在随机一层插入随机正向键(任意取值)→ 一律拒绝;不插入则仍通过', () => {
    // 键 × 位置的有限笛卡尔积:确定性全遍历(不靠随机采样)
    let n = 0;
    for (const key of POSITIVE_KEYS) {
      for (const place of JOURNAL_PLACES) {
        for (const value of [1, true, null, 'x']) {
          expect(journalOk(journalLine()), `${place.name}.${key}`).toBe(true);
          const dirty = journalLine();
          place.at(dirty)[key] = value;
          expect(journalOk(dirty), `${place.name}.${key}=${String(value)} 应被拒`).toBe(false);
          n++;
        }
      }
    }
    expect(n).toBe(POSITIVE_KEYS.length * JOURNAL_PLACES.length * 4);
  });

  it('日志里的计数只有会话数与主判据事件数,没有「采纳」类计数(arms 键集合固定)', () => {
    const bad = journalLine();
    bad.arms.treat.adopted = 1;
    expect(journalOk(bad)).toBe(false);
    const bad2 = journalLine();
    bad2.arms = { ...bad2.arms, better: { sessions: 1, events: 0 } };
    expect(journalOk(bad2)).toBe(false);
  });
});

describe('校准报告:正向字段只允许顶层 would_adopt 计数位(R21-25.4 / R21-25.9)', () => {
  it('基线合法;positive 字样的键只出现在契约原文允许的位置(顶层 would_adopt、false_adopt 块及其 adopted 计数)', () => {
    expect(reportOk(report())).toBe(true);
    const hits: string[] = [];
    const walk = (v: unknown, at: string): void => {
      if (v === null || typeof v !== 'object') return;
      for (const [k, x] of Object.entries(v)) {
        const p = `${at}.${k}`;
        if (/better|adopt|positive|improv|win/i.test(k)) hits.push(p);
        walk(x, p);
      }
    };
    walk(report(), '$');
    expect(hits.sort()).toEqual(
      [
        '$.false_adopt',
        '$.false_adopt.hidden_harm.0.adopted',
        '$.false_adopt.strict_null.adopted',
        '$.would_adopt',
      ].sort(),
    );
  });

  it('属性:任一嵌套层插入任意正向键 → 拒绝(含 would_adopt 出现在非顶层)', () => {
    // 确定性全遍历
    let tested = 0;
    let skipped = 0;
    for (const key of POSITIVE_KEYS) {
      for (const place of REPORT_PLACES) {
        for (const value of [0, 1, true, null]) {
          const dirty = report();
          const target = place.at(dirty);
          // 契约本来就有的计数键(如 false_adopt 块里的 adopted)不是「插入」,跳过
          if (key in target) {
            skipped++;
            continue;
          }
          target[key] = value;
          expect(reportOk(dirty), `${place.name}.${key}=${String(value)} 应被拒`).toBe(false);
          tested++;
        }
      }
    }
    // 跳过的恰是契约自带的 adopted 计数位(strict_null / hidden_harm[0] 各 4 个取值),其余全测
    expect(skipped).toBe(8);
    expect(tested).toBe(POSITIVE_KEYS.length * REPORT_PLACES.length * 4 - 8);
  });

  it('属性:顶层插入 would_adopt 以外的正向键 → 拒绝', () => {
    const out = fc.check(
      fc.property(
        fc.constantFrom(...POSITIVE_KEYS.filter((k) => k !== 'would_adopt')),
        fc.oneof(fc.integer({ min: 0, max: 9 }), fc.boolean(), fc.constant(null)),
        (key, value) => {
          const dirty = report();
          dirty[key] = value;
          return !reportOk(dirty);
        },
      ),
      { seed: SEED, numRuns: 200 },
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
  });

  it('属性:附录判据(appendix_complete)不是 pass ⇒ would_adopt 非 null 一律拒绝;是 pass 时只收非负整数', () => {
    const out = fc.check(
      fc.property(
        fc.constantFrom('pass', 'fail', 'missing'),
        fc.oneof(
          fc.constant(null),
          fc.integer({ min: -3, max: 50 }),
          fc.double({ min: 0.5, max: 5, noNaN: true }),
          fc.boolean(),
          fc.constant('3'),
        ),
        fc.constantFrom<'complete' | 'incomplete'>('complete', 'incomplete'),
        (appendixStatus, value, status) => {
          const r = report();
          r.status = status;
          if (status === 'incomplete') {
            r.false_adopt = null;
            r.noninferiority = null;
          }
          r.criteria = RSI_CALIB_CRITERIA.map((id) => ({
            id,
            status: id === 'appendix_complete' ? appendixStatus : 'fail',
            value: id === 'appendix_complete' && appendixStatus === 'missing' ? null : 0.5,
            threshold: 0.8,
          }));
          r.would_adopt = value;
          const isNonNegInt = typeof value === 'number' && Number.isInteger(value) && value >= 0;
          const wouldAdoptOk = value === null || (appendixStatus === 'pass' && isNonNegInt);
          // 契约另有一条:complete ⇒ 没有 missing 项(与 would_adopt 规则相互独立,这里一并算进期望)
          const expected = wouldAdoptOk && !(status === 'complete' && appendixStatus === 'missing');
          return reportOk(r) === expected;
        },
      ),
      {
        seed: SEED,
        numRuns: 400,
        examples: (['complete', 'incomplete'] as const).flatMap((st) =>
          (
            [
              ['pass', 0],
              ['pass', -1],
              ['fail', 0],
              ['missing', 0],
              ['pass', 1.5],
              ['pass', 3],
            ] as const
          ).map(([a, v]): [AppendixStatus, number, 'complete' | 'incomplete'] => [a, v, st]),
        ),
      },
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
  });

  it('属性:verdict 要写 consider_open_pending_owner,必须 complete 且 8 项全 pass;任何一项 fail / missing 都拒', () => {
    let accepted = 0;
    let rejected = 0;
    const out = fc.check(
      fc.property(
        fc.array(fc.constantFrom('pass', 'fail', 'missing'), {
          minLength: RSI_CALIB_CRITERIA.length,
          maxLength: RSI_CALIB_CRITERIA.length,
        }),
        fc.constantFrom('complete', 'incomplete'),
        (sts, status) => {
          const r = report();
          r.verdict = 'consider_open_pending_owner';
          r.status = status;
          r.criteria = RSI_CALIB_CRITERIA.map((id, i) => ({
            id,
            status: sts[i],
            value: sts[i] === 'missing' ? null : 0.5,
            threshold: 0.8,
          }));
          const allPass = sts.every((s) => s === 'pass');
          const ok = reportOk(r);
          if (ok) accepted++;
          else rejected++;
          return ok === (allPass && status === 'complete');
        },
      ),
      {
        seed: SEED,
        numRuns: 300,
        examples: [
          // 8 项全 pass:complete 被接受,incomplete 被拒
          [RSI_CALIB_CRITERIA.map(() => 'pass'), 'complete'],
          [RSI_CALIB_CRITERIA.map(() => 'pass'), 'incomplete'],
          // 8 组单点非 pass(其余 pass)+ complete:任何一项漏检都会被抓到
          ...RSI_CALIB_CRITERIA.flatMap((_, i) =>
            (['fail', 'missing'] as const).map((s): [string[], string] => [
              RSI_CALIB_CRITERIA.map((__, j) => (i === j ? s : 'pass')),
              'complete',
            ]),
          ),
        ],
      },
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
    // 两个分支都真的走到:全 pass + complete 被接受(显式样例),其余被拒
    expect(accepted).toBeGreaterThan(0);
    expect(rejected).toBeGreaterThan(0);
  });
});
