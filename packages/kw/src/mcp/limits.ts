/** KW3 查询入口的限额常量(CONTRACT §17.5)。常量单一来源;服务可注入更小的值(测试),不可更大。 */
export const DEFAULT_LIMIT = 10;
export const MAX_LIMIT = 20;
/** 整行响应(含 jsonrpc / id 外壳)的 UTF-8 字节上限;超限报错,不静默截断。 */
export const MAX_RESPONSE_BYTES = 1_048_576;
/** 单条入站消息(一行)的字节上限。 */
export const MAX_LINE_BYTES = 1_048_576;
export const MAX_QUERY_CHARS = 256;
export const MAX_QUERY_TERMS = 8;
/** kw_fact 里单个引文 / 单个值的字符上限;超出截断并带标记。 */
export const MAX_QUOTE_CHARS = 4000;
/** kw_search 摘录字符上限。 */
export const EXCERPT_CHARS = 200;
export const MAX_ID_STRING_CHARS = 256;
export const RATE_CAPACITY = 30;
export const RATE_REFILL_PER_SEC = 10;

export type Limits = {
  maxResponseBytes: number;
  rateCapacity: number;
  rateRefillPerSec: number;
};

export const DEFAULT_LIMITS: Limits = {
  maxResponseBytes: MAX_RESPONSE_BYTES,
  rateCapacity: RATE_CAPACITY,
  rateRefillPerSec: RATE_REFILL_PER_SEC,
};

export type TakeResult = { ok: true } | { ok: false; retryAfterMs: number };

/**
 * 令牌桶(注入时钟,毫秒)。时钟回拨按 0 经过时间处理;`retryAfterMs` 恒为有限的 >= 1 的整数。
 */
export class TokenBucket {
  private tokens: number;
  private last: number;
  constructor(private readonly o: { capacity: number; refillPerSec: number; now: () => number }) {
    this.tokens = o.capacity;
    this.last = o.now();
  }
  take(): TakeResult {
    const now = this.o.now();
    // MUTATION-ANCHOR: M-MCP-RATE-CLOCK-BACK(回拨不得产生负经过时间)
    const elapsed = Math.max(0, now - this.last);
    this.last = Math.max(this.last, now);
    this.tokens = Math.min(this.o.capacity, this.tokens + (elapsed * this.o.refillPerSec) / 1000);
    // MUTATION-ANCHOR: M-MCP-RATE-LIMIT(令牌不足必须拒绝)
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return { ok: true };
    }
    const need = ((1 - this.tokens) * 1000) / this.o.refillPerSec;
    return { ok: false, retryAfterMs: Math.max(1, Math.ceil(need)) };
  }
}
