import { describe, expect, it } from 'vitest';
import {
  attemptKey,
  buildCharged,
  dailyCharged,
  dayOf,
  exceedsReservation,
  settleCalc,
  timeoutCharge,
  unknownCharge,
  unsettledCharge,
} from '../../src/budget/accounting.js';
import { emptyState } from '../../src/budget/ledger-core.js';
import type { LedgerRow, LedgerState } from '../../src/budget/types.js';

/** 每个 §13.2 记账锚点的函数级见证:直接调用被变异函数的单测(§13.0)。 */
function stateWith(
  ...reserves: Array<{ build: string; day: string; tokens: number; settled?: number }>
): LedgerState {
  const st = emptyState();
  reserves.forEach((r, i) => {
    const reserve = {
      t: 'reserve',
      seq: i + 1,
      prev: '',
      ts: '2026-06-01T08:00:00.000Z',
      build_id: r.build,
      call_id: `c${i}`,
      attempt: 1,
      purpose: 'extract',
      tokens: r.tokens,
      input_upper: r.tokens - 1,
      output_cap: 1,
      day: r.day,
      deadline: '2026-06-01T08:02:00.000Z',
    } as LedgerRow & { t: 'reserve' };
    const rec: { reserve: typeof reserve; settle?: LedgerRow & { t: 'settle' } } = { reserve };
    if (r.settled !== undefined)
      rec.settle = {
        t: 'settle',
        seq: 100 + i,
        prev: '',
        ts: reserve.ts,
        build_id: r.build,
        call_id: `c${i}`,
        attempt: 1,
        charged: r.settled,
        reason: 'exact',
      };
    st.res.set(attemptKey(r.build, `c${i}`, 1), rec);
  });
  return st;
}

describe('记账纯函数(锚点见证)', () => {
  it('M-BUDGET-RETRY attemptKey:不同 attempt = 不同键(重试是新预留)', () => {
    expect(attemptKey('b', 'c', 1)).not.toBe(attemptKey('b', 'c', 2));
    expect(attemptKey('b', 'c', 1)).toBe(attemptKey('b', 'c', 1));
    expect(attemptKey('b', 'c', 1)).not.toBe(attemptKey('b', 'd', 1));
    expect(attemptKey('b', 'c', 1)).not.toBe(attemptKey('x', 'c', 1));
  });

  it('M-BUDGET-DAY dayOf:max(本地日, 账本末次日),时钟回拨不倒退', () => {
    const t = new Date('2026-06-01T23:59:00Z');
    expect(dayOf(t, 'UTC', null)).toBe('2026-06-01');
    expect(dayOf(new Date('2026-06-02T00:01:00Z'), 'UTC', '2026-06-01')).toBe('2026-06-02');
    // 回拨:账本已到 06-02,本地日是 06-01 -> 仍是 06-02
    expect(dayOf(t, 'UTC', '2026-06-02')).toBe('2026-06-02');
    // 时区:UTC 23:59 在东八区已是次日
    expect(dayOf(t, 'Asia/Shanghai', null)).toBe('2026-06-02');
  });

  it('M-BUDGET-CRASH unsettledCharge:未结算预留按全额计,不是 0', () => {
    expect(unsettledCharge(800)).toBe(800);
  });

  it('M-BUDGET-RESERVE buildCharged:含未结算预留全额 + 已结算额,只计本构建', () => {
    const st = stateWith(
      { build: 'b1', day: 'd', tokens: 800 },
      { build: 'b1', day: 'd', tokens: 500, settled: 120 },
      { build: 'b2', day: 'd', tokens: 999 },
    );
    expect(buildCharged(st, 'b1')).toBe(920);
    expect(buildCharged(st, 'b2')).toBe(999);
    expect(buildCharged(st, 'none')).toBe(0);
  });

  it('dailyCharged:按预留所属日汇总所有构建', () => {
    const st = stateWith(
      { build: 'b1', day: 'd1', tokens: 800 },
      { build: 'b2', day: 'd1', tokens: 100, settled: 40 },
      { build: 'b2', day: 'd2', tokens: 300 },
    );
    expect(dailyCharged(st, 'd1')).toBe(840);
    expect(dailyCharged(st, 'd2')).toBe(300);
  });

  it('M-BUDGET-TIMEOUT / M-BUDGET-UNKNOWN / M-BUDGET-OVERRUN 的函数', () => {
    expect(timeoutCharge(700)).toBe(700);
    expect(unknownCharge(700)).toBe(700);
    expect(exceedsReservation(701, 700)).toBe(true);
    expect(exceedsReservation(700, 700)).toBe(false);
  });

  it('settleCalc:各结果种类的结算额与 reason(§7.3)', () => {
    expect(settleCalc(1000, { kind: 'aborted' })).toEqual({
      charged: 1000,
      reason: 'timeout_full',
    });
    expect(settleCalc(1000, { kind: 'usage_unknown', cause: 'x' })).toEqual({
      charged: 1000,
      reason: 'unknown_full',
    });
    expect(
      settleCalc(1000, {
        kind: 'ok',
        text: '',
        usage: { kind: 'exact', input_tokens: 300, output_tokens: 100 },
      }),
    ).toEqual({ charged: 400, reason: 'exact', actual: { in: 300, out: 100 } });
    expect(
      settleCalc(1000, {
        kind: 'ok',
        text: '',
        usage: { kind: 'exact', input_tokens: 900, output_tokens: 200 },
      }),
    ).toEqual({ charged: 1100, reason: 'overrun', actual: { in: 900, out: 200 } });
    expect(
      settleCalc(1000, { kind: 'retryable', cause: 'timeout', usage: { kind: 'unknown' } }).reason,
    ).toBe('timeout_full');
    expect(
      settleCalc(1000, { kind: 'retryable', cause: 'rate_limit', usage: { kind: 'unknown' } })
        .reason,
    ).toBe('unknown_full');
    expect(
      settleCalc(1000, { kind: 'protocol_error', code: 'x', usage: { kind: 'unknown' } }),
    ).toEqual({
      charged: 1000,
      reason: 'unknown_full',
    });
    // 策略拒绝 / 协议错误带精确用量:按实际用量(同样适用超额规则)
    expect(
      settleCalc(1000, {
        kind: 'policy_refusal',
        code: 'p',
        usage: { kind: 'exact', input_tokens: 10, output_tokens: 0 },
      }),
    ).toEqual({ charged: 10, reason: 'exact', actual: { in: 10, out: 0 } });
  });
});
