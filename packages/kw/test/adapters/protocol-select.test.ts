import { describe, expect, it } from 'vitest';
import { httpCodec, httpWireVersion, httpWireVersions } from '../../src/adapters/registry.js';
import { claudeApiCodec } from '../../src/adapters/wire-claude-api.js';
import { gatewayCodec } from '../../src/adapters/wire-gateway.js';
import { gatewayResponsesCodec } from '../../src/adapters/wire-gateway-responses.js';

const REQ = { system: 'S', user: 'U', max_output_tokens: 9, call_id: 'c' };
const CTX = { model: 'm', temperature: 0.1 };

describe('S5.0 编解码选择器(M-RESP-DEFAULT-PROTOCOL)', () => {
  it('缺省与显式 chat_completions = 旧聊天补全编解码:同一对象,请求逐字节相同', () => {
    expect(httpCodec('gateway')).toBe(gatewayCodec);
    expect(httpCodec('gateway', 'chat_completions')).toBe(gatewayCodec);
    expect(httpCodec('gateway').encode(REQ, CTX)).toEqual(gatewayCodec.encode(REQ, CTX));
    expect(httpCodec('gateway').encode(REQ, CTX).path).toBe('/chat/completions');
  });
  it('responses 才切到新编解码与新路径', () => {
    expect(httpCodec('gateway', 'responses')).toBe(gatewayResponsesCodec);
    expect(httpCodec('gateway', 'responses').encode(REQ, CTX).path).toBe('/responses');
  });
  it('claude-api 恒为 Messages;对它选 responses -> 抛(fail-closed,配置层本就拒)', () => {
    expect(httpCodec('claude-api')).toBe(claudeApiCodec);
    expect(() => httpCodec('claude-api', 'responses')).toThrow();
  });
  it('wire_version 与工厂用的编解码同源:httpWireVersion 取自选择器;httpWireVersions 保持缺省值', () => {
    expect(httpWireVersion('gateway')).toBe(gatewayCodec.wire_version);
    expect(httpWireVersion('gateway', 'responses')).toBe(gatewayResponsesCodec.wire_version);
    expect(httpWireVersion('claude-api')).toBe(claudeApiCodec.wire_version);
    expect(httpWireVersions.gateway).toBe(gatewayCodec.wire_version);
    expect(httpWireVersions['claude-api']).toBe(claudeApiCodec.wire_version);
  });
});
