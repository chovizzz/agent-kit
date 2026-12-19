/**
 * 额度归属的 `build_id` 约定(CONTRACT §19.24a,S5.2c-1a):真路径(真语料 / 合成批)的 `build_id = "q" + 额度身份(64 位小写十六进制) + "-" + nonce`。
 * 主账本是单文件,行内 `build_id` 只被校验为非空串;额度归属**只**由本约定的前缀派生,账本行不加字段。
 * `quotaOfBuildId` 是 `realBuildId` 的严格反函数:不以 `q<64hex>-<合法 nonce>` 开头 / 多余字符 / 大写十六进制 -> `null`(不归属任何额度)。
 * 本模块是 `build_id` 构造的唯一落点(依赖闸:`src/` 内别处不拼这个前缀)。
 */
import { KwError } from '../ports/errors.js';

const HEX64 = /^[0-9a-f]{64}$/;
const NONCE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const BUILD_ID = /^q([0-9a-f]{64})-([a-z0-9][a-z0-9-]{0,63})$/;

const bad = (path: string): never => {
  throw new KwError('E_CONFIG', { path, reason: 'bad_value' });
};

export const isQuotaId = (x: unknown): x is string => typeof x === 'string' && HEX64.test(x);

export function realBuildId(quotaId: string, nonce: string): string {
  if (!isQuotaId(quotaId)) return bad('quota_id');
  if (typeof nonce !== 'string' || !NONCE.test(nonce)) return bad('build_nonce');
  return `q${quotaId}-${nonce}`;
}

export function quotaOfBuildId(buildId: string): string | null {
  if (typeof buildId !== 'string') return null;
  // MUTATION-ANCHOR: M-BATCHQUOTA-PREFIX(前缀解析放宽:不核全串 / 取调用方自报 -> 跨额度互计属性红)
  const m = BUILD_ID.exec(buildId);
  return m === null ? null : (m[1] as string);
}
