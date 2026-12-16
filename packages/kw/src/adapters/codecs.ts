/**
 * 编解码的唯一选择器(CONTRACT §19.11;S5.3b-1 自 `registry.ts` 拆出):只依赖三个纯编解码,**不引传输 / 适配器工厂**,
 * 所以 `kw build --estimate`(real)入口可以取 `wire_version` 而不把 `http-adapter` 拖进依赖闭包。
 * `registry.ts` 转口同名导出,既有调用方不变;工厂与质量报告的 wire_version 仍都从这里取,不维护两张表。
 */
import type { WireCodec } from '../ports/wire.js';
import { claudeApiCodec } from './wire-claude-api.js';
import { gatewayCodec } from './wire-gateway.js';
import { gatewayResponsesCodec } from './wire-gateway-responses.js';

/** `model.protocol`(CONTRACT §19.11):只对 gateway 有意义;缺省 = 聊天补全。 */
export type GatewayProtocol = 'chat_completions' | 'responses';
export type HttpAdapterId = 'gateway' | 'claude-api';

/**
 * 缺省 / chat_completions = 旧聊天补全编解码(同一对象);claude-api 不接受 responses(配置层本就拒,这里再拒一次)。
 */
export function httpCodec(adapter: HttpAdapterId, protocol?: GatewayProtocol): WireCodec {
  if (adapter === 'claude-api') {
    if (protocol !== undefined) throw new Error('protocol is not for claude-api');
    return claudeApiCodec;
  }
  // MUTATION-ANCHOR: M-RESP-DEFAULT-PROTOCOL
  return protocol === 'responses' ? gatewayResponsesCodec : gatewayCodec;
}
export function httpWireVersion(adapter: HttpAdapterId, protocol?: GatewayProtocol): string {
  return httpCodec(adapter, protocol).wire_version;
}
