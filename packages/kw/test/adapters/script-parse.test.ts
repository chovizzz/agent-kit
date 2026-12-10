import { describe, expect, it } from 'vitest';
import { FakeModelAdapter, parseFakeScript } from '../../src/adapters/fake.js';
import type { FakeScript } from '../../src/adapters/fake.js';
import { KwError } from '../../src/ports/errors.js';
import type { AuthVerifier, VoucherClaimer } from '../../src/ports/model.js';

const one = (step: unknown): unknown => ({ responses: [{ match: {}, steps: [step] }] });
const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    if (e instanceof KwError)
      return `${e.code}:${String((e.detail as { reason?: string })?.reason)}`;
    return 'other';
  }
  return 'none';
};

describe('KW1h #3 parseFakeScript 逐步深验(M-FAKE-SCRIPT-DEEP):脚本是信任边界', () => {
  it.each([
    [
      'ok.usage 负 input',
      { ok: { text: 'x', usage: { kind: 'exact', input_tokens: -5, output_tokens: 1 } } },
    ],
    [
      'ok.usage 小数',
      { ok: { text: 'x', usage: { kind: 'exact', input_tokens: 1.5, output_tokens: 1 } } },
    ],
    ['ok.usage 缺 output', { ok: { text: 'x', usage: { kind: 'exact', input_tokens: 1 } } }],
    ['ok.usage 未知 kind', { ok: { text: 'x', usage: { kind: 'big' } } }],
    [
      'ok.usage 未知 kind 但带合法 token 字段',
      { ok: { text: 'x', usage: { kind: 'big', input_tokens: 1, output_tokens: 1 } } },
    ],
    ['ok.text 非串', { ok: { text: 5 } }],
    ['ok 非对象', { ok: 'x' }],
    ['ok 未知键', { ok: { text: 'x', extra: 1 } }],
    ['两个 result 键', { ok: { text: 'x' }, hang: true }],
    ['policy_refusal.code 非串', { policy_refusal: { code: 1 } }],
    ['retryable.cause 非枚举', { retryable: { cause: 'meteor' } }],
    [
      'retryable.usage 负',
      {
        retryable: {
          cause: 'timeout',
          usage: { kind: 'exact', input_tokens: 0, output_tokens: -1 },
        },
      },
    ],
    ['retryable.retry_after_ms 负', { retryable: { cause: 'timeout', retry_after_ms: -1 } }],
    ['protocol_error.code 缺', { protocol_error: {} }],
    ['usage_unknown.text 非串', { usage_unknown: { text: 1 } }],
    ['delay_ms 负', { delay_ms: -1, ok: { text: 'x' } }],
    ['delay_ms 小数', { delay_ms: 1.5, ok: { text: 'x' } }],
    ['delay_ms 字符串', { delay_ms: '5', ok: { text: 'x' } }],
    ['hang 为 false', { hang: false }],
    ['step 只有 delay_ms 无 result', { delay_ms: 5 }],
    ['空 step', {}],
  ])('%s -> E_CONFIG fake_script', (_n, step) => {
    expect(codeOf(() => parseFakeScript(one(step)))).toBe('E_CONFIG:fake_script');
  });
  it('合法步骤通过(正数超额 usage 保留,§6.5 允许)', () => {
    const s = parseFakeScript(
      one({ ok: { text: 'x', usage: { kind: 'exact', input_tokens: 999999, output_tokens: 1 } } }),
    );
    expect(s.responses).toHaveLength(1);
    expect(() => parseFakeScript(one({ delay_ms: 5, ok: { text: 'x' } }))).not.toThrow();
    expect(() => parseFakeScript(one({ hang: true }))).not.toThrow();
    expect(() =>
      parseFakeScript(
        one({ retryable: { cause: 'rate_limit', retry_after_ms: 10, usage: { kind: 'unknown' } } }),
      ),
    ).not.toThrow();
  });
});

describe('KW1h #3 delay_ms 不得静默失效', () => {
  const verifier = {} as AuthVerifier;
  const vouchers = { claim: () => 'forged' } as const as VoucherClaimer;
  const script: FakeScript = {
    responses: [{ match: {}, steps: [{ delay_ms: 5, ok: { text: 'x' } }] }],
  };
  it('脚本含 delay_ms 而适配器没有 sleep -> 构造即 E_CONFIG(fail-closed,不跳过等待)', () => {
    expect(codeOf(() => new FakeModelAdapter({ script, verifier, vouchers }))).toBe(
      'E_CONFIG:fake_script',
    );
  });
  it('有 sleep 则构造通过', () => {
    expect(
      () => new FakeModelAdapter({ script, verifier, vouchers, sleep: async () => undefined }),
    ).not.toThrow();
  });
});
