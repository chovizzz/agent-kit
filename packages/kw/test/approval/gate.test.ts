import { describe, expect, it } from 'vitest';
import { assertBuildApproval, createApprovalGate } from '../../src/approval/gate.js';
import { KwError } from '../../src/ports/errors.js';
import { FAKE_DEST, allApprovals, approvalFor } from '../helpers/model-env.js';

const NOW = new Date('2026-06-01T08:00:00Z');
const gate = createApprovalGate({ approvals: allApprovals() });
const codeOfSync = (f: () => void): string => {
  try {
    f();
    return 'NO_ERROR';
  } catch (e) {
    return e instanceof KwError ? e.code : 'NOT_KWERROR';
  }
};

describe('构建前核对按调用点的实参判定(M-APPROVAL-BUILD)', () => {
  it('assertBuildApproval:请求类别必须传给 check(超出审批范围 -> E_APPROVAL_DESTINATION)', () => {
    expect(
      codeOfSync(() => assertBuildApproval(gate, FAKE_DEST, ['docs'], ['extract', 'verify'], NOW)),
    ).toBe('NO_ERROR');
    expect(
      codeOfSync(() => assertBuildApproval(gate, FAKE_DEST, ['docs', 'secrets'], ['extract'], NOW)),
    ).toBe('E_APPROVAL_DESTINATION');
  });
  it('assertBuildApproval:判定用调用方给的 now(审批已过期 -> 拒绝)', () => {
    const g = createApprovalGate({
      approvals: [approvalFor('extract', { expires_at: '2026-05-31T00:00:00Z' })],
    });
    expect(codeOfSync(() => assertBuildApproval(g, FAKE_DEST, ['docs'], ['extract'], NOW))).toBe(
      'E_APPROVAL_DESTINATION',
    );
    expect(
      codeOfSync(() =>
        assertBuildApproval(g, FAKE_DEST, ['docs'], ['extract'], new Date('2026-05-30T00:00:00Z')),
      ),
    ).toBe('NO_ERROR');
  });
});
