import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { isNotSent, notSentCharge, settleCalc } from '../../src/budget/accounting.js';
import { replayAnswerText } from '../../src/budget/answer-ledger.js';
import { replayText } from '../../src/budget/ledger-core.js';
import type { SettleOutcome } from '../../src/budget/types.js';
import { KwError } from '../../src/ports/errors.js';
import { A_OPEN, A_RESERVE, QUOTA, outcomeOf } from '../helpers/answer-env.js';
import { RESERVE, SETTLE, chainText } from '../helpers/ledger-chain.js';
import { holds } from '../helpers/prop.js';

/**
 * KW5 网络护栏(CONTRACT §19.26-ng):「可证明未发出」按 0 结算(`not_sent`),其余一律沿用 §7.3(拿不准 = 全额)。
 * 判据唯一(`isNotSent`),结算与熔断共用。全部合成数据。
 */
const o = (x: unknown): SettleOutcome => x as SettleOutcome;
const NS = { kind: 'not_sent' };

describe('isNotSent / settleCalc:未发出只认两种形状(M-NETGUARD-NOTSENT-SHAPE / -USAGE / -SETTLE-ZERO)', () => {
  it.each([
    ['retryable network + not_sent', { kind: 'retryable', cause: 'network', usage: NS }],
    [
      'protocol_error bad_request + not_sent',
      { kind: 'protocol_error', code: 'bad_request', usage: NS },
    ],
    [
      'protocol_error insecure_origin + not_sent',
      { kind: 'protocol_error', code: 'insecure_origin', usage: NS },
    ],
  ])('%s -> charged 0, reason not_sent,无 actual', (_n, x) => {
    expect(isNotSent(o(x))).toBe(true);
    expect(settleCalc(1234, o(x))).toEqual({ charged: 0, reason: 'not_sent' });
  });
  it('notSentCharge 恒为 0', () => {
    expect(notSentCharge()).toBe(0);
  });
  it.each([
    [
      'retryable network + unknown(传输层未声明未发出)',
      { kind: 'retryable', cause: 'network', usage: { kind: 'unknown' } },
    ],
    ['retryable network 缺 usage', { kind: 'retryable', cause: 'network' }],
    ['retryable network usage null', { kind: 'retryable', cause: 'network', usage: null }],
    [
      'retryable rate_limit + not_sent(已收到响应)',
      { kind: 'retryable', cause: 'rate_limit', usage: NS },
    ],
    ['retryable server_error + not_sent', { kind: 'retryable', cause: 'server_error', usage: NS }],
    [
      'protocol_error 其它 code + not_sent',
      { kind: 'protocol_error', code: 'bad_response', usage: NS },
    ],
    [
      'protocol_error body_too_large + not_sent',
      { kind: 'protocol_error', code: 'body_too_large', usage: NS },
    ],
    ['policy_refusal + not_sent', { kind: 'policy_refusal', code: 'p', usage: NS }],
    ['ok + not_sent', { kind: 'ok', text: 't', usage: NS }],
    ['usage 多一个键', { kind: 'retryable', cause: 'network', usage: { kind: 'not_sent', n: 0 } }],
    ['usage kind 大小写不符', { kind: 'retryable', cause: 'network', usage: { kind: 'NOT_SENT' } }],
  ])('%s -> 不是未发出,按预留全额 unknown_full', (_n, x) => {
    expect(isNotSent(o(x))).toBe(false);
    expect(settleCalc(100, o(x))).toEqual({ charged: 100, reason: 'unknown_full' });
  });
  it('超时先判:retryable timeout + not_sent -> timeout_full;aborted -> timeout_full', () => {
    expect(settleCalc(100, o({ kind: 'retryable', cause: 'timeout', usage: NS }))).toEqual({
      charged: 100,
      reason: 'timeout_full',
    });
    expect(settleCalc(100, o({ kind: 'aborted' }))).toEqual({
      charged: 100,
      reason: 'timeout_full',
    });
    expect(isNotSent(o({ kind: 'aborted' }))).toBe(false);
  });
  it('usage_unknown -> unknown_full(不受 not_sent 影响)', () => {
    expect(isNotSent(o({ kind: 'usage_unknown', cause: 'x' }))).toBe(false);
  });
  it('读 usage 抛错的对象(异常代理)-> 不是未发出,不外抛', () => {
    const evil = {
      kind: 'retryable',
      cause: 'network',
      get usage(): never {
        throw new Error('boom');
      },
    };
    expect(isNotSent(o(evil))).toBe(false);
  });

  it('属性:任意结果形状下,charged = 0 当且仅当 isNotSent 或 exact 0 用量;not_sent 只配 0 且不带 actual', async () => {
    const usage = fc.oneof(
      fc.constant<unknown>(NS),
      fc.constant<unknown>({ kind: 'unknown' }),
      fc.constant<unknown>(undefined),
      fc.record({
        kind: fc.constant('exact'),
        input_tokens: fc.nat(50),
        output_tokens: fc.nat(50),
      }),
    );
    const outcome = fc.oneof(
      fc.record({
        kind: fc.constant('retryable'),
        cause: fc.constantFrom('timeout', 'rate_limit', 'server_error', 'network'),
        usage,
      }),
      fc.record({
        kind: fc.constant('protocol_error'),
        code: fc.constantFrom('bad_request', 'insecure_origin', 'body_too_large', 'bad_response'),
        usage,
      }),
      fc.record({ kind: fc.constant('ok'), text: fc.constant('t'), usage }),
      fc.record({ kind: fc.constant('policy_refusal'), code: fc.constant('p'), usage }),
      fc.constant({ kind: 'aborted' }),
    );
    await holds(
      fc.property(outcome, fc.integer({ min: 1, max: 10_000 }), (x, reserved) => {
        const c = settleCalc(reserved, o(x));
        if (c.reason === 'not_sent') {
          expect(isNotSent(o(x))).toBe(true);
          expect(c).toEqual({ charged: 0, reason: 'not_sent' });
        } else {
          expect(isNotSent(o(x))).toBe(false);
        }
        if (isNotSent(o(x))) expect(c.reason).toBe('not_sent');
        // 未声明 not_sent 的结果永远不会因本规则少记
        if ((x as { usage?: { kind?: string } }).usage?.kind !== 'not_sent')
          expect(c.reason).not.toBe('not_sent');
      }),
    );
  });
});

const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof KwError
      ? `${e.code}:${String((e.detail as { reason?: string }).reason)}`
      : 'other';
  }
  return undefined;
};
const NS_SETTLE = {
  t: 'settle',
  build_id: 'b-1',
  call_id: 'c1',
  attempt: 1,
  charged: 0,
  reason: 'not_sent',
};

describe('主账本行:not_sent 必须 charged = 0 且无 actual(M-NETGUARD-ROW-ZERO)', () => {
  it('合法的 not_sent 行可重放,计额为 0', () => {
    const r = replayText(chainText([RESERVE, NS_SETTLE]));
    expect(r.state.rows).toHaveLength(2);
  });
  it.each([
    ['charged 非 0', { charged: 5 }],
    ['charged = 预留全额', { charged: 100 }],
  ])('not_sent %s -> CORRUPT row_settle_charged', (_n, patch) => {
    expect(code(() => replayText(chainText([RESERVE, { ...NS_SETTLE, ...patch }])))).toBe(
      'E_LEDGER_CORRUPT:row_settle_charged',
    );
  });
  it('not_sent 带 actual -> CORRUPT row_settle_actual', () => {
    expect(
      code(() => replayText(chainText([RESERVE, { ...NS_SETTLE, actual: { in: 0, out: 0 } }]))),
    ).toBe('E_LEDGER_CORRUPT:row_settle_actual');
  });
  it('旧枚举不受影响:exact 行照常', () => {
    expect(replayText(chainText([RESERVE, SETTLE])).state.rows).toHaveLength(2);
  });
});

describe('答题账本行同规则(M-NETGUARD-AROW-ZERO)', () => {
  const reasonOf = (text: string): unknown => {
    const r = outcomeOf(() => replayAnswerText(text, QUOTA));
    return r.ok ? 'OK' : `${r.code}:${String((r.detail as { reason?: string }).reason)}`;
  };
  const A_NS = {
    t: 'a_settle',
    run_id: 'run-1',
    call_id: 'c1',
    attempt: 1,
    charged: 0,
    reason: 'not_sent',
  };
  it('合法的 not_sent 行可重放', () => {
    expect(reasonOf(chainText([A_OPEN, A_RESERVE, A_NS]))).toBe('OK');
  });
  it('not_sent charged 非 0 -> CORRUPT row_a_settle_charged', () => {
    expect(reasonOf(chainText([A_OPEN, A_RESERVE, { ...A_NS, charged: 3 }]))).toBe(
      'E_LEDGER_CORRUPT:row_a_settle_charged',
    );
  });
});
