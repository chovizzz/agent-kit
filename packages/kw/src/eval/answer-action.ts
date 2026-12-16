import {
  ANSWER_MAX_ARG_CHARS,
  ANSWER_MAX_OUTPUT_BYTES,
  ANSWER_MAX_TEXT_CHARS,
} from './answer-prompt.js';
import type { AnswerErrorCode } from './answer-prompt.js';

/**
 * 答题动作的严格解析器(CONTRACT §19.16 续三):模型每轮输出必须恰是**一个** JSON 对象,键集精确相等,
 * 未知动作 / 未知工具 / 多余键 / 缺键 / 类型错 / 超长 / 孤立代理项一律判无效(返回固定错误码,不抛、不回显模型原文)。
 * 纯函数、零 IO;输入是任意字符串(适配器返回的文本),输出只有三种形态。
 */

export type AnswerArmName = 'wiki' | 'control';

export type ToolCall =
  | { tool: 'facts_index' }
  | { tool: 'read_page'; id: string }
  | { tool: 'read_fact'; id: string }
  | { tool: 'grep'; pattern: string }
  | { tool: 'read'; path: string };

export type FinalAnswer =
  | { kind: 'answer'; value: string; fact: string }
  | { kind: 'answer'; value: string; path: string; quote: string }
  | { kind: 'refuse' }
  | { kind: 'conflict' };

export type ParsedAction =
  | { kind: 'tool'; call: ToolCall }
  | { kind: 'final'; answer: FinalAnswer }
  | { kind: 'invalid'; code: AnswerErrorCode };

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const utf8 = new TextEncoder();

const isObj = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);
const keysAre = (o: Record<string, unknown>, want: readonly string[]): boolean => {
  const k = Object.keys(o).sort();
  return k.length === want.length && want.every((w, i) => w === k[i]);
};
const str = (x: unknown, max: number): x is string =>
  typeof x === 'string' && x.length >= 1 && x.length <= max && !LONE_SURROGATE.test(x);

const invalid = (code: AnswerErrorCode): ParsedAction => ({ kind: 'invalid', code });

function parseTool(arm: AnswerArmName, o: Record<string, unknown>): ParsedAction {
  if (!keysAre(o, ['action', 'args', 'tool'])) return invalid('invalid_action');
  const name = o['tool'];
  const args = o['args'];
  if (typeof name !== 'string') return invalid('invalid_action');
  if (!isObj(args)) return invalid('bad_args');
  const one = (field: string, max = ANSWER_MAX_ARG_CHARS): string | null =>
    keysAre(args, [field]) && str(args[field], max) ? (args[field] as string) : null;
  if (arm === 'wiki') {
    if (name === 'facts_index')
      return keysAre(args, [])
        ? { kind: 'tool', call: { tool: 'facts_index' } }
        : invalid('bad_args');
    if (name === 'read_page' || name === 'read_fact') {
      const id = one('id');
      return id === null ? invalid('bad_args') : { kind: 'tool', call: { tool: name, id } };
    }
    return invalid('unknown_tool');
  }
  if (name === 'grep') {
    const pattern = one('pattern');
    return pattern === null
      ? invalid('bad_args')
      : { kind: 'tool', call: { tool: 'grep', pattern } };
  }
  if (name === 'read') {
    const path = one('path');
    return path === null ? invalid('bad_args') : { kind: 'tool', call: { tool: 'read', path } };
  }
  return invalid('unknown_tool');
}

function parseFinal(arm: AnswerArmName, o: Record<string, unknown>): ParsedAction {
  if (!keysAre(o, ['action', 'answer'])) return invalid('invalid_action');
  const a = o['answer'];
  if (!isObj(a)) return invalid('invalid_action');
  const kind = a['kind'];
  if (kind === 'refuse' || kind === 'conflict')
    return keysAre(a, ['kind']) ? { kind: 'final', answer: { kind } } : invalid('invalid_action');
  if (kind !== 'answer') return invalid('invalid_action');
  if (arm === 'wiki') {
    if (!keysAre(a, ['fact', 'kind', 'value'])) return invalid('invalid_action');
    if (!str(a['value'], ANSWER_MAX_TEXT_CHARS) || !str(a['fact'], ANSWER_MAX_ARG_CHARS))
      return invalid('invalid_action');
    return { kind: 'final', answer: { kind: 'answer', value: a['value'], fact: a['fact'] } };
  }
  if (!keysAre(a, ['cite', 'kind', 'value'])) return invalid('invalid_action');
  const c = a['cite'];
  if (!isObj(c) || !keysAre(c, ['path', 'quote'])) return invalid('invalid_action');
  if (
    !str(a['value'], ANSWER_MAX_TEXT_CHARS) ||
    !str(c['path'], ANSWER_MAX_ARG_CHARS) ||
    !str(c['quote'], ANSWER_MAX_TEXT_CHARS)
  )
    return invalid('invalid_action');
  return {
    kind: 'final',
    answer: { kind: 'answer', value: a['value'], path: c['path'], quote: c['quote'] },
  };
}

/** 解析一轮模型输出;任何不符 -> `{kind:'invalid'}`,从不抛。 */
export function parseAnswerAction(arm: AnswerArmName, text: unknown): ParsedAction {
  // MUTATION-ANCHOR: M-S53B3B-ACTION-STRICT(放宽键集 / 类型 / 长度检查 -> 多余键、未知动作或超长输出被当作合法动作)
  if (typeof text !== 'string') return invalid('invalid_action');
  if (text.length > ANSWER_MAX_OUTPUT_BYTES || LONE_SURROGATE.test(text))
    return invalid('invalid_action');
  // MUTATION-ANCHOR: M-S53B3B-OUTPUT-BYTES-CAP(去掉字节上限 -> 多字节字符把单轮输出撑过 ANSWER_MAX_OUTPUT_BYTES 仍被接收)
  if (utf8.encode(text).length > ANSWER_MAX_OUTPUT_BYTES) return invalid('invalid_action');
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return invalid('invalid_action');
  }
  if (!isObj(j)) return invalid('invalid_action');
  if (j['action'] === 'tool') return parseTool(arm, j);
  if (j['action'] === 'final') return parseFinal(arm, j);
  return invalid('invalid_action');
}
