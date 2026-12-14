/**
 * 网关编解码 = OpenAI 兼容 Chat Completions(纯函数)。
 * wire_version 依据:OpenAI API reference「Chat Completions」(2026-12-10 核对):
 *  - 响应 choices[].finish_reason ∈ stop | length | tool_calls | content_filter | function_call;message.content: string|null;
 *    message.refusal: string|null;usage.{prompt_tokens, completion_tokens}。
 *  - 鉴权用 Bearer 方案头;请求 model / messages / max_tokens / temperature / stream(兼容网关通用键 max_tokens)。
 * 只做 stream:false;choices 必须恰好 1 个。
 */
import type { WireCodec } from '../ports/wire.js';
import type { ModelResult } from '../ports/model.js';
import { isRecord, mapStatus, parseJsonObject, protocolError, strictUsage } from './wire-common.js';

export const gatewayCodec: WireCodec = {
  wire_version: 'openai-chat-completions@2026-12',
  encode(req, ctx) {
    const messages: Array<{ role: 'system' | 'user'; content: string }> = [];
    if (req.system !== '') messages.push({ role: 'system', content: req.system });
    messages.push({ role: 'user', content: req.user });
    return {
      path: '/chat/completions',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        model: ctx.model,
        messages,
        // MUTATION-ANCHOR: M-WIRE-MAXTOK
        max_tokens: req.max_output_tokens,
        temperature: ctx.temperature,
        stream: false,
      }),
    };
  },
  authHeader: (key) => ({ name: 'authorization', value: `Bearer ${key}` }),
  decode(res): ModelResult {
    const st = mapStatus(res);
    if (st !== null) return st;
    const p = parseJsonObject(res.body);
    if (!p.ok) return p.err;
    // 文本是否可用与用量是否可信分别判定:用量独立严格校验,所有拒绝分支都带回(预算按实际结算,超额可见)
    const usage = strictUsage(p.value['usage'], 'prompt_tokens', 'completion_tokens');
    const choices = p.value['choices'];
    if (!Array.isArray(choices) || choices.length !== 1 || !isRecord(choices[0]))
      return protocolError('bad_response', usage);
    const ch = choices[0];
    const msg = ch['message'];
    const finish = ch['finish_reason'];
    if (!isRecord(msg) || typeof finish !== 'string') return protocolError('bad_response', usage);
    const refusal = msg['refusal'];
    // 只认结构化字段:message.refusal 非空字符串 / finish_reason=content_filter
    if (typeof refusal === 'string' && refusal !== '')
      return { kind: 'policy_refusal', code: 'model_refusal', usage };
    if (finish === 'content_filter')
      return { kind: 'policy_refusal', code: 'content_filter', usage };
    if (finish === 'length') return protocolError('truncated_output', usage);
    if (finish !== 'stop') return protocolError('unexpected_finish', usage);
    if (typeof msg['content'] !== 'string') return protocolError('bad_response', usage);
    return { kind: 'ok', text: msg['content'], usage };
  },
};
