import { describe, expect, it } from 'vitest';
import {
  ANSWER_CLOSE,
  ANSWER_ERRORS,
  ANSWER_FIXED_USER_CHARS,
  ANSWER_MAX_OUTPUT_BYTES,
  ANSWER_MAX_TOOL_CALLS,
  ANSWER_OUT_OPEN,
  ANSWER_PER_ROUND_FRAMING_CHARS,
  ANSWER_PROMPT_VERSION,
  ANSWER_Q_OPEN,
  ANSWER_RES_OPEN,
  ANSWER_SYSTEM_CONTROL,
  ANSWER_SYSTEM_WIKI,
  ANSWER_TEMPLATES,
} from '../../src/eval/answer-prompt.js';
import { ANSWER_MAX_TURNS } from '../../src/model/provenance.js';
import { sha256Hex } from '../../src/util/hash.js';

/**
 * 答题提示词版本钉(M-S53B3B-ANSWER-PROMPT-PIN):每一段受控常量的摘要钉在这里;改文本必须同时升 `ANSWER_PROMPT_VERSION`
 * 并重钉摘要(本测试同时钉版本号,二者不同步就红)。提示词里不得出现判分侧数据的名字。
 */
const PINS: Array<[string, string, string]> = [
  [
    'wiki 系统提示',
    ANSWER_SYSTEM_WIKI,
    'f03e117af0140acd3fd7964376dbde5b7538a16bc14fe1745c28c6d694bf0274',
  ],
  [
    'control 系统提示',
    ANSWER_SYSTEM_CONTROL,
    'a57809e0ba07de3bc0363a299194095c5ffcdedb94e0a789dfd02de5f9841464',
  ],
  ['问题开头', ANSWER_Q_OPEN, '213ad269669a8967bbd7656371126975393455ee037a71ea171f8ea441f5a451'],
  [
    '上轮输出开头',
    ANSWER_OUT_OPEN,
    '99ad9ae640fe3c32bf7ff94aaea73e8e209377a8d9e36b69edc46204e6424566',
  ],
  [
    '工具结果开头',
    ANSWER_RES_OPEN,
    '5960d0f77928cc3b761c4af1c15eb0dc0c50ee5df2903da5a9a3108e59d79f97',
  ],
  ['末尾提示', ANSWER_CLOSE, '30efd1b6e30eee9d8854fdf0cb8b9efd2e0f884083bf523a9c42d437dca1f2bb'],
];

describe('提示词版本钉', () => {
  it('版本号', () => {
    expect(ANSWER_PROMPT_VERSION).toBe('kw-answer-prompt:1');
  });
  for (const [name, text, digest] of PINS)
    it(`摘要钉住 ${name}`, () => {
      expect(sha256Hex(text)).toBe(digest);
    });
  it('错误文案集合的摘要', () => {
    expect(sha256Hex(JSON.stringify(ANSWER_ERRORS))).toBe(
      'c447ecd10b2237fa7b907f70e3361c14c0d435e29c53ef3edf2ccb91dd81abcd',
    );
  });
  it('模板全集与各常量逐项相同,错误表不是另一份拷贝', () => {
    expect(ANSWER_TEMPLATES.system_wiki).toBe(ANSWER_SYSTEM_WIKI);
    expect(ANSWER_TEMPLATES.system_control).toBe(ANSWER_SYSTEM_CONTROL);
    expect(ANSWER_TEMPLATES.q_open).toBe(ANSWER_Q_OPEN);
    expect(ANSWER_TEMPLATES.out_open).toBe(ANSWER_OUT_OPEN);
    expect(ANSWER_TEMPLATES.res_open).toBe(ANSWER_RES_OPEN);
    expect(ANSWER_TEMPLATES.close).toBe(ANSWER_CLOSE);
    expect(ANSWER_TEMPLATES.errors).toBe(ANSWER_ERRORS);
  });
});

describe('提示词里没有判分侧数据的名字', () => {
  const all = [
    ANSWER_SYSTEM_WIKI,
    ANSWER_SYSTEM_CONTROL,
    ANSWER_Q_OPEN,
    ANSWER_OUT_OPEN,
    ANSWER_RES_OPEN,
    ANSWER_CLOSE,
    ...Object.values(ANSWER_ERRORS),
  ];
  for (const word of ['fact_key', 'expect', 'source_ref', 'answers_sha', 'questions_sha', 'lock'])
    it(`不含 word`, () => {
      for (const t of all) expect(t.toLowerCase()).not.toContain(word);
    });
});

describe('常量口径', () => {
  it('骨架字符数与拼装一致', () => {
    expect(ANSWER_FIXED_USER_CHARS).toBe(ANSWER_Q_OPEN.length + 2 + ANSWER_CLOSE.length);
    expect(ANSWER_PER_ROUND_FRAMING_CHARS).toBe(
      ANSWER_OUT_OPEN.length + 2 + ANSWER_RES_OPEN.length,
    );
  });
  it('工具调用上限与载荷轮数上限相容:最后一轮的前序轮数不超过载荷上限', () => {
    expect(ANSWER_MAX_TOOL_CALLS).toBeLessThanOrEqual(ANSWER_MAX_TURNS);
    expect(ANSWER_MAX_OUTPUT_BYTES).toBeGreaterThan(0);
  });
});
