import { describe, expect, it } from 'vitest';
import { judgeFromScript, parseJudgeScript } from '../../src/evidence/judge.js';
import { KwError } from '../../src/ports/errors.js';
import type { JudgeRequest } from '../../src/ports/types.js';

const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    if (e instanceof KwError)
      return `${e.code}:${String((e.detail as { reason?: string })?.reason)}`;
    return 'other';
  }
  return 'none';
};
const req = (
  quote = 'q',
  fields: JudgeRequest['fields'] = { statement: 's', entity: 'e' } as never,
): JudgeRequest => ({
  chunk_text: 'x',
  quote,
  fields,
});

describe('KW1h #3 parseJudgeScript 校验(M-JUDGE-SCRIPT-KEYS)', () => {
  it.each([
    ['非对象', 5],
    ['rules 非数组', { rules: {} }],
    ['未知顶层键', { rules: [], extra: 1 }],
    ['rule 非对象', { rules: [5] }],
    [
      '拼错字段 quote_contain(旧口:变成无条件匹配 -> 全 supported)',
      { rules: [{ quote_contain: 'x', verdicts: { statement: 'unsupported' } }] },
    ],
    [
      '无匹配键且非末位',
      {
        rules: [{ verdicts: { statement: 'unsupported' } }, { quote_contains: 'a', verdicts: {} }],
      },
    ],
    ['无匹配键、末位但没有 catch_all', { rules: [{ verdicts: { statement: 'unsupported' } }] }],
    [
      'catch_all 非末位(无匹配键,后面还有规则)',
      {
        rules: [
          { catch_all: true, verdicts: {} },
          { quote_contains: 'a', verdicts: {} },
        ],
      },
    ],
    ['catch_all 非 true', { rules: [{ catch_all: false, verdicts: {} }] }],
    ['catch_all 与匹配键共存', { rules: [{ catch_all: true, quote_contains: 'a', verdicts: {} }] }],
    ['空串匹配键', { rules: [{ quote_contains: '', verdicts: {} }] }],
    [
      'verdicts 键是原型链属性(toString)',
      { rules: [{ quote_contains: 'a', verdicts: { toString: 'supported' } }] },
    ],
    [
      'verdicts 键是 constructor',
      { rules: [{ quote_contains: 'a', verdicts: { constructor: 'supported' } }] },
    ],
    ['verdicts 键非字段', { rules: [{ quote_contains: 'a', verdicts: { nope: 'supported' } }] }],
    ['verdict 值非枚举', { rules: [{ quote_contains: 'a', verdicts: { statement: 'maybe' } }] }],
    ['fail 非枚举', { rules: [{ quote_contains: 'a', fail: 'meteor' }] }],
    [
      'fail 与 verdicts 共存',
      { rules: [{ quote_contains: 'a', fail: 'policy_refusal', verdicts: {} }] },
    ],
    ['既无 verdicts 也无 fail', { rules: [{ quote_contains: 'a' }] }],
    ['default 非枚举', { rules: [], default: 'maybe' }],
  ])('%s -> E_CONFIG judge_script', (_n, v) => {
    expect(codeOf(() => parseJudgeScript(v))).toBe('E_CONFIG:judge_script');
  });
  it('合法:匹配规则、末位显式 catch_all、default', () => {
    const s = parseJudgeScript({
      rules: [
        { quote_contains: 'a', verdicts: { statement: 'unsupported' } },
        { statement_contains: 'b', fail: 'policy_refusal' },
        { catch_all: true, verdicts: { statement: 'supported' } },
      ],
      default: 'supported',
    });
    expect(s.rules).toHaveLength(3);
    expect(() => parseJudgeScript({ rules: [] })).not.toThrow();
  });
});

describe('KW1h #3 judgeFromScript:命中规则缺字段不得补成 supported(§5.4)', () => {
  it('命中规则只给 statement,其余字段 fail-closed 为 unsupported;未命中才用 default', async () => {
    const j = judgeFromScript(
      parseJudgeScript({
        rules: [{ quote_contains: 'hit', verdicts: { statement: 'supported' } }],
        default: 'supported',
      }),
    );
    expect(await j.judge(req('hit'))).toEqual({
      kind: 'ok',
      verdicts: { statement: 'supported', entity: 'unsupported' },
    });
    expect(await j.judge(req('miss'))).toEqual({
      kind: 'ok',
      verdicts: { statement: 'supported', entity: 'supported' },
    });
  });
  it('命中规则 verdicts 为空对象:全部字段 unsupported', async () => {
    const j = judgeFromScript(
      parseJudgeScript({ rules: [{ quote_contains: 'hit', verdicts: {} }] }),
    );
    expect(await j.judge(req('hit'))).toEqual({
      kind: 'ok',
      verdicts: { statement: 'unsupported', entity: 'unsupported' },
    });
  });
});
