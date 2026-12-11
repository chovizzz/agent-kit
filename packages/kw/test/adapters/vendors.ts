import { claudeApiCodec } from '../../src/adapters/wire-claude-api.js';
import { gatewayCodec } from '../../src/adapters/wire-gateway.js';
import type { Vendor } from './wire-suite.js';

/**
 * 网关 = OpenAI 兼容 Chat Completions。字段来源(官方文档,2026-12-10 核对):
 *  - 响应:choices[].{finish_reason, message.{content, refusal}};finish_reason ∈ stop | length | tool_calls | content_filter | function_call;
 *    usage.{prompt_tokens, completion_tokens, total_tokens}。
 *  - 鉴权:Authorization: Bearer <key>。请求:model / messages[{role,content}] / max_tokens / temperature / stream。
 */
export const gUsage = (i: number, o: number): Record<string, unknown> => ({
  prompt_tokens: i,
  completion_tokens: o,
  total_tokens: i + o,
});
export const gBody = (
  content: unknown,
  finish: unknown,
  u?: Record<string, unknown>,
  refusal: unknown = null,
): Record<string, unknown> => ({
  id: 'chatcmpl-x',
  object: 'chat.completion',
  choices: [{ index: 0, message: { role: 'assistant', content, refusal }, finish_reason: finish }],
  ...(u === undefined ? {} : { usage: u }),
});

export const gatewayVendor: Vendor = {
  name: 'gateway(OpenAI 兼容)',
  codec: gatewayCodec,
  path: '/chat/completions',
  auth: (k) => ({ name: 'authorization', value: `Bearer ${k}` }),
  maxTokensKey: 'max_tokens',
  inKey: 'prompt_tokens',
  outKey: 'completion_tokens',
  usage: gUsage,
  ok: (t, u) => gBody(t, 'stop', u),
  refusal: (u) => gBody(null, 'stop', u, 'I cannot help with that.'),
  truncated: (u) => gBody('partial', 'length', u),
  foreignStop: () => gBody(null, 'tool_calls', gUsage(1, 1)),
  noText: () => gBody(null, 'stop', gUsage(1, 1)),
  readReq: (b) => {
    const o = b as {
      model: unknown;
      temperature: unknown;
      stream: unknown;
      messages: Array<{ role: string; content: string }>;
    };
    const sys = o.messages.filter((m) => m.role === 'system');
    const usr = o.messages.filter((m) => m.role === 'user');
    if (usr.length !== 1 || sys.length > 1 || o.messages.length !== usr.length + sys.length)
      throw new Error('messages 形状不符');
    return {
      system: sys[0]?.content,
      user: (usr[0] as { content: string }).content,
      model: o.model,
      temperature: o.temperature,
      stream: o.stream,
    };
  },
};

/**
 * claude-api = Anthropic Messages API。字段来源(官方文档,2026-12-10 核对):
 *  - POST /v1/messages;头 x-api-key、anthropic-version、content-type;请求 model / max_tokens / system / messages / temperature / stream。
 *  - 响应:content[] 文本块 {type:'text', text};stop_reason ∈ end_turn | max_tokens | stop_sequence | tool_use | pause_turn | refusal |
 *    model_context_window_exceeded;usage.{input_tokens, output_tokens}。
 */
export const cUsage = (i: number, o: number): Record<string, unknown> => ({
  input_tokens: i,
  output_tokens: o,
});
export const cBody = (
  content: unknown,
  stop: unknown,
  u?: Record<string, unknown>,
): Record<string, unknown> => ({
  id: 'msg_x',
  type: 'message',
  role: 'assistant',
  model: 'm-test',
  content,
  stop_reason: stop,
  stop_sequence: null,
  ...(u === undefined ? {} : { usage: u }),
});
const text = (t: unknown): unknown[] => [{ type: 'text', text: t }];

export const claudeVendor: Vendor = {
  name: 'claude-api(Anthropic Messages)',
  codec: claudeApiCodec,
  path: '/v1/messages',
  auth: (k) => ({ name: 'x-api-key', value: k }),
  maxTokensKey: 'max_tokens',
  inKey: 'input_tokens',
  outKey: 'output_tokens',
  usage: cUsage,
  ok: (t, u) => cBody(text(t), 'end_turn', u),
  refusal: (u) => cBody([], 'refusal', u),
  truncated: (u) => cBody(text('partial'), 'max_tokens', u),
  foreignStop: () => cBody(text('x'), 'tool_use', cUsage(1, 1)),
  noText: () => cBody([], 'end_turn', cUsage(1, 1)),
  readReq: (b) => {
    const o = b as {
      model: unknown;
      temperature: unknown;
      stream: unknown;
      system?: string;
      messages: Array<{ role: string; content: string }>;
    };
    if (o.messages.length !== 1 || o.messages[0]?.role !== 'user')
      throw new Error('messages 形状不符');
    return {
      system: o.system,
      user: (o.messages[0] as { content: string }).content,
      model: o.model,
      temperature: o.temperature,
      stream: o.stream,
    };
  },
};
