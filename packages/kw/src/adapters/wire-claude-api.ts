/**
 * claude-api 编解码 = Anthropic Messages API(纯函数)。
 * wire_version 依据:Anthropic API「Messages」与「Stop reasons」(2026-12-10 核对):
 *  - POST /v1/messages;头 x-api-key、anthropic-version: 2023-06-01、content-type;请求 model / max_tokens / system / messages / temperature / stream。
 *  - 响应 content[] 文本块 {type:'text', text};stop_reason ∈ end_turn | max_tokens | stop_sequence | tool_use | pause_turn | refusal |
 *    model_context_window_exceeded;usage.{input_tokens, output_tokens}。
 * 只做 stream:false;含非文本块 -> bad_response(不猜)。
 */
import type { WireCodec } from '../ports/wire.js';
import type { ModelResult } from '../ports/model.js';
import { isRecord, mapStatus, parseJsonObject, protocolError, strictUsage } from './wire-common.js';

export const claudeApiCodec: WireCodec = {
  wire_version: 'anthropic-messages@2023-06-01/2026-12',
  encode(req, ctx) {
    return {
      path: '/v1/messages',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: ctx.model,
        // MUTATION-ANCHOR: M-WIRE-MAXTOK
        max_tokens: req.max_output_tokens,
        ...(req.system !== '' ? { system: req.system } : {}),
        messages: [{ role: 'user', content: req.user }],
        temperature: ctx.temperature,
        stream: false,
      }),
    };
  },
  authHeader: (key) => ({ name: 'x-api-key', value: key }),
  decode(res): ModelResult {
    const st = mapStatus(res);
    if (st !== null) return st;
    const p = parseJsonObject(res.body);
    if (!p.ok) return p.err;
    const stop = p.value['stop_reason'];
    const content = p.value['content'];
    // 文本是否可用与用量是否可信分别判定:用量独立严格校验,所有拒绝分支都带回(预算按实际结算,超额可见)
    const usage = strictUsage(p.value['usage'], 'input_tokens', 'output_tokens');
    if (typeof stop !== 'string' || !Array.isArray(content))
      return protocolError('bad_response', usage);
    // 只认结构化 stop_reason
    if (stop === 'refusal') return { kind: 'policy_refusal', code: 'refusal', usage };
    if (stop === 'max_tokens' || stop === 'model_context_window_exceeded')
      return protocolError('truncated_output', usage);
    if (stop !== 'end_turn' && stop !== 'stop_sequence')
      return protocolError('unexpected_finish', usage);
    let text = '';
    let n = 0;
    for (const b of content) {
      if (!isRecord(b) || b['type'] !== 'text' || typeof b['text'] !== 'string')
        return protocolError('bad_response', usage);
      text += b['text'];
      n++;
    }
    if (n === 0) return protocolError('bad_response', usage);
    return { kind: 'ok', text, usage };
  },
};
