import type { Estimate, LedgerRow } from './types.js';

/**
 * 估算偏差报告(CONTRACT §16.7)。纯函数:`actual` 只取账本里本构建 settle 行的 `charged`(按对应 reserve 行的用途归类),
 * 与估算无关(M-DEV-ACTUAL)。只报告,无硬门槛。没有对应 reserve 的 settle 只进 total。
 */
export type Deviation = {
  estimated: { extract: number; verify: number; curate: number; total: number };
  actual: { extract: number; verify: number; curate: number; total: number };
  /** actual.total / estimated.total;估算为 0 时记 0(有限数,不出 NaN)。 */
  ratio: number;
  overrun_count: number;
  unknown_count: number;
  cache_hits: number;
};

export function deviationOf(
  rows: readonly LedgerRow[],
  buildId: string,
  est: Pick<Estimate, 'extract_tokens' | 'verify_tokens' | 'curate_tokens' | 'total'>,
  cacheHits: number,
): Deviation {
  const purposeOf = new Map<string, 'extract' | 'verify' | 'curate'>();
  for (const r of rows)
    if (r.t === 'reserve' && r.build_id === buildId)
      purposeOf.set(`${r.call_id}#${r.attempt}`, r.purpose);
  const actual = { extract: 0, verify: 0, curate: 0, total: 0 };
  let overrun = 0;
  let unknown = 0;
  for (const r of rows) {
    if (r.t !== 'settle' || r.build_id !== buildId) continue;
    // MUTATION-ANCHOR: M-DEV-ACTUAL(actual 必须取账本 charged,不是估算值)
    actual.total += r.charged;
    const p = purposeOf.get(`${r.call_id}#${r.attempt}`);
    if (p !== undefined) actual[p] += r.charged;
    if (r.reason === 'overrun') overrun++;
    if (r.reason === 'unknown_full') unknown++;
  }
  const estimated = {
    extract: est.extract_tokens,
    verify: est.verify_tokens,
    curate: est.curate_tokens,
    total: est.total,
  };
  return {
    estimated,
    actual,
    ratio: estimated.total > 0 ? actual.total / estimated.total : 0,
    overrun_count: overrun,
    unknown_count: unknown,
    cache_hits: cacheHits,
  };
}
