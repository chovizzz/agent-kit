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
  gateway: gatewayCodec.wire_version,
  'claude-api': claudeApiCodec.wire_version,
};

/** S5.0 红阶段骨架:选择器尚未实现。 */
export function httpCodec(adapter: HttpAdapterId, _protocol?: GatewayProtocol): WireCodec {
  return adapter === 'gateway' ? gatewayCodec : claudeApiCodec;
}
export function httpWireVersion(adapter: HttpAdapterId, protocol?: GatewayProtocol): string {
  return httpCodec(adapter, protocol).wire_version;
}

export const httpAdapterFactories: Readonly<Record<HttpAdapterId, HttpAdapterFactory>> = {
  gateway: (d) => createHttpModelAdapter({ ...d, id: 'gateway', codec: gatewayCodec }),
  'claude-api': (d) => createHttpModelAdapter({ ...d, id: 'claude-api', codec: claudeApiCodec }),
};
