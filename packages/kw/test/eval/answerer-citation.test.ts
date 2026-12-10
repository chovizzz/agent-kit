import { describe, expect, it } from 'vitest';
import { answerFromWiki } from '../../src/eval/answerer.js';
import type { Question } from '../../src/eval/classify.js';

/** KW1h #8:引文区间按格式解码后再核对(json/csv 的 value_span 是原始 token,dec 是解码值上的 code point 区间)。 */
const enc = new TextEncoder();
const Q = {
  id: 'q',
  question: '?',
  expect: { kind: 'answer', fact_key: 'task/a/status' },
} as Question;

type Loc = Record<string, unknown>;

async function holds(file: string, loc: Loc, value: string): Promise<boolean | undefined> {
  const bytes = enc.encode(file);
  const rec = {
    fact_id: 'f-1',
    page: 'p.md',
    anchor: 'a',
    entity: { type: 'task', key: 'k:a' },
    attribute: 'status',
    scope: '',
    outcome: 'current',
    rows: [
      {
        row_id: 'r',
        status: 'current',
        reason: '',
        value,
        evidence: [{ file: 'f', locator: loc }],
      },
    ],
  };
  const view = {
    readPage: async () => ({ text: JSON.stringify({ release_id: 'x', facts: { 'f-1': rec } }) }),
    readFact: async () => rec as never,
  };
  const a = await answerFromWiki(view as never, Q, async (f) => (f === 'f' ? bytes : null));
  return a.kind === 'answer' ? a.citationOk : undefined;
}

/** 在 file 文本里按子串定位原始 token 的字节区间。 */
function span(file: string, token: string): { start: number; end: number } {
  const i = file.indexOf(token);
  if (i < 0) throw new Error('token not in file');
  const start = enc.encode(file.slice(0, i)).length;
  return { start, end: start + enc.encode(token).length };
}
const cps = (s: string): number => Array.from(s).length;
const jloc = (file: string, token: string, dec: { start: number; end: number }): Loc => ({
  kind: 'json',
  record_index: 0,
  pointer: '/s',
  value_span: span(file, token),
  dec,
});
const cloc = (file: string, token: string, dec: { start: number; end: number }): Loc => ({
  kind: 'csv',
  record_index: 0,
  column: 1,
  value_span: span(file, token),
  dec,
});

describe('json:引文在解码值上核对', () => {
  const tok = '"say \\"hi\\" now"'; // 解码值:say "hi" now
  const file = `{"s":${tok}}`;
  const decoded = 'say "hi" now';
  it('含转义的真实解码值通过(原始 token 里没有该子串,旧实现误拒)', async () => {
    expect(await holds(file, jloc(file, tok, { start: 0, end: cps(decoded) }), 'say "hi"')).toBe(
      true,
    );
  });
  it('原始 token 里的转义序列文本不算解码值(旧实现误过)', async () => {
    const t = '"\\u0061bc"'; // 解码 abc
    const f = `{"s":${t}}`;
    expect(await holds(f, jloc(f, t, { start: 0, end: 3 }), '\\u0061')).toBe(false);
    expect(await holds(f, jloc(f, t, { start: 0, end: 3 }), 'abc')).toBe(true);
  });
  it('dec 区间之外出现的值不算(旧实现看整个 token)', async () => {
    const t = '"abc def"';
    const f = `{"s":${t}}`;
    expect(await holds(f, jloc(f, t, { start: 0, end: 3 }), 'def')).toBe(false);
    expect(await holds(f, jloc(f, t, { start: 4, end: 7 }), 'def')).toBe(true);
  });
  it('dec 按 code point 计(前有代理对时单位下标会错位)', async () => {
    const t = '"😀ab"';
    const f = `{"s":${t}}`;
    expect(await holds(f, jloc(f, t, { start: 1, end: 3 }), 'ab')).toBe(true);
    expect(await holds(f, jloc(f, t, { start: 2, end: 4 }), 'ab')).toBe(false);
  });
  it('非字符串叶子:数字 token 取原文', async () => {
    const f = '{"s":42}';
    expect(await holds(f, jloc(f, '42', { start: 0, end: 2 }), '42')).toBe(true);
  });
  it.each([
    ['dec 越界', { start: 0, end: 99 }],
    ['dec 反向', { start: 3, end: 2 }],
    ['dec 为空', { start: 1, end: 1 }],
    ['dec 负数', { start: -1, end: 2 }],
    ['dec 非整数', { start: 0.5, end: 2 }],
  ])('非法 dec(%s)-> 不成立', async (_n, dec) => {
    const t = '"abcdef"';
    const f = `{"s":${t}}`;
    expect(await holds(f, jloc(f, t, dec as { start: number; end: number }), 'ab')).toBe(false);
  });
  it('value_span 越界 / 缺失 / token 不是合法 JSON 值 -> 不成立', async () => {
    const t = '"abcdef"';
    const f = `{"s":${t}}`;
    const dec = { start: 0, end: 4 };
    expect(await holds(f, { ...jloc(f, t, dec), value_span: { start: 0, end: 999 } }, 'abcd')).toBe(
      false,
    );
    expect(await holds(f, { kind: 'json', record_index: 0, pointer: '/s', dec }, 'abcd')).toBe(
      false,
    );
    expect(await holds(f, { ...jloc(f, t, dec), value_span: { start: 0, end: 3 } }, 'abcd')).toBe(
      false,
    );
  });
  it('未知 locator 种类 -> 不成立', async () => {
    const f = '{"s":"abcd"}';
    expect(
      await holds(f, { ...jloc(f, '"abcd"', { start: 0, end: 4 }), kind: 'xml' }, 'abcd'),
    ).toBe(false);
  });
});

describe('csv:引文在解码值上核对', () => {
  const tok = '"a""b"'; // 解码 a"b
  const file = `x,${tok},y\n`;
  it('双引号转义还原后通过', async () => {
    expect(await holds(file, cloc(file, tok, { start: 0, end: 3 }), 'a"b')).toBe(true);
  });
  it('原始 token 的转义文本不算解码值', async () => {
    expect(await holds(file, cloc(file, tok, { start: 0, end: 3 }), 'a""b')).toBe(false);
  });
  it('未加引号的字段取原文', async () => {
    expect(await holds(file, cloc(file, 'y', { start: 0, end: 1 }), 'y')).toBe(true);
  });
});

describe('md:字节区间(语义不变)', () => {
  it('区间含声明值通过;不含则否', async () => {
    const f = 'The status is done.';
    const s = span(f, 'status is done');
    expect(await holds(f, { kind: 'md', ...s }, 'done')).toBe(true);
    expect(await holds(f, { kind: 'md', ...s }, 'open')).toBe(false);
  });
});

describe('value_span 末端越过文件末尾(subarray 会静默截断成「恰好是 token」)-> 不成立(M-CITE-DECODED/6)', () => {
  it('md:区间 end 越过 EOF,截断后的尾部含声明值也不成立', async () => {
    const f = 'The status is done.';
    const start = span(f, 'done').start;
    expect(await holds(f, { kind: 'md', start, end: start + 500 }, 'done')).toBe(false);
    // 对照:end 恰在文件内则成立
    expect(await holds(f, { kind: 'md', start, end: start + 4 }, 'done')).toBe(true);
  });
  it('json:token 位于文件末尾,end 越过 EOF 不成立(对照:精确 end 成立)', async () => {
    const f = '"abcdef"';
    const ok = { kind: 'json', record_index: 0, pointer: '', dec: { start: 0, end: 4 } };
    expect(await holds(f, { ...ok, value_span: { start: 0, end: f.length } }, 'abcd')).toBe(true);
    expect(await holds(f, { ...ok, value_span: { start: 0, end: f.length + 1 } }, 'abcd')).toBe(
      false,
    );
  });
  it('csv:末字段位于文件末尾,end 越过 EOF 不成立(对照:精确 end 成立)', async () => {
    const f = 'x,abcdef';
    const s0 = span(f, 'abcdef').start;
    const ok = { kind: 'csv', record_index: 0, column: 1, dec: { start: 0, end: 4 } };
    expect(await holds(f, { ...ok, value_span: { start: s0, end: f.length } }, 'abcd')).toBe(true);
    expect(await holds(f, { ...ok, value_span: { start: s0, end: f.length + 3 } }, 'abcd')).toBe(
      false,
    );
  });
});
