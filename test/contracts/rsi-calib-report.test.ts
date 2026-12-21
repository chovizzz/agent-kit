/**
 * §21.25 a2:校准报告 schema(R21-25.4)与结论引擎的结构不变量(R21-25.7、R21-25.9)。
 * 变异锚点(表由主代理出):`report_schema_allows_extra_keys`、`report_verdict_open_with_failure`、`report_would_adopt_without_appendix`。
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- 测试里按键名动态改 JSON 形状 */
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  RSI_CALIB_CRITERIA,
  RSI_CALIB_CRITERION_STATUSES,
  RSI_CALIB_MODEL_BOUNDARIES,
  RsiCalibReportSchema,
} from '../../src/contracts/rsi.js';

type Crit = { id: string; status: string; value: number | null; threshold: number | null };
const crit = (status: string): Crit[] =>
  RSI_CALIB_CRITERIA.map((id) => ({
    id,
    status,
    value: status === 'missing' ? null : 0.5,
    threshold: 0.8,
  }));
// 工厂而非共享对象:额外键负例会原地改子对象,共享引用会污染后续所有夹具
const mkNi = (): Record<string, any> => ({
  target_bound: 1.15,
  power_at_rr_one: 0.4,
  calibrated_bound: 1.28,
  usable: true,
});
const ni = mkNi();
const base = (): Record<string, any> => ({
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
    {
      cluster: 'abcdef012345',
      overlaps_preset: true,
      sessions_per_arm: 10,
      status: 'insufficient_history',
      mde_rr: null,
      power_at_target_rr: null,
    },
  ],
  noninferiority: { c1: mkNi(), c2: mkNi(), c3: mkNi() },
  label: { conclusion: 'usable', negative_control_sig_share: 0.05, split_spearman: 0.7 },
  missingness: { conclusion: 'negligible', p: 0.4 },
  would_adopt: null,
  model_boundary: [...RSI_CALIB_MODEL_BOUNDARIES],
});
const ok = (r: unknown): boolean => RsiCalibReportSchema.safeParse(r).success;
const open = (): Record<string, any> => {
  const r = base();
  r.criteria = crit('pass');
  r.verdict = 'consider_open_pending_owner';
  return r;
};

describe('R21-25.4 校准报告 schema', () => {
  it('R21-25.4 合法报告通过(complete 且全 pass 才可 consider_open_pending_owner)', () => {
    expect(ok(base())).toBe(true);
    expect(ok(open())).toBe(true);
    const inc = base();
    inc.status = 'incomplete';
    inc.false_adopt = null;
    inc.noninferiority = null;
    inc.criteria = crit('missing');
    expect(ok(inc)).toBe(true);
  });

  it('R21-25.4 负例:含 path / project_key / text / excerpt 的额外键在任一层都被拒', () => {
    for (const k of ['path', 'project_key', 'text', 'excerpt', 'signature', 'tool_args']) {
      const places: Array<(r: Record<string, any>) => Record<string, any>> = [
        (r) => r,
        (r) => r.record_period,
        (r) => r.criteria[0],
        (r) => r.false_adopt,
        (r) => r.false_adopt.strict_null,
        (r) => r.false_adopt.hidden_harm[0],
        (r) => r.power[0],
        (r) => r.noninferiority,
        (r) => r.noninferiority.c1,
        (r) => r.label,
        (r) => r.missingness,
      ];
      places.forEach((at, i) => {
        const r = base();
        at(r)[k] = 'x';
        expect(ok(r), `${k}@${i}`).toBe(false);
      });
    }
  });

  it('R21-25.4 负例:聚类标识只能是 12 位十六进制短哈希(不能是签名文本 / 路径);种子命名空间受限字符集', () => {
    for (const bad of [
      '/work/proj/a.ts',
      'error: ENOENT foo',
      '0123456789abc',
      '0123456789AB',
      '',
    ]) {
      const r = base();
      r.power[0].cluster = bad;
      expect(ok(r), bad).toBe(false);
    }
    for (const bad of ['has space', 'a'.repeat(33), '/p', '']) {
      const r = base();
      r.seed_namespace = bad;
      expect(ok(r), bad).toBe(false);
    }
    const r = base();
    r.model_boundary = ['free text here'];
    expect(ok(r)).toBe(false);
    const d = base();
    d.model_boundary = [RSI_CALIB_MODEL_BOUNDARIES[0], RSI_CALIB_MODEL_BOUNDARIES[0]];
    expect(ok(d), '重复枚举项').toBe(false);
  });

  it('R21-25.4 负例:判据缺项 / 多项 / 重复 / 未知 id、版本不符、率越界、insufficient_history 带数值', () => {
    const a = base();
    a.criteria = crit('fail').slice(1);
    expect(ok(a)).toBe(false);
    const dup = base();
    dup.criteria = [...crit('fail').slice(0, 7), crit('fail')[0]];
    expect(ok(dup)).toBe(false);
    const unk = base();
    unk.criteria[0].id = 'would_adopt_rate';
    expect(ok(unk)).toBe(false);
    for (const [k, v] of [
      ['schema_version', 2],
      ['calib_version', 2],
      ['generated_at', 'yesterday'],
    ] as const) {
      const r = base();
      r[k] = v;
      expect(ok(r), k).toBe(false);
    }
    const p = base();
    p.false_adopt.strict_null.cp_upper = 1.2;
    expect(ok(p)).toBe(false);
    const h = base();
    h.power[1].mde_rr = 0.6;
    expect(ok(h)).toBe(false);
    const ms = base();
    ms.criteria[0] = { id: 'false_adopt_rate', status: 'missing', value: 0.1, threshold: 0.05 };
    expect(ok(ms)).toBe(false);
  });
});

describe('R21-25.4 报告的跨字段 fail-closed 不变量', () => {
  it('R21-25.4 负例:complete 却缺任一块结果(误生效 / 非劣效 / 标签 / 缺失)被拒;incomplete 可缺', () => {
    for (const mut of [
      (r: Record<string, any>) => (r.false_adopt = null),
      (r: Record<string, any>) => (r.noninferiority = null),
      (r: Record<string, any>) => (r.label.conclusion = null),
      (r: Record<string, any>) => (r.missingness.conclusion = null),
    ]) {
      const r = base();
      mut(r);
      expect(ok(r)).toBe(false);
      r.status = 'incomplete';
      expect(ok(r)).toBe(true);
    }
  });

  it('R21-25.4 负例:可用的非劣效校准值超封顶或为空被拒(fail-closed);不可用时可带超封顶值', () => {
    for (const [k, over] of [
      ['c1', 1.31],
      ['c2', 1.31],
      ['c3', 1.51],
    ] as const) {
      const r = base();
      r.noninferiority[k] = { ...ni, calibrated_bound: over, usable: true };
      expect(ok(r), `${k} 超封顶`).toBe(false);
      r.noninferiority[k] = { ...ni, calibrated_bound: over, usable: false };
      expect(ok(r), `${k} 不可用`).toBe(true);
      r.noninferiority[k] = { ...ni, calibrated_bound: null, usable: true };
      expect(ok(r), `${k} 空值`).toBe(false);
    }
    const edge = base();
    edge.noninferiority.c3 = { ...ni, calibrated_bound: 1.5, usable: true };
    expect(ok(edge), '恰等于封顶可用').toBe(true);
  });

  it('R21-25.4 负例:误生效计数越界(adopted > reps、rolled_back > adopted)被拒', () => {
    const a = base();
    a.false_adopt.strict_null.adopted = 4001;
    expect(ok(a)).toBe(false);
    const b = base();
    b.false_adopt.hidden_harm[0].adopted = 4001;
    expect(ok(b)).toBe(false);
    const c = base();
    c.false_adopt.hidden_harm[0].rolled_back = 81;
    expect(ok(c)).toBe(false);
  });

  it('R21-25.4 负例:功效聚类 ok 却无功效值或会话数低于历史不足门槛被拒', () => {
    const a = base();
    a.power[0].power_at_target_rr = null;
    expect(ok(a)).toBe(false);
    const b = base();
    b.power[0].sessions_per_arm = 119;
    expect(ok(b)).toBe(false);
    const c = base();
    c.power[0].mde_rr = null; // 上限内不可达:允许(MDE 为空 = 不可检)
    expect(ok(c)).toBe(true);
  });

  it('R21-25.4 负例:可考虑开启判定却无记录期起点被拒', () => {
    const r = open();
    r.record_period.start_at = null;
    expect(ok(r)).toBe(false);
  });
});

describe('R21-25.7 结论引擎的结构不变量(fail-closed)', () => {
  it('R21-25.7 任一项 fail / missing,或 status = incomplete,不得写 consider_open_pending_owner', () => {
    for (const bad of ['fail', 'missing']) {
      for (let i = 0; i < RSI_CALIB_CRITERIA.length; i++) {
        const r = open();
        r.criteria[i] = { ...r.criteria[i], status: bad, value: bad === 'missing' ? null : 1 };
        expect(ok(r), `${bad}@${i}`).toBe(false);
        r.status = 'incomplete';
        expect(ok(r), `${bad}@${i} incomplete`).toBe(false);
      }
    }
    const inc = open();
    inc.status = 'incomplete';
    expect(ok(inc)).toBe(false);
  });

  it('R21-25.4 complete 报告里任一判据 missing 都拒(结论为 decide_stays_closed 也不行)', () => {
    for (let i = 0; i < RSI_CALIB_CRITERIA.length; i++) {
      const r = base();
      r.criteria[i] = { ...r.criteria[i], status: 'missing', value: null };
      expect(ok(r), `missing@${i} complete`).toBe(false);
      r.status = 'incomplete';
      r.false_adopt = null;
      r.noninferiority = null;
      expect(ok(r), `missing@${i} incomplete`).toBe(true);
    }
  });

  it('R21-25.7 属性:任意判据状态组合 × status ⇒ 仅「complete 且全 pass」可开;decide_stays_closed 在合法组合下恒被接受', () => {
    // fc.check + expect:反例以断言失败呈现(fc.assert 抛的是普通 Error)
    const out = fc.check(
      fc.property(
        // 偏置:全 pass / 全 pass 仅一项不同 占一半,否则「complete 且全 pass」边界几乎采不到
        fc.oneof(
          fc.constant(RSI_CALIB_CRITERIA.map(() => 'pass')),
          fc
            .tuple(
              fc.nat(RSI_CALIB_CRITERIA.length - 1),
              fc.constantFrom(...RSI_CALIB_CRITERION_STATUSES),
            )
            .map(([i, s]) => RSI_CALIB_CRITERIA.map((_, j) => (j === i ? s : 'pass'))),
          fc.array(fc.constantFrom(...RSI_CALIB_CRITERION_STATUSES), {
            minLength: RSI_CALIB_CRITERIA.length,
            maxLength: RSI_CALIB_CRITERIA.length,
          }),
        ),
        fc.constantFrom('complete', 'incomplete'),
        fc.constantFrom('decide_stays_closed', 'consider_open_pending_owner'),
        (sts, status, verdict) => {
          const r = base();
          r.criteria = RSI_CALIB_CRITERIA.map((id, i) => ({
            id,
            status: sts[i],
            value: sts[i] === 'missing' ? null : 0.5,
            threshold: 0.8,
          }));
          r.status = status;
          r.verdict = verdict;
          // 与 would_adopt 无关:此处 would_adopt 恒 null
          const allPass = sts.every((s) => s === 'pass');
          const anyMissing = sts.includes('missing');
          const expected =
            (verdict !== 'consider_open_pending_owner' || (status === 'complete' && allPass)) &&
            (status !== 'complete' || !anyMissing);
          return ok(r) === expected;
        },
      ),
      { seed: 7, numRuns: 400 },
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
  });

  it('R21-25.9 would_adopt:附录未通过时只能是 null;附录通过后才允许非负整数(负数 / 小数仍拒)', () => {
    const r = base();
    r.would_adopt = 0;
    expect(ok(r), '附录 fail 时 0 也不行').toBe(false);
    const a = base();
    a.criteria = crit('fail').map((c) =>
      c.id === 'appendix_complete' ? { ...c, status: 'pass' } : c,
    );
    a.would_adopt = 3;
    expect(ok(a)).toBe(true);
    for (const bad of [-1, 1.5]) {
      a.would_adopt = bad;
      expect(ok(a), String(bad)).toBe(false);
    }
    const m = base();
    m.criteria = crit('missing');
    m.status = 'incomplete';
    m.would_adopt = 1;
    expect(ok(m), '附录 missing 时也不行').toBe(false);
  });
});
