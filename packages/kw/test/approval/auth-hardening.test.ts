import { describe, expect, it } from 'vitest';
import { createApprovalGate } from '../../src/approval/gate.js';
import * as approvalGate from '../../src/approval/gate.js';
import type { SendAuthorization } from '../../src/ports/model.js';
import { FAKE_DEST, allApprovals } from '../helpers/model-env.js';

const NOW = new Date('2026-06-01T08:00:00Z');
const gate = createApprovalGate({ approvals: allApprovals() });
const issue = (): SendAuthorization => {
  const a = gate.authorize(FAKE_DEST, ['docs'], 'extract', NOW);
  if ('kind' in a) throw new Error('denied');
  return a;
};

describe('KW1h #2 verifier 窄化', () => {
  it('createAuthVerifier 只含 verify:运行时拿不到 authorize / check / 签出端', () => {
    const mk = (approvalGate as unknown as { createAuthVerifier: (g: unknown) => object })
      .createAuthVerifier;
    const v = mk(gate);
    expect('verify' in v).toBe(true);
    expect('authorize' in v).toBe(false);
    expect('check' in v).toBe(false);
    expect(Object.keys(v)).toEqual(['verify']);
    expect((v as { verify(a: SendAuthorization): boolean }).verify(issue())).toBe(true);
    expect(Object.isFrozen(v)).toBe(true);
  });
});

describe('KW1h #2 授权凭证深冻结与形状校验', () => {
  it('authorize 返回值深冻结:categories / destination 不可改', () => {
    const a = issue();
    expect(Object.isFrozen(a)).toBe(true);
    expect(Object.isFrozen(a.destination)).toBe(true);
    expect(Object.isFrozen(a.categories)).toBe(true);
    expect(() => (a.categories as string[]).push('x')).toThrow(TypeError);
    expect(() => {
      (a.destination as { account: string }).account = 'z';
    }).toThrow(TypeError);
  });
  it('verify 拒绝形状错误的凭证(即便 mac 是合法 64 hex)', () => {
    const a = issue();
    const bad: unknown[] = [
      { ...a, categories: 'docs' },
      { ...a, categories: [1] },
      { ...a, destination: null },
      { ...a, destination: { ...a.destination, adapter: 1 } },
      { ...a, purpose: 5 },
      { ...a, nonce: 5 },
    ];
    for (const b of bad) expect(gate.verify(b as SendAuthorization)).toBe(false);
    expect(gate.verify(a)).toBe(true);
  });
});
