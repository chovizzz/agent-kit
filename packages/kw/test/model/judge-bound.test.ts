import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  MAX_ATTRIBUTE_CHARS,
  MAX_ENTITY_TYPE_CHARS,
  MAX_KEY_CHARS,
  MAX_QUOTE_CHARS,
  MAX_SCOPE_CHARS,
  MAX_VALUE_CHARS,
} from '../../src/evidence/bind.js';
import { buildJudgeRequest } from '../../src/evidence/issue.js';
import type { BoundEvidence } from '../../src/evidence/bind.js';
import { curateUser, CURATE_SYSTEM } from '../../src/model/curate.js';
import { JUDGE_SYSTEM, judgeUser, worstCaseJudgeRequest } from '../../src/model/judge.js';
import { worstSummary } from '../../src/pipeline/estimate.js';
import type { FactSummary } from '../../src/render/types.js';

/** KW1h #9:估算上界必须覆盖「按运行时字段上限构造的最坏真实请求」的发送字节(含 JSON 转义膨胀)。 */
const enc = new TextEncoder();
const bytes = (s: string): number => enc.encode(s).length;
const CTRL = '\u0001'; // JSON 序列化为 \u0001:6 字节 / code point,是单字符最坏膨胀

const boundOf = (
  o: Partial<BoundEvidence> & { quote: string; chunk_text: string },
): BoundEvidence =>
  ({
    evidence: {},
    entity_type: 't',
    entity_key: 'k:a',
    attribute: 'status',
    value: 'v',
    value_norm: 'v',
    statement: 's',
    statement_type: 'status',
    scope: '',
    scope_claimed: false,
    source_scope: '',
    authority: 1,
    effective_claimed: false,
    supersede_edge_rejected: false,
    ...o,
  }) as unknown as BoundEvidence;

/** 全字段取运行时上限、全是控制字符的真实请求(最大序列化膨胀)。 */
function maxedReal(chunk: string) {
  const long = CTRL.repeat(MAX_VALUE_CHARS);
  return buildJudgeRequest(
    boundOf({
      chunk_text: chunk,
      quote: CTRL.repeat(Math.min(MAX_QUOTE_CHARS, Array.from(chunk).length)),
      entity_type: CTRL.repeat(MAX_ENTITY_TYPE_CHARS),
      entity_key: CTRL.repeat(MAX_KEY_CHARS),
      attribute: CTRL.repeat(MAX_ATTRIBUTE_CHARS),
      statement: long,
      value: long,
      effective_claimed: true,
      effective_date: '2026-01-01',
      scope: CTRL.repeat(MAX_SCOPE_CHARS),
      scope_claimed: true,
      supersedes: { target_value: long } as BoundEvidence['supersedes'],
    }),
  );
}

describe('worstCaseJudgeRequest 覆盖实际发送字节', () => {
  it('全字段取上限的控制字符请求(md:引文是块的子串)不超过保守上界', () => {
    const chunk = CTRL.repeat(1500) + ' tail';
    const real = bytes(JUDGE_SYSTEM) + bytes(judgeUser(maxedReal(chunk)));
    const worst = bytes(JUDGE_SYSTEM) + bytes(judgeUser(worstCaseJudgeRequest(chunk, 'markdown')));
    expect(worst).toBeGreaterThanOrEqual(real);
  });
  it('json / csv:引文来自解码域,不是块文本子串 -> 取引文上限,仍覆盖', () => {
    const chunk = 'a: b'; // 渲染块很短,但解码值里可有 1000 个字符的引文
    const real = bytes(judgeUser(maxedRealStructured(chunk)));
    const worst = bytes(judgeUser(worstCaseJudgeRequest(chunk, 'json')));
    expect(worst).toBeGreaterThanOrEqual(real);
    expect(bytes(judgeUser(worstCaseJudgeRequest(chunk, 'csv')))).toBeGreaterThanOrEqual(real);
  });
  it('缺省格式(调用方未传)按最保守处理 = 结构化口径', () => {
    const chunk = 'a: b';
    expect(bytes(judgeUser(worstCaseJudgeRequest(chunk)))).toBeGreaterThanOrEqual(
      bytes(judgeUser(maxedRealStructured(chunk))),
    );
  });
  it('属性:随机合法字段(任意 UTF-16,含控制字符 / 孤立代理项 / 引号反斜杠)的请求不超过上界', () => {
    const str = (cap: number): fc.Arbitrary<string> =>
      fc.oneof(
        fc.string({ unit: 'binary', maxLength: cap }),
        fc.string({ unit: 'grapheme', maxLength: Math.max(1, cap >> 2) }),
        fc.constant(CTRL.repeat(cap)),
        fc.constant('"\\'.repeat(cap >> 1)),
      );
    fc.assert(
      fc.property(
        str(3000),
        fc.record({
          t: str(MAX_ENTITY_TYPE_CHARS),
          k: str(MAX_KEY_CHARS),
          a: str(MAX_ATTRIBUTE_CHARS),
          st: str(MAX_VALUE_CHARS),
          v: str(MAX_VALUE_CHARS),
          sc: str(MAX_SCOPE_CHARS),
          tv: str(MAX_VALUE_CHARS),
          eff: fc.boolean(),
          start: fc.nat(2000),
          len: fc.nat(MAX_QUOTE_CHARS),
        }),
        (chunk, f) => {
          const cp = Array.from(chunk);
          const s = Math.min(f.start, cp.length);
          const quote = cp.slice(s, s + f.len).join('');
          const r = buildJudgeRequest(
            boundOf({
              chunk_text: chunk,
              quote,
              entity_type: f.t,
              entity_key: f.k,
              attribute: f.a,
              statement: f.st,
              value: f.v,
              effective_claimed: f.eff,
              scope: f.sc,
              scope_claimed: true,
              supersedes: { target_value: f.tv } as BoundEvidence['supersedes'],
            }),
          );
          return bytes(judgeUser(r)) <= bytes(judgeUser(worstCaseJudgeRequest(chunk, 'markdown')));
        },
      ),
      { numRuns: 200, seed: 20261211 },
    );
  });
});

function maxedRealStructured(chunk: string) {
  return {
    ...maxedReal(chunk),
    quote: CTRL.repeat(MAX_QUOTE_CHARS),
  };
}

describe('整理器摘要上界(worstSummary)覆盖字段上限', () => {
  it('控制字符填满各字段的摘要不超过 worstSummary 的序列化', () => {
    const real: FactSummary = {
      fact_id: ('f-' + 'a'.repeat(24)) as FactSummary['fact_id'],
      entity_type: CTRL.repeat(MAX_ENTITY_TYPE_CHARS),
      entity_key: CTRL.repeat(MAX_KEY_CHARS),
      attribute: CTRL.repeat(MAX_ATTRIBUTE_CHARS),
      scope: CTRL.repeat(MAX_SCOPE_CHARS),
      outcome: 'conflict',
    };
    expect(bytes(CURATE_SYSTEM) + bytes(curateUser([real]))).toBeLessThanOrEqual(
      bytes(CURATE_SYSTEM) + bytes(curateUser([worstSummary()])),
    );
  });
});
