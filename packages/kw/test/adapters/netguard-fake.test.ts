import { describe, expect, it } from 'vitest';
import { parseFakeScript } from '../../src/adapters/fake.js';
import { KwError } from '../../src/ports/errors.js';

/** KW5 网络护栏(§19.26-ng):fake 脚本只在 retryable 步骤接受 `usage:{kind:'not_sent'}`;其它步骤仍拒(脚本是文件输入)。 */
const one = (step: unknown): unknown => ({ responses: [{ match: {}, steps: [step] }] });
const rejects = (v: unknown): boolean => {
  try {
    parseFakeScript(v);
    return false;
  } catch (e) {
    return e instanceof KwError && e.code === 'E_CONFIG';
  }
};

describe('fake 脚本的 not_sent', () => {
  it('retryable.usage = not_sent 接受', () => {
    expect(rejects(one({ retryable: { cause: 'network', usage: { kind: 'not_sent' } } }))).toBe(
      false,
    );
  });
  it.each([
    ['ok.usage', { ok: { text: 't', usage: { kind: 'not_sent' } } }],
    [
      'retryable not_sent 多键',
      { retryable: { cause: 'network', usage: { kind: 'not_sent', x: 1 } } },
    ],
  ])('%s -> E_CONFIG', (_n, step) => {
    expect(rejects(one(step))).toBe(true);
  });
});
