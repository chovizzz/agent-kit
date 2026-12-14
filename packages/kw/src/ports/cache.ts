/**
 * 抽取缓存端口(CONTRACT §16.5)。只含类型。
 * `get` 永不抛:读回是文件输入,任何不符都以 `corrupt` 返回(调用方当未命中并计数)。
 */
import type { Candidate } from './types.js';

export type CacheLookup =
  { kind: 'hit'; candidates: Candidate[] } | { kind: 'miss' } | { kind: 'corrupt' };

export interface CandidateCache {
  /** 命中时候选的 `chunk_id` 已重盖为 `chunkId`(缓存里不存块 id)。 */
  get(key: string, chunkId: string): Promise<CacheLookup>;
  /** 非法 key / 路径守卫拒绝 / I/O 失败抛错(调用方按「写失败」计数,不影响抽取结果)。 */
  put(key: string, candidates: readonly Candidate[]): Promise<void>;
}
