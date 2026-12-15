/**
 * 真适配器注册表(HTTP 一族):`gateway` / `claude-api`。旧 `AdapterFactory`(fake 专属入参)不动;
 * 入参只含窄端口(拿不到 authorize / check、拿不到 env)。claude-cli 走并列的 CliAdapterFactory(S2.6)。
 */
import type { HttpTransport } from '../ports/http.js';
import type { AuthVerifier, ModelAdapter, ModelPurpose, VoucherClaimer } from '../ports/model.js';
import type { SecretSource as SecFn, WireCodec } from '../ports/wire.js';
import type { BypassReport } from './dispatch.js';
import { createHttpModelAdapter } from './http-adapter.js';
import { claudeApiCodec } from './wire-claude-api.js';
import { gatewayCodec } from './wire-gateway.js';
import { gatewayResponsesCodec } from './wire-gateway-responses.js';

/** `model.protocol`(CONTRACT §19.11):只对 gateway 有意义;缺省 = 聊天补全。 */
export type GatewayProtocol = 'chat_completions' | 'responses';

export type HttpAdapterDeps = {
  protocol?: GatewayProtocol;
  models: Readonly<Record<ModelPurpose, string>>;
  temperature: number;
  verifier: AuthVerifier;
  vouchers: VoucherClaimer;
  onBypass?: BypassReport;
  transport: HttpTransport;
  secret: SecFn;
};
export type HttpAdapterFactory = (d: HttpAdapterDeps) => ModelAdapter;
export type HttpAdapterId = 'gateway' | 'claude-api';

/** 各适配器的线上协议版本(质量报告的 `wire_version` 取这里,不在别处手写)。 */
export const httpWireVersions: Readonly<Record<HttpAdapterId, string>> = {
  gateway: httpCodec('gateway').wire_version,
  'claude-api': httpCodec('claude-api').wire_version,
};

/**
 * 编解码的唯一选择器(CONTRACT §19.11):工厂与质量报告的 wire_version 都从这里取,不维护两张表。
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

export const httpAdapterFactories: Readonly<Record<HttpAdapterId, HttpAdapterFactory>> = {
  gateway: ({ protocol, ...d }) =>
    createHttpModelAdapter({ ...d, id: 'gateway', codec: httpCodec('gateway', protocol) }),
  'claude-api': ({ protocol, ...d }) =>
    createHttpModelAdapter({ ...d, id: 'claude-api', codec: httpCodec('claude-api', protocol) }),
};
