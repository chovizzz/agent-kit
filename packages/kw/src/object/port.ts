/**
 * KW6 §20.6 对象存储原语端口。写端口只有 `createIfAbsent`(P1)与 `replaceIfMatch`(P2),**没有**无条件写与删除;
 * 读者只拿 `ObjectReader`(接口隔离)。错误可区分(P5):前置条件失败是结果值,不确定是结果值,鉴权 / 限流 / 超时是
 * `E_BACKEND_IO{reason}`(且只在「确定未生效」时抛)。
 */

export type ObjectValue = { readonly bytes: Uint8Array; readonly etag: string };

/**
 * 条件写结果:`applied` 已生效;`precondition_failed` 确定未生效(键已存在 / 标签不符);
 * `unknown` 请求可能生效也可能没有(超时、断连、5xx)。
 */
export type ObjectWrite = { readonly fact: 'applied' | 'precondition_failed' | 'unknown' };

export interface ObjectReader {
  /** 不存在 -> null。传输失败 -> `E_BACKEND_IO{reason}`。 */
  get(key: string): Promise<ObjectValue | null>;
  /** 前缀下全部键(P3:写成功后立即可见)。 */
  list(prefix: string): Promise<readonly string[]>;
}

export interface ObjectStore extends ObjectReader {
  createIfAbsent(key: string, bytes: Uint8Array): Promise<ObjectWrite>;
  replaceIfMatch(key: string, etag: string, bytes: Uint8Array): Promise<ObjectWrite>;
}

/** 版本桶内的键(§20.6)。授权桶属 Worker / setup,不在这里。 */
export const KEYS = Object.freeze({
  current: 'current',
  initialized: 'initialized',
  alloc: 'alloc',
  owner: 'owner',
  ready: 'ready',
  claimsPrefix: 'claims/',
  releasesPrefix: 'releases/',
  probePrefix: 'probe/',
});
export const claimKey = (releaseId: string): string => `${KEYS.claimsPrefix}${releaseId}`;
export const releasePrefix = (releaseId: string): string => `${KEYS.releasesPrefix}${releaseId}/`;
export const versionKey = (releaseId: string, path: string): string =>
  `${releasePrefix(releaseId)}${path}`;
