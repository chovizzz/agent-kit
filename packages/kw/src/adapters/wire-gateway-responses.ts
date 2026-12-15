/**
 * 网关编解码 = OpenAI Responses(纯函数;CONTRACT §19.11)。
 * wire_version 依据:OpenAI Responses API 的官方 SDK 类型定义(5.16.0,由官方接口规范生成;2026-12-15 本机核对,未联网对照官网文档页):
 *  - 请求(POST 相对路径 /responses):model / input(字符串)/ instructions / max_output_tokens / temperature / stream。
 *  - 响应:object='response';status ∈ completed | failed | in_progress | cancelled | queued | incomplete;
 *    incomplete_details.reason ∈ max_output_tokens | content_filter;
 *    output[] 项 type=message(content[] 块 output_text{text} | refusal{refusal})、reasoning 及其它工具类项;
 *    usage.{input_tokens, output_tokens}。SDK 的 output_text 聚合字段不是线上字段,不使用。
 * 未知字段口径:决定结果的判别值(object / status / incomplete_details.reason / 输出项 type / 内容块 type)用封闭枚举,
 * 未识别 → protocol_error;旁路键忽略(与聊天补全编解码一致)。先验完整结构、再归类,拒绝与文本都只在整体结构通过后产生。
 * 只做 stream:false。
 */
import type { WireCodec } from '../ports/wire.js';
import type { ModelResult, Usage } from '../ports/model.js';
import { isRecord, mapStatus, parseJsonObject, protocolError, strictUsage } from './wire-common.js';

type Block = { kind: 'text'; text: string } | { kind: 'refusal' };

/** 内容块:封闭集 {output_text, refusal};任何其它形状 → null。 */
function readBlock(b: unknown): Block | null {
  if (!isRecord(b)) return null;
  const t = b['type'];
  if (t === 'output_text')
    return typeof b['text'] === 'string' ? { kind: 'text', text: b['text'] } : null;
  // MUTATION-ANCHOR: M-RESP-REFUSAL-STRUCT
  if (t === 'refusal')
    return typeof b['refusal'] === 'string' && b['refusal'] !== '' ? { kind: 'refusal' } : null;
  return null;
}

type Scanned = { err: ProtoCode } | { blocks: Block[]; messages: number };
type ProtoCode = 'bad_response' | 'unexpected_output_item';

/** 先验完整结构(项与块的判别值 / 形状,封闭集);不判条数与文本是否存在,那是 completed 的归类规则。 */
function scanOutput(output: unknown): Scanned {
  if (!Array.isArray(output)) return { err: 'bad_response' };
  const msgs: Array<Record<string, unknown>> = [];
  for (const item of output) {
    if (!isRecord(item) || typeof item['type'] !== 'string') return { err: 'bad_response' };
    // MUTATION-ANCHOR: M-RESP-ITEM-CLOSED
    if (item['type'] === 'reasoning') continue;
    if (item['type'] !== 'message') return { err: 'unexpected_output_item' };
    msgs.push(item);
  }
  const blocks: Block[] = [];
  for (const m of msgs) {
    const content = m['content'];
    if (!Array.isArray(content)) return { err: 'bad_response' };
    for (const raw of content) {
      // MUTATION-ANCHOR: M-RESP-BLOCK-CLOSED
      const blk = readBlock(raw);
      if (blk === null) return { err: 'bad_response' };
      blocks.push(blk);
    }
  }
  return { blocks, messages: msgs.length };
}

function decodeCompleted(output: unknown, usage: Usage): ModelResult {
  const sc = scanOutput(output);
  if ('err' in sc) return protocolError(sc.err, usage);
  if (sc.messages !== 1) return protocolError('bad_response', usage);
  const texts: string[] = [];
  let refused = false;
  for (const blk of sc.blocks) {
    if (blk.kind === 'refusal') refused = true;
    else texts.push(blk.text);
  }
  if (refused) return { kind: 'policy_refusal', code: 'model_refusal', usage };
  if (texts.length === 0) return protocolError('bad_response', usage);
  return { kind: 'ok', text: texts.join(''), usage };
}

export const gatewayResponsesCodec: WireCodec = {
  wire_version: 'openai-responses@2026-12',
  encode(req, ctx) {
    return {
      path: '/responses',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        model: ctx.model,
        input: req.user,
        // system 为空则不发空 instructions
        ...(req.system !== '' ? { instructions: req.system } : {}),
        // MUTATION-ANCHOR: M-RESP-MAXTOK
        max_output_tokens: req.max_output_tokens,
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
    const b = p.value;
    // 文本是否可用与用量是否可信分别判定:用量独立严格校验,所有拒绝分支都带回
    // MUTATION-ANCHOR: M-RESP-USAGE-STRICT
    const usage = strictUsage(b['usage'], 'input_tokens', 'output_tokens');
    if (b['object'] !== 'response') return protocolError('bad_response', usage);
    const status = b['status'];
    // MUTATION-ANCHOR: M-RESP-STATUS-CLOSED
    if (status === 'completed') return decodeCompleted(b['output'], usage);
    if (status === 'incomplete') {
      // 先验结构再归类:output 可缺(null / 缺失)或为任意条数(含零条消息、只有 reasoning);
      // 一旦带 output,项与块按 completed 同一封闭规则验,未知项 / 未知块 / 错型 -> protocol_error,不得落成 content_filter 拒答
      const o = b['output'];
      // MUTATION-ANCHOR: M-RESP-INCOMPLETE-STRUCT
      if (o !== undefined && o !== null) {
        const sc = scanOutput(o);
        if ('err' in sc) return protocolError(sc.err, usage);
      }
      const d = b['incomplete_details'];
      const reason = isRecord(d) ? d['reason'] : undefined;
      if (reason === 'max_output_tokens') return protocolError('truncated_output', usage);
      if (reason === 'content_filter')
        return { kind: 'policy_refusal', code: 'content_filter', usage };
      return protocolError('unexpected_finish', usage);
    }
    if (status === 'failed') return protocolError('response_failed', usage);
    return protocolError('unexpected_status', usage);
  },
};
