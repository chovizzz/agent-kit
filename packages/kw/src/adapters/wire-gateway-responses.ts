/**
 * 网关编解码 = OpenAI Responses(纯函数)。S5.0 红阶段骨架:类型正确,行为待实现。
 */
import type { WireCodec } from '../ports/wire.js';
import { protocolError } from './wire-common.js';

export const gatewayResponsesCodec: WireCodec = {
  wire_version: 'openai-responses@2026-12',
  encode() {
    return { path: '', headers: {}, body: '{}' };
  },
  authHeader: (key) => ({ name: 'authorization', value: `Bearer ${key}` }),
  decode() {
    return protocolError('bad_response');
  },
};
