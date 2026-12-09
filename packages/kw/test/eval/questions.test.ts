import { describe, expect, it } from 'vitest';
import { classifyAnswer } from '../../src/eval/classify.js';
import { parseQuestions } from '../../src/eval/questions.js';
import { readExamples } from '../helpers/cli-env.js';

const ex = readExamples();
const bytes = ex.get('questions.json') as Uint8Array;
const digest = new TextDecoder().decode(ex.get('QUESTIONS.sha256') as Uint8Array);

describe('冻结题集(§13.4)', () => {
  it('摘要核对通过,约 12 题,id 唯一', () => {
    const qs = parseQuestions(bytes, digest);
    expect(qs).toHaveLength(12);
    expect(new Set(qs.map((q) => q.id)).size).toBe(12);
    expect(new Set(qs.map((q) => q.expect.kind))).toEqual(
      new Set(['answer', 'refuse', 'conflict']),
    );
  });
  it('负例:题集任意一字节被改 -> E_EVAL_QUESTIONS_DIGEST(不读题)', () => {
    const t = new TextDecoder().decode(bytes).replace('Dana', 'Dane');
    expect(() => parseQuestions(new TextEncoder().encode(t), digest)).toThrow(
      /E_EVAL_QUESTIONS_DIGEST|DIGEST/,
    );
  });
  it('负例:摘要文件被改 / 格式不对 -> 拒绝', () => {
    expect(() =>
      parseQuestions(
        bytes,
        digest.replace(/^./, (c) => (c === '0' ? '1' : '0')),
      ),
    ).toThrow();
    expect(() => parseQuestions(bytes, 'abc  questions.json\n')).toThrow();
    expect(() => parseQuestions(bytes, digest.replace('questions.json', 'other.json'))).toThrow();
  });
  it('QUESTIONS.sha256 是 `<hex>  questions.json` 一行', () => {
    expect(digest).toMatch(/^[0-9a-f]{64} {2}questions\.json\n$/);
  });
});

describe('classifyAnswer 分类', () => {
  const ans = (value: string, citationOk = true) => ({
    kind: 'answer' as const,
    value,
    citationOk,
    factPresent: true as const,
  });
  it('逐类各一例', () => {
    expect(classifyAnswer({ kind: 'answer', value: 'a' }, ans('a'))).toBeNull();
    expect(classifyAnswer({ kind: 'answer', value: 'a' }, ans('b'))).toBe('wrong_current');
    expect(classifyAnswer({ kind: 'answer', value: 'a' }, ans('a', false))).toBe(
      'citation_unsupported',
    );
    expect(
      classifyAnswer({ kind: 'answer', value: 'a' }, { kind: 'refuse', factPresent: false }),
    ).toBe('key_fact_dropped');
    expect(
      classifyAnswer({ kind: 'answer', value: 'a' }, { kind: 'refuse', factPresent: true }),
    ).toBe('kind_mismatch');
    expect(classifyAnswer({ kind: 'refuse' }, ans('a'))).toBe('should_refuse_answered');
    expect(classifyAnswer({ kind: 'refuse' }, { kind: 'refuse', factPresent: true })).toBeNull();
    expect(classifyAnswer({ kind: 'conflict' }, ans('a'))).toBe('conflict_missed');
    expect(
      classifyAnswer({ kind: 'conflict' }, { kind: 'conflict', factPresent: true }),
    ).toBeNull();
    expect(classifyAnswer({ kind: 'conflict' }, { kind: 'refuse', factPresent: true })).toBe(
      'kind_mismatch',
    );
  });
});
