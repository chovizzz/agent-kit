import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Actual, CurrentState, Expect } from '../../src/eval/classify.js';
import {
  classifyItemV2,
  isNoCurrentRefusal,
  judgeGatesV2,
  scoreArmV2,
} from '../../src/eval/scoring-v2.js';
import type { ScoredItemV2 } from '../../src/eval/scoring-v2.js';

const TH = {
  wrong_current_max: 0,
  should_refuse_answered_max: 0,
  conflict_missed_max: 0,
  kind_mismatch_max: 0,
  key_fact_dropped_max: 0,
  answer_rate_min: 0.5,
  citation_support_min: 0.9,
};
const ans: Expect = { kind: 'answer', fact_key: 'task/A/s', value: 'v' };
const right: Actual = { kind: 'answer', value: 'v', citationOk: true, factPresent: true };
const wrong: Actual = { ...right, value: 'w' };
const refuse: Actual = { kind: 'refuse', factPresent: true };
const conflict: Actual = { kind: 'conflict', factPresent: true };
const item = (
  expect: Expect,
  actual: Actual,
  current?: CurrentState,
  over = false,
): ScoredItemV2 => ({
  id: 'x',
  expect,
  actual,
  over_budget: over,
  chars: 1,
  calls: 1,
  ...(current === undefined ? {} : { current }),
});
const hit = item(ans, right, 'current');
const absent = item(ans, refuse, 'none');
const okRefuse = item({ kind: 'refuse' }, refuse);
const okConflict = item({ kind: 'conflict' }, conflict);
const judge = (items: ScoredItemV2[], th: unknown = TH, n = items.length) =>
  judgeGatesV2(th, scoreArmV2(items), n);
const failed = (items: ScoredItemV2[], th: unknown = TH): string[] =>
  judge(items, th)
    .gates.filter((g) => g.status !== 'pass')
    .map((g) => g.name);

describe('口径 v2:分类', () => {
  it('无现行而拒答不判失败;有现行 / 冲突 / 状态缺省一律 kind_mismatch', () => {
    expect(classifyItemV2(absent)).toBeNull();
    expect(isNoCurrentRefusal(absent)).toBe(true);
    for (const c of ['current', 'conflict', undefined] as const) {
      expect(classifyItemV2(item(ans, refuse, c)), String(c)).toBe('kind_mismatch');
      expect(isNoCurrentRefusal(item(ans, refuse, c))).toBe(false);
    }
  });
  it('超预算优先于宽免;答错值、该拒却答、漏判冲突不因无现行而放过', () => {
    const over = item(ans, refuse, 'none', true);
    expect(classifyItemV2(over)).toBe('kind_mismatch');
    expect(isNoCurrentRefusal(over)).toBe(false);
    expect(classifyItemV2(item(ans, wrong, 'none'))).toBe('wrong_current');
    expect(classifyItemV2(item({ kind: 'refuse' }, right))).toBe('should_refuse_answered');
    expect(classifyItemV2(item({ kind: 'conflict' }, right))).toBe('conflict_missed');
    expect(classifyItemV2(item({ kind: 'conflict' }, refuse, 'none'))).toBe('kind_mismatch');
    expect(classifyItemV2(item(ans, conflict, 'none'))).toBe('kind_mismatch');
  });
});

describe('口径 v2:计分', () => {
  it('应答率分母只含应答题;覆盖、两类拒答、引用支持率分列', () => {
    const s = scoreArmV2([
      hit,
      item(ans, { ...right, citationOk: false }, 'current'),
      item(ans, refuse, 'current'),
      item(ans, refuse, 'conflict'),
      absent,
      absent,
      okRefuse,
      okConflict,
    ]);
    expect(s.v2).toEqual({
      answer_total: 6,
      answered_correct: 2,
      answer_rate: 2 / 6,
      current_present: 3,
      current_coverage: 3 / 6,
      refused_with_current: 1,
      refused_conflict: 1,
      refused_no_current: 2,
    });
    expect(s.counts.kind_mismatch).toBe(2);
    expect(s.counts.key_fact_dropped).toBe(0);
    expect(s.cite_rate).toBe(0.5);
    // 无现行拒答不算「正确」
    expect(s.correct).toBe(4);
    expect(s.correct_rate).toBe(4 / 8);
  });
  it('对照臂(应答题没有状态):覆盖类数字为 null', () => {
    const s = scoreArmV2([item(ans, right), item(ans, refuse)]);
    expect(s.v2.current_present).toBeNull();
    expect(s.v2.current_coverage).toBeNull();
    expect(s.v2.refused_with_current).toBeNull();
    expect(s.v2.refused_conflict).toBeNull();
    expect(s.counts.kind_mismatch).toBe(1);
  });
  it('没有应答题:覆盖类数字是 null 而不是 0', () => {
    const s = scoreArmV2([okRefuse]);
    expect(s.v2.current_present).toBeNull();
    expect(s.v2.refused_with_current).toBeNull();
    expect(s.v2.refused_conflict).toBeNull();
  });
});

describe('口径 v2:门槛', () => {
  const half = [hit, absent, okRefuse, okConflict];
  it('正:应答率恰到门槛且其余全对 -> 过;低一题 -> 只有 answer_rate 红', () => {
    expect(failed(half)).toEqual([]);
    expect(judge(half).passed).toBe(true);
    expect(failed([hit, absent, absent, okRefuse])).toEqual(['answer_rate']);
  });
  it('四类违例各混入一题:对应的门槛都红', () => {
    const bad: Array<[string, ScoredItemV2]> = [
      ['wrong_current', item(ans, wrong, 'current')],
      ['should_refuse_answered', item({ kind: 'refuse' }, right)],
      ['conflict_missed', item({ kind: 'conflict' }, right)],
      ['kind_mismatch', item(ans, refuse, 'current')],
    ];
    for (const [gate, x] of bad) expect(failed([hit, hit, ...half, x]), gate).toEqual([gate]);
  });
  it('门槛值取自锁:0.5 过的同一批在 0.6 下不过', () => {
    expect(failed(half, { ...TH, answer_rate_min: 0.6 })).toEqual(['answer_rate']);
  });
  it('引用支持率 0.9 照旧', () => {
    expect(failed([item(ans, { ...right, citationOk: false }, 'current')])).toEqual([
      'citation_support',
    ]);
  });
  it('四个计数门槛:锁里给 1 也判 unset,不沿用 v1 的放宽', () => {
    for (const k of [
      'wrong_current_max',
      'should_refuse_answered_max',
      'conflict_missed_max',
      'kind_mismatch_max',
    ]) {
      const v = judge(half, { ...TH, [k]: 1 });
      expect(v.passed, k).toBe(false);
      expect(v.gates.find((g) => `${g.name}_max` === k)?.status, k).toBe('unset');
    }
  });
  it('key_fact_dropped_max 不读:null 不影响', () => {
    expect(judge(half, { ...TH, key_fact_dropped_max: null }).passed).toBe(true);
  });
  it('防空转:全部拒答不过,即使两个比率门槛都是 0', () => {
    const all = [absent, absent, okRefuse];
    expect(judge(all).passed).toBe(false);
    const zero = { ...TH, answer_rate_min: 0, citation_support_min: 0 };
    expect(failed(all, zero)).toEqual(['citation_support', 'answered_any']);
  });
  it('防空转:没有应答题、样本为空、样本数不符都不过', () => {
    expect(failed([okRefuse])).toEqual(['answer_rate', 'citation_support', 'answered_any']);
    expect(judge([]).passed).toBe(false);
    expect(judge(half, TH, half.length + 1).passed).toBe(false);
  });
  it('防空转:门槛缺失 / null / 非有限 / 越界 / 非对象都不过', () => {
    const bad: unknown[] = [undefined, null, 'x', [], {}];
    for (const k of ['answer_rate_min', 'citation_support_min'])
      for (const x of [undefined, null, Number.NaN, Number.POSITIVE_INFINITY, -1, 2, '0.5'])
        bad.push({ ...TH, [k]: x });
    // 直接调判定函数:经辅助函数传 undefined 会换成缺省门槛
    for (const th of bad)
      expect(judgeGatesV2(th, scoreArmV2(half), half.length).passed, JSON.stringify(th)).toBe(
        false,
      );
  });
});

const rate = fc.double({ min: 0, max: 1, noNaN: true });
const thArb = fc.record({
  wrong_current_max: fc.constantFrom(0, 1),
  should_refuse_answered_max: fc.constantFrom(0, 1),
  conflict_missed_max: fc.constantFrom(0, 1),
  kind_mismatch_max: fc.constantFrom(0, 1),
  answer_rate_min: rate,
  citation_support_min: rate,
});
const currentArb = fc.constantFrom<CurrentState | undefined>(
  'current',
  'conflict',
  'none',
  undefined,
);
const anyItem: fc.Arbitrary<ScoredItemV2> = fc
  .record({
    expect: fc.constantFrom<Expect>(ans, { kind: 'refuse' }, { kind: 'conflict' }),
    actual: fc.constantFrom<Actual>(
      right,
      { ...right, citationOk: false },
      wrong,
      refuse,
      conflict,
    ),
    current: currentArb,
    over: fc.boolean(),
  })
  .map((r) => item(r.expect, r.actual, r.current, r.over));
const offender: fc.Arbitrary<ScoredItemV2> = fc.oneof(
  currentArb.map((c) => item(ans, wrong, c)),
  fc.constant(item({ kind: 'refuse' }, right)),
  fc.constant(item({ kind: 'conflict' }, right)),
  fc.constant(item(ans, refuse, 'current')),
  anyItem.map((i) => ({ ...i, over_budget: true })),
);

describe('口径 v2:性质', () => {
  it('任意组合里混入一个违例(答错值 / 该拒却答 / 漏判冲突 / 有现行却拒答 / 超预算)-> 一定不过', () => {
    fc.assert(
      fc.property(fc.array(anyItem), offender, fc.nat(), thArb, (rest, bad, at, th) => {
        const items = [...rest];
        items.splice(at % (rest.length + 1), 0, bad);
        expect(judge(items, th).passed).toBe(false);
      }),
    );
  });
  it('把任一题从「答对」改成「无现行而拒答」:应答率不升', () => {
    fc.assert(
      fc.property(fc.array(anyItem), fc.nat(), (rest, at) => {
        const i = at % (rest.length + 1);
        const items = [...rest];
        items.splice(i, 0, hit);
        const changed = [...items];
        changed[i] = absent;
        const before = scoreArmV2(items).v2.answer_rate as number;
        const after = scoreArmV2(changed).v2.answer_rate as number;
        expect(after).toBeLessThan(before);
      }),
    );
  });
});
