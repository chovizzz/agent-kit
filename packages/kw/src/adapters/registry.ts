/**
 * 真适配器注册表(HTTP 一族):`gateway` / `claude-api`。旧 `AdapterFactory`(fake 专属入参)不动;
 * 入参只含窄端口(拿不到 authorize / check、拿不到 env)。claude-cli 走并列的 CliAdapterFactory(S2.6)。
 */
import type { HttpTransport } from '../ports/http.js';
import type { AuthVerifier, ModelAdapter, ModelPurpose, VoucherClaimer } from '../ports/model.js';
import type { SecretSource as SecFn } from '../ports/wire.js';
import type { BypassReport } from './dispatch.js';
import { httpCodec, httpWireVersion } from './codecs.js';
import type { GatewayProtocol, HttpAdapterId } from './codecs.js';
import { createHttpModelAdapter } from './http-adapter.js';

// 编解码选择器自 S5.3b-1 起在 `codecs.ts`(估算入口取 wire_version 不引传输 / 适配器);此处转口,既有调用方不变
export { httpCodec, httpWireVersion };
export type { GatewayProtocol, HttpAdapterId };

export type HttpAdapterDeps = {
  protocol?: GatewayProtocol;
  models: Readonly<Record<ModelPurpose, string>>;
  /** 给了才支持 `answer` 用途(CONTRACT §19.26-c6);build / 合成批的装配不给。 */
  answerModel?: string;
  temperature: number;
  verifier: AuthVerifier;
  vouchers: VoucherClaimer;
  onBypass?: BypassReport;
  transport: HttpTransport;
  secret: SecFn;
};
export type HttpAdapterFactory = (d: HttpAdapterDeps) => ModelAdapter;

/** 各适配器的线上协议版本(质量报告的 `wire_version` 取这里,不在别处手写)。 */
export const httpWireVersions: Readonly<Record<HttpAdapterId, string>> = {
  gateway: httpCodec('gateway').wire_version,
  'claude-api': httpCodec('claude-api').wire_version,
};

export const httpAdapterFactories: Readonly<Record<HttpAdapterId, HttpAdapterFactory>> = {
  gateway: ({ protocol, ...d }) =>
    createHttpModelAdapter({ ...d, id: 'gateway', codec: httpCodec('gateway', protocol) }),
  'claude-api': ({ protocol, ...d }) =>
    createHttpModelAdapter({ ...d, id: 'claude-api', codec: httpCodec('claude-api', protocol) }),
};
