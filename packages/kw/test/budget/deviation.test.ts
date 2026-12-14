import { describe, expect, it } from 'vitest';
import { deviationOf } from '../../src/budget/deviation.js';
import type { LedgerRow } from '../../src/budget/types.js';

/** S2.7:偏差报告的纯计算(由账本行独立重算 actual;分母为 0 不出 NaN)。 */
let seq = 0;
const row = (e: object): LedgerRow => ({ seq: ++seq, prev: 'p', ts: 't', ...e }) as LedgerRow;
const reserve = (call: string, attempt: number, purpose: string, build = 'b1'): LedgerRow =>
  row({
    t: 'reserve',
    build_id: build,
    call_id: call,
    attempt,
    purpose,
    tokens: 9,
    input_upper: 5,
    output_cap: 4,
    day: 'd',
    deadline: 'x',
  });
const settle = (
  call: string,
  attempt: number,
  charged: number,
  reason: string,
  build = 'b1',
): LedgerRow => row({ t: 'settle', build_id: build, call_id: call, attempt, charged, reason });
const est = {
  extract_tokens: 1000,
  verify_tokens: 400,
  curate_tokens: 100,
  total: 1500,
  over: { call: false, build: false, daily: false },
};

describe('deviationOf', () => {
  it('按用途汇总本构建的 charged(重试各自一行);他人构建的行不计;计数 overrun / unknown', () => {
    const rows = [
      reserve('c1', 1, 'extract'),
      settle('c1', 1, 300, 'exact'),
      reserve('c1', 2, 'extract'),
      settle('c1', 2, 200, 'overrun'),
      reserve('c2', 1, 'verify'),
      settle('c2', 1, 90, 'unknown_full'),
      reserve('c3', 1, 'curate'),
      settle('c3', 1, 10, 'exact'),
      reserve('o1', 1, 'extract', 'other'),
      settle('o1', 1, 777, 'exact', 'other'),
    ];
    const r = deviationOf(rows, 'b1', est, 4);
    expect(r).toEqual({
      estimated: { extract: 1000, verify: 400, curate: 100, total: 1500 },
      actual: { extract: 500, verify: 90, curate: 10, total: 600 },
      ratio: 0.4,
      overrun_count: 1,
      unknown_count: 1,
      cache_hits: 4,
    });
  });
  it('M-DEV-ACTUAL:actual 来自账本 charged,不是估算(改账本 -> 报告随之变)', () => {
    const a = deviationOf([reserve('c', 1, 'extract'), settle('c', 1, 5, 'exact')], 'b1', est, 0);
    const b = deviationOf([reserve('c', 1, 'extract'), settle('c', 1, 6, 'exact')], 'b1', est, 0);
    expect(a.actual.total).toBe(5);
    expect(b.actual.total).toBe(6);
  });
  it('分母为 0 / 无账本行:ratio 为 0(有限数),不出 NaN / Infinity', () => {
    const zero = { ...est, extract_tokens: 0, verify_tokens: 0, curate_tokens: 0, total: 0 };
    for (const rows of [[], [reserve('c', 1, 'extract'), settle('c', 1, 5, 'exact')]]) {
      const r = deviationOf(rows, 'b1', zero, 0);
      expect(Number.isFinite(r.ratio)).toBe(true);
      expect(r.ratio).toBe(0);
    }
  });
  it('没有对应 reserve 的 settle:只进 total(不丢额度、不挂到任何用途)', () => {
    const r = deviationOf([settle('x', 1, 50, 'exact')], 'b1', est, 0);
    expect(r.actual).toEqual({ extract: 0, verify: 0, curate: 0, total: 50 });
  });
});
