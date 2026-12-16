import type { CandidateCache } from '../ports/cache.js';
import type { OnExactCandidates } from '../model/extract.js';
import type { Destination } from '../ports/model.js';
import type { Candidate, CandidateSource, Chunk, ExtractResult } from '../ports/types.js';

export type CacheStats = {
  hits: number;
  misses: number;
  /** 条目损坏 / 读回抛错:当未命中(重新调用模型)。 */
  corrupt: number;
  writes: number;
  /** 写入失败(守卫拒绝 / I/O):吞掉并计数,抽取结果不受影响。 */
  write_failed: number;
  /** 目的地不可解析(keyOf 返回 null):不读不写。 */
  bypassed: number;
};

export type CachedExtractorDeps<S extends CandidateSource> = {
  cache: CandidateCache;
  /** 读侧:每块现取(含目的地现取);null = 绕过缓存。 */
  keyOf: (chunk: Chunk) => string | null;
  /**
   * 写侧:键由**实际发送的目的地**(`sentTo`,管线结果带出)派生,不在写时重新现取;`sentTo` 缺失 / 键不可得 -> null = 不写。
   * 缺省 = 读侧的 `keyOf`(只给不关心目的地的单元用例;组合根必须显式给)。
   */
  writeKeyOf?: (chunk: Chunk, sentTo: Destination | undefined) => string | null;
  /** inner 在 ok 且 usage 精确时调 `onExact`;其余结果(拒绝 / 失败 / 未知用量 / 协议错误)不得调用。 */
  makeInner: (onExact: OnExactCandidates) => S;
  /**
   * 真路径才给(§19.16 来源标签):命中的候选是否带有本进程内签发的生成记录。缺证据(旧条目 / 重启后)= 视同未命中、重新抽取,
   * **不降级放行**(缓存键与条目格式不改,不做补签)。缺省 = 既有行为。
   */
  hitHasProvenance?: (chunk: Chunk, candidates: readonly Candidate[]) => boolean;
};

/**
 * 缓存装饰层(CONTRACT §16.5)。命中不经 inner(零 reserve、零账本、零适配器调用);
 * 候选的块 id 已由缓存重盖,证据仍由下游按当前快照重绑。保留 inner 的其余成员(如 `stats`,denials 读它)。
 */
export function createCachedExtractor<S extends CandidateSource>(
  d: CachedExtractorDeps<S>,
): S & { cacheStats: CacheStats } {
  const cacheStats: CacheStats = {
    hits: 0,
    misses: 0,
    corrupt: 0,
    writes: 0,
    write_failed: 0,
    bypassed: 0,
  };
  const keyFor = (chunk: Chunk): string | null => {
    try {
      return d.keyOf(chunk);
    } catch {
      return null;
    }
  };
  const writeKeyFor = (chunk: Chunk, sentTo: Destination | undefined): string | null => {
    try {
      return d.writeKeyOf ? d.writeKeyOf(chunk, sentTo) : d.keyOf(chunk);
    } catch {
      return null;
    }
  };
  const inner = d.makeInner(async (chunk, candidates, sentTo) => {
    const key = writeKeyFor(chunk, sentTo);
    if (key === null) return;
    try {
      // MUTATION-ANCHOR: M-CACHE-ONLY-OK(只有 inner 的 ok + 精确用量才会走到这里)
      await d.cache.put(key, candidates);
      cacheStats.writes++;
    } catch {
      cacheStats.write_failed++;
    }
  });
  const wrapped = {
    ...inner,
    cacheStats,
    async extract(chunk: Chunk): Promise<ExtractResult> {
      const key = keyFor(chunk);
      if (key === null) {
        cacheStats.bypassed++;
        return inner.extract(chunk);
      }
      let r;
      try {
        r = await d.cache.get(key, chunk.chunk_id);
      } catch {
        r = { kind: 'corrupt' as const };
      }
      // MUTATION-ANCHOR: M-CACHE-HIT-NOCALL(命中直接返回,不得再调 inner)
      if (r.kind === 'hit') {
        // MUTATION-ANCHOR: M-S53B-TAG-NO-BACKFILL(缺证据的命中仍放行 -> 旧缓存条目绕过来源校验进入后续发送)
        if (d.hitHasProvenance === undefined || d.hitHasProvenance(chunk, r.candidates)) {
          cacheStats.hits++;
          return { kind: 'ok', candidates: r.candidates };
        }
        cacheStats.misses++;
        return inner.extract(chunk);
      }
      if (r.kind === 'corrupt') cacheStats.corrupt++;
      else cacheStats.misses++;
      return inner.extract(chunk);
    },
  };
  return wrapped as S & { cacheStats: CacheStats };
}
