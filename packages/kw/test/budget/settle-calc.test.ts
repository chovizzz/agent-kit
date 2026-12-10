import { describe, expect, it } from 'vitest';
import { settleCalc } from '../../src/budget/accounting.js';
import type { SettleOutcome } from '../../src/budget/types.js';

const okWith = (usage: unknown): SettleOutcome =>
  ({ kind: 'ok', text: 't', usage }) as unknown as SettleOutcome;

describe('KW1h #3 settleCalc 净化(M-SETTLE-USAGE-VALID):任何适配器都碰不到负 / 非整数 / 溢出的 charged', () => {
  it.each([
    ['负 input', { kind: 'exact', input_tokens: -5, output_tokens: 3 }],
    ['负 output', { kind: 'exact', input_tokens: 5, output_tokens: -3 }],
    ['小数', { kind: 'exact', input_tokens: 1.5, output_tokens: 3 }],
    ['NaN', { kind: 'exact', input_tokens: Number.NaN, output_tokens: 3 }],
    ['Infinity', { kind: 'exact', input_tokens: Number.POSITIVE_INFINITY, output_tokens: 3 }],
    ['字符串', { kind: 'exact', input_tokens: '5', output_tokens: 3 }],
    ['缺 output', { kind: 'exact', input_tokens: 5 }],
    ['和溢出安全整数', { kind: 'exact', input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 5 }],
    ['未知 kind', { kind: 'weird' }],
    ['未知 kind 但带合法 token 字段', { kind: 'weird', input_tokens: 1, output_tokens: 1 }],
    ['缺失 usage', undefined],
    ['null usage', null],
  ])('exact usage 非法(%s)-> 按预留全额 unknown_full', (_n, usage) => {
    expect(settleCalc(100, okWith(usage))).toEqual({ charged: 100, reason: 'unknown_full' });
  });
  it('合法 exact 不变:未超额 exact,超额 overrun(正数超额脚本保留,§6.5)', () => {
    expect(settleCalc(100, okWith({ kind: 'exact', input_tokens: 30, output_tokens: 20 }))).toEqual(
      { charged: 50, reason: 'exact', actual: { in: 30, out: 20 } },
    );
    expect(settleCalc(100, okWith({ kind: 'exact', input_tokens: 90, output_tokens: 20 }))).toEqual(
      { charged: 110, reason: 'overrun', actual: { in: 90, out: 20 } },
    );
  });
  it('retryable 带非法 exact usage 同样净化', () => {
    const o = {
      kind: 'retryable',
      cause: 'rate_limit',
      usage: { kind: 'exact', input_tokens: -1, output_tokens: 0 },
    } as unknown as SettleOutcome;
    expect(settleCalc(100, o)).toEqual({ charged: 100, reason: 'unknown_full' });
  });
});
