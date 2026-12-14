import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { TokenBucket } from '../../src/mcp/limits.js';

const bucket = (capacity: number, refillPerSec: number, clock: { t: number }): TokenBucket =>
  new TokenBucket({ capacity, refillPerSec, now: () => clock.t });

describe('KW3 TokenBucket(L2b 速率)', () => {
  it('正:容量内放行;负:耗尽即拒并给出有限的 retry_after_ms;推进时钟后恢复', () => {
    const c = { t: 1000 };
    const b = bucket(3, 1, c);
    expect([b.take().ok, b.take().ok, b.take().ok]).toEqual([true, true, true]);
    const r = b.take();
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(Number.isFinite(r.retryAfterMs)).toBe(true);
      expect(r.retryAfterMs).toBeGreaterThanOrEqual(1);
      expect(r.retryAfterMs).toBeLessThanOrEqual(1000);
    }
    c.t += 1000;
    expect(b.take().ok).toBe(true);
    expect(b.take().ok).toBe(false);
  });

  it('时钟回拨:不产生负经过时间,不多放行,retry_after_ms 仍有限且 >= 1', () => {
    const c = { t: 10_000 };
    const b = bucket(1, 1, c);
    expect(b.take().ok).toBe(true);
    c.t = 0;
    for (let i = 0; i < 5; i++) {
      const r = b.take();
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(Number.isFinite(r.retryAfterMs)).toBe(true);
        expect(r.retryAfterMs).toBeGreaterThanOrEqual(1);
      }
    }
    // 回拨后再前进:按相对「已见最大时间」计,不会因回拨白送令牌
    c.t = 10_500;
    expect(b.take().ok).toBe(false);
    c.t = 11_000;
    expect(b.take().ok).toBe(true);
  });

  it('属性:任意时间推进序列,放行总数 <= 容量 + 总经过时间 x 补充率(含回拨)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 8 }),
        fc.integer({ min: 1, max: 10 }),
        fc.array(fc.integer({ min: -500, max: 3000 }), { minLength: 1, maxLength: 80 }),
        (cap, rate, deltas) => {
          const c = { t: 50_000 };
          const b = bucket(cap, rate, c);
          let accepted = 0;
          let maxSeen = c.t;
          for (const d of deltas) {
            c.t += d;
            maxSeen = Math.max(maxSeen, c.t);
            if (b.take().ok) accepted++;
          }
          return accepted <= cap + ((maxSeen - 50_000) * rate) / 1000 + 1e-9;
        },
      ),
      { numRuns: 300 },
    );
  });
});
