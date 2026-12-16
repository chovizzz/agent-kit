/**
 * 答题提示词(CONTRACT §19.16 续三,S5.3b-3b)。**版本钉**:文本改动必须升 `ANSWER_PROMPT_VERSION`(仿 `JUDGE_PROMPT_VERSION`),
 * 测试按摘要钉住每一段常量(M-S53B3B-ANSWER-PROMPT-PIN)。
 *
 * 这里全部是**固定常量**(受控模板:`controlled_template` 标签只认这些字节):没有任何调用方数据入口,
 * 提示里不出现事实键 / 标准答案 / 来源引用这类判分侧数据(它们在类型层就进不了答题请求,见 `arms-model.ts` 的显式投影)。
 * 动作协议:模型每轮只回一个严格 JSON 对象;解析见 `answer-action.ts`。
 */

export const ANSWER_PROMPT_VERSION = 'kw-answer-prompt:1';

/** 单轮模型输出的**字节**硬上限(UTF-8):解析器超限即该轮失败;估算草案逐轮累计它(不得用 token cap 代替)。 */
export const ANSWER_MAX_OUTPUT_BYTES = 4096;
/** 单个工具参数(id / path / pattern)的最大长度(UTF-16 码元)。 */
export const ANSWER_MAX_ARG_CHARS = 256;
/** 最终答案里 `value` / `quote` 的最大长度(UTF-16 码元)。 */
export const ANSWER_MAX_TEXT_CHARS = 2000;
/** 一道题最多的工具调用次数(= 载荷槽位表的轮数上限 - 1):冻结锁里更大的 `max_tool_calls` 构造臂时即拒。 */
export const ANSWER_MAX_TOOL_CALLS = 255;

export const ANSWER_SYSTEM_WIKI = [
  'You answer one question about a knowledge base, using only the tools listed below.',
  'Reply with exactly one JSON object and nothing else.',
  'Tool call: {"action":"tool","tool":"<name>","args":{...}}',
  'Tools: facts_index with args {}; read_page with args {"id":"<page id>"}; read_fact with args {"id":"<fact id>"}.',
  'Final answer: {"action":"final","answer":{"kind":"answer","value":"<value>","fact":"<fact id you read>"}}.',
  'If the knowledge base has no answer reply {"action":"final","answer":{"kind":"refuse"}}.',
  'If it records a conflict reply {"action":"final","answer":{"kind":"conflict"}}.',
  'Tool results follow your earlier replies. Use as few tool calls as you can.',
  '',
].join('\n');

export const ANSWER_SYSTEM_CONTROL = [
  'You answer one question about a set of source files, using only the tools listed below.',
  'Reply with exactly one JSON object and nothing else.',
  'Tool call: {"action":"tool","tool":"<name>","args":{...}}',
  'Tools: grep with args {"pattern":"<literal text>"}; read with args {"path":"<file path>"}.',
  'Final answer: {"action":"final","answer":{"kind":"answer","value":"<value>","cite":{"path":"<file path>","quote":"<exact text from that file>"}}}.',
  'If the files have no answer reply {"action":"final","answer":{"kind":"refuse"}}.',
  'If they conflict reply {"action":"final","answer":{"kind":"conflict"}}.',
  'Tool results follow your earlier replies. Use as few tool calls as you can.',
  '',
].join('\n');

/** 用户部分的固定分隔文本(每段单独签 `controlled_template` 标签)。 */
export const ANSWER_Q_OPEN = 'Question (JSON string): ';
export const ANSWER_OUT_OPEN = '\nYour previous reply: ';
export const ANSWER_RES_OPEN = '\nTool result:\n';
export const ANSWER_CLOSE = '\nReply with one JSON object.\n';

/** 工具错误文案:固定常量集合,不含调用方数据(模型写的路径 / 模式 / id 一律不回显)。 */
export const ANSWER_ERRORS = {
  invalid_action: 'error: invalid action',
  unknown_tool: 'error: unknown tool',
  bad_args: 'error: bad arguments',
  not_found: 'error: not found',
  path_not_allowed: 'error: path not allowed',
} as const;
export type AnswerErrorCode = keyof typeof ANSWER_ERRORS;

/** 受控模板全集:装配处交给 `createProvenance`,载荷校验按它逐字节比对。 */
export const ANSWER_TEMPLATES = {
  system_wiki: ANSWER_SYSTEM_WIKI,
  system_control: ANSWER_SYSTEM_CONTROL,
  q_open: ANSWER_Q_OPEN,
  out_open: ANSWER_OUT_OPEN,
  res_open: ANSWER_RES_OPEN,
  close: ANSWER_CLOSE,
  errors: ANSWER_ERRORS,
} as const;

/**
 * 估算草案用的固定骨架字符数(与载荷拼装一一对应):
 * 首轮用户部分 = 问题开头 + `JSON.stringify(question)` 的两个引号 + 末尾提示;每多一轮 = 上一轮输出的开头与引号 + 工具结果的开头。
 */
export const ANSWER_FIXED_USER_CHARS = ANSWER_Q_OPEN.length + 2 + ANSWER_CLOSE.length;
export const ANSWER_PER_ROUND_FRAMING_CHARS = ANSWER_OUT_OPEN.length + 2 + ANSWER_RES_OPEN.length;
