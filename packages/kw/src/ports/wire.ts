/**
 * 供应商编解码端口(CONTRACT §16.3):纯函数,零 IO,不含传输(接口隔离)。
 * 凭据只经 `authHeader` 在发送瞬间产出,不进 `WireRequest`。
 */
import type { ModelRequest, ModelResult } from './model.js';
import type { WireCredential, WireRequest, WireResponse } from './http.js';

export type WireEncodeCtx = { model: string; temperature: number };

export interface WireCodec {
  /** 记录编解码所依据的供应商文档版本(实现按官方文档核对)。 */
  readonly wire_version: string;
  encode(
    req: Pick<ModelRequest, 'system' | 'user' | 'max_output_tokens'>,
    ctx: WireEncodeCtx,
  ): WireRequest;
  /** 鉴权头由供应商编解码决定(Bearer / x-api-key);纯函数。 */
  authHeader(key: string): WireCredential;
  /** 任何输入都只返回结果联合,不抛;usage 经严格校验。 */
  decode(res: WireResponse): ModelResult;
}

/** 凭据:组合根取值后以函数注入,类型上只能「取」不能「列」;每次发送现取,不缓存。 */
export type SecretSource = () => string;
