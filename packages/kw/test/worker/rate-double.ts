/**
 * 平台限速绑定的离线替身(CONTRACT §20.24 第 1 条)。遵守与平台绑定同一个端口(`RateLimit`):`limit({key})` 交回
 * `{success}`。每个 key 一个令牌桶:容量 = limit,每秒回填 limit / period,注入时钟。比平台更严(精确、不越过上限),
 * 在端口契约之内(平台只承诺近似)。只在测试里用,不进打包产物;生产 Worker 里没有实例内计数。
 * `keys` 按调用次序记下每次的 key,用例据此断言 key 的取值与「鉴权失败不调用」。
 */
import { TokenBucket } from '../../src/mcp/limits.js';
import { WORKER_RATE_LIMIT } from '../../src/util/worker-bindings.js';
import type { RateLimit } from '../../worker/index.js';

export type RateDouble = RateLimit & { readonly keys: string[] };

export function rateDouble(
  now: () => number,
  o: { limit?: number; period?: number } = {},
): RateDouble {
  const limit = o.limit ?? WORKER_RATE_LIMIT.limit;
  const period = o.period ?? WORKER_RATE_LIMIT.period;
  const buckets = new Map<string, TokenBucket>();
  const keys: string[] = [];
  return {
    keys,
    async limit({ key }) {
      keys.push(key);
      let b = buckets.get(key);
      if (b === undefined) {
        b = new TokenBucket({ capacity: limit, refillPerSec: limit / period, now });
        buckets.set(key, b);
      }
      return { success: b.take().ok };
    },
  };
}
