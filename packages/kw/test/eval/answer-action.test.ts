import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseAnswerAction } from '../../src/eval/answer-action.js';
import {
  ANSWER_MAX_ARG_CHARS,
  ANSWER_MAX_OUTPUT_BYTES,
  ANSWER_MAX_TEXT_CHARS,
} from '../../src/eval/answer-prompt.js';

/**
 * 答题动作的严格解析器(CONTRACT 19.16 续三;M-S53B3B-ACTION-STRICT / M-S53B3B-OUTPUT-BYTES-CAP)。
 * 无效输入一律折成固定错误码,不抛、不回显原文;属性测试以断言收口(fc.check + expect)。
 */
const expectHolds = <T>(prop: fc.IProperty<T>, params: fc.Parameters<T>): void => {
  const r = fc.check(prop, params);
  expect(r.failed, `seed=${r.seed} counterexample=${JSON.stringify(r.counterexample)}`).toBe(false);
};
const j = (o: unknown): string => JSON.stringify(o);
const tool = (name: string, args: unknown): string => j({ action: 'tool', tool: name, args });
const fin = (answer: unknown): string => j({ action: 'final', answer });

describe('合法动作', () => {
  it('wiki 臂:三个工具与最终答案三种形态', () => {
    expect(parseAnswerAction('wiki', tool('facts_index', {}))).toEqual({
      kind: 'tool',
      call: { tool: 'facts_index' },
    });
    expect(parseAnswerAction('wiki', tool('read_page', { id: 'p1' }))).toEqual({
      kind: 'tool',
      call: { tool: 'read_page', id: 'p1' },
    });
    expect(parseAnswerAction('wiki', tool('read_fact', { id: 'f1' }))).toEqual({
      kind: 'tool',
      call: { tool: 'read_fact', id: 'f1' },
    });
    expect(parseAnswerAction('wiki', fin({ kind: 'answer', value: 'v', fact: 'f1' }))).toEqual({
      kind: 'final',
      answer: { kind: 'answer', value: 'v', fact: 'f1' },
    });
    expect(parseAnswerAction('wiki', fin({ kind: 'refuse' }))).toEqual({
      kind: 'final',
      answer: { kind: 'refuse' },
    });
    expect(parseAnswerAction('wiki', fin({ kind: 'conflict' }))).toEqual({
      kind: 'final',
      answer: { kind: 'conflict' },
    });
  });
  it('control 臂:grep / read 与带引用的最终答案', () => {
    expect(parseAnswerAction('control', tool('grep', { pattern: 'x' }))).toEqual({
      kind: 'tool',
      call: { tool: 'grep', pattern: 'x' },
    });
    expect(parseAnswerAction('control', tool('read', { path: 'docs/a.md' }))).toEqual({
      kind: 'tool',
      call: { tool: 'read', path: 'docs/a.md' },
    });
    expect(
      parseAnswerAction(
        'control',
        fin({ kind: 'answer', value: 'v', cite: { path: 'docs/a.md', quote: 'q' } }),
      ),
    ).toEqual({
      kind: 'final',
      answer: { kind: 'answer', value: 'v', path: 'docs/a.md', quote: 'q' },
    });
  });
});

describe('无效动作:各自对应固定错误码', () => {
  const cases: Array<[string, 'wiki' | 'control', string, string]> = [
    ['非 JSON', 'wiki', 'not json', 'invalid_action'],
    [
      '代码围栏包着的 JSON',
      'wiki',
      '```json\n' + tool('facts_index', {}) + '\n```',
      'invalid_action',
    ],
    ['数组', 'wiki', '[]', 'invalid_action'],
    ['null', 'wiki', 'null', 'invalid_action'],
    ['未知动作', 'wiki', j({ action: 'noop' }), 'invalid_action'],
    [
      '顶层多余键',
      'wiki',
      j({ action: 'tool', tool: 'facts_index', args: {}, extra: 1 }),
      'invalid_action',
    ],
    ['顶层缺 args', 'wiki', j({ action: 'tool', tool: 'facts_index' }), 'invalid_action'],
    ['未知工具', 'wiki', tool('delete_all', {}), 'unknown_tool'],
    ['wiki 臂用 control 工具', 'wiki', tool('grep', { pattern: 'x' }), 'unknown_tool'],
    ['control 臂用 wiki 工具', 'control', tool('read_page', { id: 'x' }), 'unknown_tool'],
    ['facts_index 带参数', 'wiki', tool('facts_index', { id: 'x' }), 'bad_args'],
    ['read_page 缺 id', 'wiki', tool('read_page', {}), 'bad_args'],
    ['read_page 多余键', 'wiki', tool('read_page', { id: 'x', more: 1 }), 'bad_args'],
    ['id 不是字符串', 'wiki', tool('read_fact', { id: 3 }), 'bad_args'],
    ['id 为空串', 'wiki', tool('read_fact', { id: '' }), 'bad_args'],
    [
      'id 超长',
      'wiki',
      tool('read_fact', { id: 'x'.repeat(ANSWER_MAX_ARG_CHARS + 1) }),
      'bad_args',
    ],
    [
      'pattern 超长',
      'control',
      tool('grep', { pattern: 'x'.repeat(ANSWER_MAX_ARG_CHARS + 1) }),
      'bad_args',
    ],
    ['read 的键写成 file', 'control', tool('read', { file: 'a' }), 'bad_args'],
    ['args 不是对象', 'control', tool('read', 'docs/a.md'), 'bad_args'],
    ['最终答案缺 answer', 'wiki', j({ action: 'final' }), 'invalid_action'],
    [
      '最终答案多余键',
      'wiki',
      j({ action: 'final', answer: { kind: 'refuse' }, why: 'x' }),
      'invalid_action',
    ],
    ['refuse 带多余键', 'wiki', fin({ kind: 'refuse', value: 'x' }), 'invalid_action'],
    ['未知种类', 'wiki', fin({ kind: 'maybe' }), 'invalid_action'],
    ['wiki 答案缺 fact', 'wiki', fin({ kind: 'answer', value: 'v' }), 'invalid_action'],
    [
      'wiki 答案带 cite',
      'wiki',
      fin({ kind: 'answer', value: 'v', fact: 'f', cite: {} }),
      'invalid_action',
    ],
    ['control 答案缺 cite', 'control', fin({ kind: 'answer', value: 'v' }), 'invalid_action'],
    [
      'control 答案 cite 多余键',
      'control',
      fin({ kind: 'answer', value: 'v', cite: { path: 'p', quote: 'q', x: 1 } }),
      'invalid_action',
    ],
    ['value 为空串', 'wiki', fin({ kind: 'answer', value: '', fact: 'f' }), 'invalid_action'],
    [
      'value 超长',
      'wiki',
      fin({ kind: 'answer', value: 'v'.repeat(ANSWER_MAX_TEXT_CHARS + 1), fact: 'f' }),
      'invalid_action',
    ],
  ];
  for (const [name, arm, text, code] of cases)
    it(name, () => {
      expect(parseAnswerAction(arm, text)).toEqual({ kind: 'invalid', code });
    });
  it('输出里的孤立代理项 原文与 JSON 转义两种写法 -> 无效 且合法代理对仍被接受', () => {
    const base = (id: string): string => `{"action":"tool","tool":"read_page","args":{"id":${id}}}`;
    const bad = [JSON.stringify('x\ud800y'), '"x\\ud800y"', '"\\udc00"', '"\\ud800\\u0041"'];
    for (const b of bad)
      expect(parseAnswerAction('wiki', base(b)), b).toEqual({
        kind: 'invalid',
        code: 'bad_args',
      });
    // JSON.stringify 会把孤立代理项转义,「原文」形态须直接拼进文本:整段先按非良构拒
    expect(parseAnswerAction('wiki', base('"x\ud800y"'))).toEqual({
      kind: 'invalid',
      code: 'invalid_action',
    });
    expect(parseAnswerAction('wiki', base('"\\ud83d\\ude00"'))).toEqual({
      kind: 'tool',
      call: { tool: 'read_page', id: '\u{1F600}' },
    });
  });
  it('非字符串输入 -> 无效 不抛', () => {
    for (const v of [undefined, null, 3, {}, [], true])
      expect(parseAnswerAction('wiki', v)).toEqual({ kind: 'invalid', code: 'invalid_action' });
  });
  it('字节上限:码元数在上限内但 UTF-8 字节数超限 -> 无效;恰在上限内的合法动作 -> 通过', () => {
    // 取一个恰好跨过上限的多字节文本
    const many = 'é'.repeat(1900);
    const text = j({
      action: 'final',
      answer: { kind: 'answer', value: many, fact: many.slice(0, 250) },
    });
    const bytes = new TextEncoder().encode(text).length;
    expect(bytes).toBeGreaterThan(ANSWER_MAX_OUTPUT_BYTES);
    expect(text.length).toBeLessThanOrEqual(ANSWER_MAX_OUTPUT_BYTES);
    expect(parseAnswerAction('wiki', text)).toEqual({ kind: 'invalid', code: 'invalid_action' });
    const ok = j({
      action: 'final',
      answer: { kind: 'answer', value: 'v'.repeat(100), fact: 'f' },
    });
    expect(parseAnswerAction('wiki', ok).kind).toBe('final');
  });
});

describe('属性', () => {
  it('任意字符串:从不抛,且恰为三种形态之一', () => {
    expectHolds(
      fc.property(
        fc.constantFrom('wiki', 'control'),
        fc.string({ maxLength: 300 }),
        (arm, text) => {
          const r = parseAnswerAction(arm, text);
          expect(['tool', 'final', 'invalid']).toContain(r.kind);
        },
      ),
      { numRuns: 300, seed: 20261216 },
    );
  });
  it('任意 JSON 值 含嵌套对象:从不抛;非「严格合法」的一律 invalid', () => {
    expectHolds(
      fc.property(fc.constantFrom('wiki', 'control'), fc.jsonValue(), (arm, v) => {
        const r = parseAnswerAction(arm, JSON.stringify(v));
        expect(['tool', 'final', 'invalid']).toContain(r.kind);
        if (r.kind !== 'invalid') {
          // 合法形态的键集必须精确:只有 action 为 tool / final 的对象才可能走到这里
          expect(typeof v === 'object' && v !== null && !Array.isArray(v)).toBe(true);
        }
      }),
      { numRuns: 300, seed: 20261216 },
    );
  });
  it('字节数超过上限的任意输入恒无效', () => {
    expectHolds(
      fc.property(
        fc.constantFrom('wiki', 'control'),
        fc.integer({ min: 1, max: 40 }),
        (arm, extra) => {
          const text =
            JSON.stringify({ action: 'final', answer: { kind: 'refuse' } }) +
            ' '.repeat(ANSWER_MAX_OUTPUT_BYTES + extra);
          expect(parseAnswerAction(arm, text)).toEqual({ kind: 'invalid', code: 'invalid_action' });
        },
      ),
      { numRuns: 40, seed: 20261216 },
    );
  });
});
