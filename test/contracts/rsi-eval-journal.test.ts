/**
 * §21.25 a1:评估日志 schema(R21-25.1 – 25.3)。契约与代码双向对照 + 负向用例(无正向字段、无正文、严格键集合)。
 * 变异锚点(表由主代理出):`journal_schema_has_positive_field`、`journal_metric_status_p_unchecked`。
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- 测试里按键名动态改 JSON 形状 */
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  RSI_ANALYSIS_PLAN_VERSION,
  RSI_DECIDE_BETTER_ENABLED,
  RSI_EVAL_JOURNAL_FILE,
  RSI_EVAL_METRIC_STATUSES,
  RsiEvalJournalLineSchema,
} from '../../src/contracts/rsi.js';
import { FULL } from './r21-w0-doc.js';

const metric = (p: number | null = 0.4, status = p === null ? 'insufficient' : 'tested') => ({
  status,
  p,
  boundary: 0.01,
});
const LINE = Object.freeze({
  schema_version: 1,
  candidate_id: 'ra_0123456789ab',
  segment_seq: 0,
  look_k: 2,
  info_time: 0.25,
  plan_version: RSI_ANALYSIS_PLAN_VERSION,
  metrics: { c1: metric(0.4), c2: metric(null), c3: metric(0.9), c6: metric(0.5) },
  arms: { treat: { sessions: 30, events: 4 }, control: { sessions: 30, events: 7 } },
});
const clone = (): Record<string, any> => structuredClone(LINE) as Record<string, any>;
const sec = (): string => FULL.slice(FULL.indexOf('### 21.25 '));
const clause = (id: string): string => {
  const s = sec();
  const i = s.indexOf(`- ${id} `);
  expect(i, id).toBeGreaterThanOrEqual(0);
  const j = s.indexOf('\n- R21-25.', i + 1);
  return s.slice(i, j < 0 ? undefined : j);
};

describe('R21-25.2 评估日志行 schema', () => {
  it('R21-25.2 合法行通过;键集合固定', () => {
    expect(RsiEvalJournalLineSchema.safeParse(LINE).success).toBe(true);
    expect(Object.keys(RsiEvalJournalLineSchema.shape).sort()).toEqual(
      [
        'arms',
        'candidate_id',
        'info_time',
        'look_k',
        'metrics',
        'plan_version',
        'schema_version',
        'segment_seq',
      ].sort(),
    );
    expect([...RSI_EVAL_METRIC_STATUSES]).toEqual(['tested', 'insufficient', 'no_usable_strata']);
  });

  it('R21-25.2 负例:正向字段 / 正文 / 路径 / 项目键 / 时间戳等额外键在任一层都被拒', () => {
    const bad = [
      'would_adopt',
      'better',
      'adopt',
      'positive',
      'path',
      'project_key',
      'text',
      'excerpt',
      'signature',
      'at',
    ];
    for (const k of bad) {
      const top = clone();
      top[k] = 1;
      expect(RsiEvalJournalLineSchema.safeParse(top).success, `top ${k}`).toBe(false);
      const m = clone();
      m.metrics.c1[k] = 1;
      expect(RsiEvalJournalLineSchema.safeParse(m).success, `metric ${k}`).toBe(false);
      const a = clone();
      a.arms.treat[k] = 1;
      expect(RsiEvalJournalLineSchema.safeParse(a).success, `arm ${k}`).toBe(false);
      const ms = clone();
      ms.metrics[k] = metric(0.1);
      expect(RsiEvalJournalLineSchema.safeParse(ms).success, `metrics ${k}`).toBe(false);
    }
  });

  it('R21-25.2 属性:任意额外键(任一层)都被拒', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 12 }).filter((k) => !(k in LINE)),
        fc.constantFrom('top', 'metrics', 'c1', 'arms', 'treat'),
        (key, where) => {
          const l = clone();
          const host =
            where === 'top'
              ? l
              : where === 'metrics'
                ? l.metrics
                : where === 'c1'
                  ? l.metrics.c1
                  : where === 'arms'
                    ? l.arms
                    : l.arms.treat;
          if (key in host) return true; // 与既有键重名的不算「额外」
          host[key] = true;
          return !RsiEvalJournalLineSchema.safeParse(l).success;
        },
      ),
      { seed: 1, numRuns: 200 },
    );
  });

  it('R21-25.2 schema 里没有任何正向命名的键(递归扫描形状)', () => {
    const names: string[] = [];
    const walk = (s: any): void => {
      const shape = s?.shape ?? s?._zod?.def?.shape;
      if (shape === undefined) {
        const inner = s?._zod?.def?.innerType ?? s?._zod?.def?.in;
        if (inner !== undefined) walk(inner);
        return;
      }
      for (const [k, v] of Object.entries(shape)) {
        names.push(k);
        walk(v);
      }
    };
    walk(RsiEvalJournalLineSchema);
    expect(names).toContain('boundary'); // 防扫描静默变空
    expect(names).toContain('events');
    expect(names.filter((n) => /adopt|better|positive|would|improv|win/i.test(n))).toEqual([]);
  });

  it('R21-25.2 负例:status 与 p 必须一致(tested ⇔ p 非空);p / boundary / info_time 越界被拒', () => {
    const a = clone();
    a.metrics.c1 = metric(null, 'tested');
    expect(RsiEvalJournalLineSchema.safeParse(a).success).toBe(false);
    const b = clone();
    b.metrics.c1 = { status: 'insufficient', p: 0.3, boundary: 0.01 };
    expect(RsiEvalJournalLineSchema.safeParse(b).success).toBe(false);
    for (const [path, v] of [
      ['info_time', 1.01],
      ['info_time', -0.1],
      ['look_k', 0],
      ['segment_seq', -1],
      ['plan_version', RSI_ANALYSIS_PLAN_VERSION + 1],
      ['schema_version', 2],
      ['candidate_id', 'ra_xyz'],
    ] as const) {
      const l = clone();
      l[path] = v;
      expect(RsiEvalJournalLineSchema.safeParse(l).success, path).toBe(false);
    }
    for (const bad of [-0.01, 1.01, Number.NaN]) {
      const l = clone();
      l.metrics.c3 = { status: 'tested', p: bad, boundary: 0.01 };
      expect(RsiEvalJournalLineSchema.safeParse(l).success, String(bad)).toBe(false);
    }
    const c = clone();
    c.arms.control.events = 1.5;
    expect(RsiEvalJournalLineSchema.safeParse(c).success).toBe(false);
  });

  it('R21-25.2 缺任一键被拒(逐键删除)', () => {
    for (const k of Object.keys(LINE)) {
      const l = clone();
      delete l[k];
      expect(RsiEvalJournalLineSchema.safeParse(l).success, k).toBe(false);
    }
  });
});

describe('R21-25.1 / R21-25.3 评估日志的性质与写入口径(文档 ↔ 代码)', () => {
  it('R21-25.1 文件名常量与契约一致;日志不参与判定,判定开关仍恒假', () => {
    expect(RSI_EVAL_JOURNAL_FILE).toBe('eval-journal.jsonl');
    const c = clause('R21-25.1');
    expect(c).toContain(`.state/rsi/${RSI_EVAL_JOURNAL_FILE}`);
    expect(c).toContain('`[V1.5]`');
    expect(c).toContain('不参与任何判定');
    expect(RSI_DECIDE_BETTER_ENABLED).toBe(false);
  });

  it('R21-25.2 契约行 schema 的键与代码一致(文档里列出的每个键都在 schema 里,反之亦然)', () => {
    const c = clause('R21-25.2');
    const keys = Object.keys(RsiEvalJournalLineSchema.shape);
    for (const k of keys) expect(c, k).toContain(`\`${k}\``);
    for (const s of RSI_EVAL_METRIC_STATUSES) expect(c, s).toContain(`\`${s}\``);
    expect(c).toContain('没有');
    expect(c).toContain('正向字段');
  });

  it('R21-25.3 写入口径:窄端口、同键只写一行、写失败降级不改 StepOutcome、不进回滚写适配器', () => {
    const c = clause('R21-25.3');
    for (const need of [
      'journalSink.record',
      'journal_write_failed',
      '`(candidate_id, segment_seq, look_k)`',
      '不改变',
      '`StepOutcome`',
      '`unavailable`',
    ])
      expect(c, need).toContain(need);
  });
});
