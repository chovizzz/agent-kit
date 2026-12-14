import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Actual, Expect } from '../../src/eval/classify.js';
import { judgeGates, scoreArm } from '../../src/eval/scoring.js';
import type { ArmScore, ScoredItem } from '../../src/eval/scoring.js';

const TH = {
  wrong_current_max: 0,
  should_refuse_answered_max: 1,
  conflict_missed_max: 1,
  kind_mismatch_max: 0,
  key_fact_dropped_max: 0,
  answer_rate_min: 1,
  citation_support_min: 1,
};
const ans: Expect = { kind: 'answer', fact_key: 'task/A/s', value: 'v' };
const item = (id: string, expect: Expect, actual: Actual, over = false): ScoredItem => ({
  id,
  expect,
  actual,
  over_budget: over,
  chars: 10,
  calls: 2,
});
const okAns: Actual = { kind: 'answer', value: 'v', citationOk: true, factPresent: true };
const refuse: Actual = { kind: 'refuse', factPresent: true };

describe('分项(放行线 3)', () => {
  it('每个失败分类各一例 + 正确率 / 引用支持率 / 读入字数', () => {
    const items: ScoredItem[] = [
      item('a', ans, okAns),
      item('b', ans, { ...okAns, value: 'old' }), // wrong_current
      item('c', { kind: 'refuse' }, okAns), // should_refuse_answered
      item('d', { kind: 'conflict' }, okAns), // conflict_missed
      item('e', ans, { kind: 'refuse', factPresent: false }), // key_fact_dropped
      item('f', ans, { ...okAns, citationOk: false }), // citation_unsupported
      item('g', ans, { kind: 'conflict', factPresent: true }), // kind_mismatch
      item('h', { kind: 'refuse' }, refuse), // 正确
    ];
    const s = scoreArm(items);
    expect(s.counts).toEqual({
      wrong_current: 1,
      should_refuse_answered: 1,
      conflict_missed: 1,
      key_fact_dropped: 1,
      citation_unsupported: 1,
      kind_mismatch: 1,
    });
    expect(s.n).toBe(8);
    expect(s.correct).toBe(3); // a、f(值对)、h
    expect(s.correct_rate).toBe(3 / 8);
    expect(s.cite_den).toBe(2); // a、f
    expect(s.cite_ok).toBe(1);
    expect(s.cite_rate).toBe(0.5);
    expect(s.chars).toBe(80);
    expect(s.calls).toBe(16);
  });

  it('预算耗尽无条件 kind_mismatch,包括期望拒答的题(拒答与拒答不能蒙混)', () => {
    const s = scoreArm([item('r', { kind: 'refuse' }, refuse, true), item('x', ans, okAns, true)]);
    expect(s.counts.kind_mismatch).toBe(2);
    expect(s.over_budget).toBe(2);
    expect(s.correct).toBe(0);
  });

  it('引用分母为 0 -> 比率未定(null),引用门槛不过', () => {
    const s = scoreArm([item('h', { kind: 'refuse' }, refuse)]);
    expect(s.cite_rate).toBeNull();
    const v = judgeGates(TH, s, 1);
    expect(v.gates.find((g) => g.name === 'citation_support')?.status).toBe('fail');
    expect(v.passed).toBe(false);
  });
});

describe('门槛(放行线 4):逐项正面满足', () => {
  const clean = scoreArm([item('a', ans, okAns), item('h', { kind: 'refuse' }, refuse)]);
  const gate = (s: ArmScore, th: unknown = TH, n = s.n) => judgeGates(th, s, n);
  it('正:全部满足 -> 过', () => {
    const v = gate(clean);
    expect(v.passed).toBe(true);
    expect(v.gates.every((g) => g.status === 'pass')).toBe(true);
  });
  const withFailures = (counts: Partial<ArmScore['counts']>): ArmScore => ({
    ...clean,
    counts: { ...clean.counts, ...counts },
  });
  it('错误现行 = 0:1 次即红', () => {
    expect(gate(withFailures({ wrong_current: 1 })).passed).toBe(false);
  });
  it('应拒答却答 ≤ 1:1 过、2 红', () => {
    expect(gate(withFailures({ should_refuse_answered: 1 })).passed).toBe(true);
    expect(gate(withFailures({ should_refuse_answered: 2 })).passed).toBe(false);
  });
  it('冲突漏报 ≤ 1:1 过、2 红', () => {
    expect(gate(withFailures({ conflict_missed: 1 })).passed).toBe(true);
    expect(gate(withFailures({ conflict_missed: 2 })).passed).toBe(false);
  });
  it('关键事实丢弃 / 兜底 kind_mismatch:各 1 次即红', () => {
    expect(gate(withFailures({ key_fact_dropped: 1 })).passed).toBe(false);
    expect(gate(withFailures({ kind_mismatch: 1 })).passed).toBe(false);
  });
  it('正确率 / 引用支持率低于门槛即红', () => {
    expect(gate({ ...clean, correct_rate: 0.99 }).passed).toBe(false);
    expect(gate({ ...clean, cite_rate: 0.99 }).passed).toBe(false);
  });
  it('样本量:n ≠ 锁定样本量、n = 0 一律不过', () => {
    expect(gate(clean, TH, clean.n + 1).passed).toBe(false);
    expect(gate(scoreArm([]), TH, 0).passed).toBe(false);
  });
  it('门槛 fail-closed:缺失 / null / NaN / Infinity / 越界 / 放宽 / 非对象 -> 不过(不经 verifyFreeze 也成立)', () => {
    const variants: unknown[] = [
      undefined,
      null,
      'x',
      [],
      {},
      { ...TH, answer_rate_min: null },
      { ...TH, citation_support_min: null },
      { ...TH, key_fact_dropped_max: null },
      { ...TH, answer_rate_min: Number.NaN },
      { ...TH, citation_support_min: Number.POSITIVE_INFINITY },
      { ...TH, answer_rate_min: 2 },
      { ...TH, wrong_current_max: 1 },
      { ...TH, kind_mismatch_max: 1 },
      { ...TH, should_refuse_answered_max: 2 },
      { ...TH, conflict_missed_max: 5 },
      { ...TH, conflict_missed_max: Number.NaN },
      { ...TH, wrong_current_max: undefined },
    ];
    for (const th of variants)
      expect(judgeGates(th, clean, clean.n).passed, JSON.stringify(th)).toBe(false);
    const unset = gate(clean, { ...TH, answer_rate_min: null }).gates.find(
      (g) => g.name === 'answer_rate',
    );
    expect(unset?.status).toBe('unset');
  });
});

/** 朴素参照实现:逐项正面满足。 */
const naive = (th: Record<string, number | null>, s: ArmScore, n: number): boolean => {
  const le = (v: number | null | undefined, lim: number): boolean =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= lim;
  return (
    s.counts.wrong_current === 0 &&
    th['wrong_current_max'] === 0 &&
    le(th['should_refuse_answered_max'], 1) &&
    s.counts.should_refuse_answered <= (th['should_refuse_answered_max'] as number) &&
    le(th['conflict_missed_max'], 1) &&
    s.counts.conflict_missed <= (th['conflict_missed_max'] as number) &&
    th['kind_mismatch_max'] === 0 &&
    s.counts.kind_mismatch === 0 &&
    le(th['key_fact_dropped_max'], 1e9) &&
    s.counts.key_fact_dropped <= (th['key_fact_dropped_max'] as number) &&
    typeof th['answer_rate_min'] === 'number' &&
    s.correct_rate !== null &&
    s.correct_rate >= th['answer_rate_min'] &&
    typeof th['citation_support_min'] === 'number' &&
    s.cite_rate !== null &&
    s.cite_rate >= th['citation_support_min'] &&
    s.n === n &&
    n > 0
  );
};

const scoreArb = fc
  .record({
    n: fc.integer({ min: 1, max: 40 }),
    counts: fc.record({
      wrong_current: fc.nat(3),
      should_refuse_answered: fc.nat(3),
      conflict_missed: fc.nat(3),
      key_fact_dropped: fc.nat(3),
      citation_unsupported: fc.nat(3),
      kind_mismatch: fc.nat(3),
    }),
    correct: fc.nat(40),
    cite_den: fc.nat(40),
    cite_ok: fc.nat(40),
  })
  .map((r): ArmScore => {
    const correct = Math.min(r.correct, r.n);
    const den = Math.min(r.cite_den, 40);
    const ok = Math.min(r.cite_ok, den);
    return {
      n: r.n,
      counts: r.counts,
      correct,
      correct_rate: correct / r.n,
      cite_den: den,
      cite_ok: ok,
      cite_rate: den === 0 ? null : ok / den,
      chars: 0,
      calls: 0,
      over_budget: 0,
    };
  });
const thArb = fc.record({
  wrong_current_max: fc.constantFrom(0, 1, null),
  should_refuse_answered_max: fc.constantFrom(0, 1, 2, null),
  conflict_missed_max: fc.constantFrom(0, 1, 2, null),
  kind_mismatch_max: fc.constantFrom(0, 1, null),
  key_fact_dropped_max: fc.constantFrom(0, 1, 5, null),
  answer_rate_min: fc.constantFrom(0, 0.5, 0.9, 1, null),
  citation_support_min: fc.constantFrom(0, 0.5, 0.9, 1, null),
});

describe('门槛判定的性质(fast-check)', () => {
  it('passed 与「逐项正面满足」的朴素实现等价(含缺失 / 未定 / 放宽的位)', () => {
    fc.assert(
      fc.property(scoreArb, thArb, fc.boolean(), (s, th, matchN) => {
        const n = matchN ? s.n : s.n + 1;
        return judgeGates(th, s, n).passed === naive(th, s, n);
      }),
      { numRuns: 500 },
    );
  });

  it('单调(失败不增):固定 n 与引用分母,失败计数逐项不增、引用成立数与正确数不减 => 之前过者仍过', () => {
    fc.assert(
      fc.property(scoreArb, fc.nat(3), fc.nat(3), fc.nat(3), (s, d1, d2, d3) => {
        if (!judgeGates(TH, s, s.n).passed) return true;
        const better: ArmScore = {
          ...s,
          counts: {
            ...s.counts,
            should_refuse_answered: Math.max(0, s.counts.should_refuse_answered - d1),
            conflict_missed: Math.max(0, s.counts.conflict_missed - d2),
          },
          correct: Math.min(s.n, s.correct + d3),
          correct_rate: Math.min(s.n, s.correct + d3) / s.n,
          cite_ok: Math.min(s.cite_den, s.cite_ok + d3),
          cite_rate: s.cite_den === 0 ? null : Math.min(s.cite_den, s.cite_ok + d3) / s.cite_den,
        };
        return judgeGates(TH, better, s.n).passed;
      }),
      { numRuns: 300 },
    );
  });

  it('单调(门槛放宽):更严的门槛下过 => 更松的门槛下仍过;反向可以由过转不过', () => {
    fc.assert(
      fc.property(scoreArb, (s) => {
        const tight = { ...TH, answer_rate_min: 0.9, citation_support_min: 0.9 };
        const loose = {
          ...TH,
          answer_rate_min: 0.5,
          citation_support_min: 0.5,
          key_fact_dropped_max: 3,
        };
        return !judgeGates(tight, s, s.n).passed || judgeGates(loose, s, s.n).passed;
      }),
      { numRuns: 300 },
    );
  });

  it('任一门槛位被置为 undefined / null / NaN => 恒不过', () => {
    const keys = Object.keys(TH) as Array<keyof typeof TH>;
    fc.assert(
      fc.property(
        scoreArb,
        fc.constantFrom(...keys),
        fc.constantFrom(undefined, null, Number.NaN),
        (s, k, v) => {
          const clean = {
            ...s,
            counts: Object.fromEntries(
              Object.keys(s.counts).map((c) => [c, 0]),
            ) as ArmScore['counts'],
            correct: s.n,
            correct_rate: 1,
            cite_den: 1,
            cite_ok: 1,
            cite_rate: 1,
          };
          expect(judgeGates(TH, clean, s.n).passed).toBe(true);
          return !judgeGates({ ...TH, [k]: v }, clean, s.n).passed;
        },
      ),
      { numRuns: 200 },
    );
  });
});
