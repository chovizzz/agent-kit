import { describe, expect, it } from 'vitest';
import { checkApproval } from '../../src/approval/check.js';
import type { Destination } from '../../src/approval/check.js';
import { createApprovalGate } from '../../src/approval/gate.js';
import type { Approval } from '../../src/config/types.js';
import type { SendAuthorization } from '../../src/ports/model.js';

const NOW = new Date('2026-06-01T00:00:00Z');
const ap = (endpoint: string): Approval => ({
  id: 'ap1',
  purpose: 'extract',
  adapter: 'gateway',
  endpoint,
  account: 'team-a',
  categories: ['docs'],
  expires_at: '2026-12-01T00:00:00Z',
  approved_by: 'owner',
  approved_on: '2026-05-30',
});
const dest = (endpoint: string): Destination => ({
  adapter: 'gateway',
  endpoint,
  account: 'team-a',
});
const chk = (approvalEndpoint: string, destEndpoint: string) =>
  checkApproval([ap(approvalEndpoint)], dest(destEndpoint), ['docs'], 'extract', NOW);

describe('base_path 并入审批绑定(裁定 9):同 origin 换路径须再审批', () => {
  it('正向控制:origin + 路径逐字相同(规范化后)-> 通过;尾斜杠 / 缺省端口不影响', () => {
    expect(chk('https://gw.example.test/v1', 'https://gw.example.test:443/v1')).toEqual({
      ok: true,
      approval_id: 'ap1',
    });
    expect(chk('https://gw.example.test/v1/', 'https://gw.example.test/v1')).toMatchObject({
      ok: true,
    });
    expect(chk('https://gw.example.test', 'https://gw.example.test:443/')).toMatchObject({
      ok: true,
    });
  });
  it('同 origin 换路径 -> E_APPROVAL_DESTINATION(两个方向与根路径都拒)', () => {
    const denied = { ok: false, code: 'E_APPROVAL_DESTINATION' };
    expect(chk('https://gw.example.test/v1', 'https://gw.example.test/v2')).toEqual(denied);
    expect(chk('https://gw.example.test/v1', 'https://gw.example.test')).toEqual(denied);
    expect(chk('https://gw.example.test', 'https://gw.example.test/v1')).toEqual(denied);
    expect(chk('https://gw.example.test/v1', 'https://gw.example.test/V1')).toEqual(denied); // 路径区分大小写
  });
  it('目的地路径有歧义(点段 / 百分号 / 双斜杠 / query)-> 不匹配任何审批', () => {
    for (const bad of [
      'https://gw.example.test/v1/../v2',
      'https://gw.example.test/v1%2f',
      'https://gw.example.test/v1//x',
      'https://gw.example.test/v1?x=1',
    ])
      expect(chk('https://gw.example.test/v1', bad), bad).toMatchObject({ ok: false });
  });
});

describe('歧义路径被拒不是因为「折叠后恰好与审批不同」:审批的就是折叠后的目标', () => {
  it('先证明规范目标可获批,再证明会折叠到同一目标的歧义写法仍被拒', () => {
    const cases: Array<[string, string]> = [
      ['https://gw.example.test/v2', 'https://gw.example.test/v1/../v2'],
      ['https://gw.example.test/v1/x', 'https://gw.example.test/v1//x'],
      ['https://gw.example.test/v1/x', 'https://gw.example.test/v1/./x'],
      ['https://gw.example.test/v1/x', 'https://gw.example.test/v1%2fx'],
      ['https://gw.example.test/v1', 'https://gw.example.test/v1?x=1'],
    ];
    for (const [approved, ambiguous] of cases) {
      expect(chk(approved, approved), approved).toMatchObject({ ok: true });
      expect(chk(approved, ambiguous), ambiguous).toMatchObject({ ok: false });
    }
  });
});

describe('authorize / verify:凭证里的 endpoint 带 base_path 且被 MAC 覆盖', () => {
  const gate = createApprovalGate({ approvals: [ap('https://gw.example.test/v1')] });
  it('签出的 destination.endpoint = origin + base_path;verify 通过', () => {
    const a = gate.authorize(dest('https://GW.example.test/v1/'), ['docs'], 'extract', NOW);
    expect(a).not.toHaveProperty('kind');
    const auth = a as SendAuthorization;
    expect(auth.destination.endpoint).toBe('https://gw.example.test:443/v1');
    expect(gate.verify(auth)).toBe(true);
  });
  it('换路径 -> authorize 拒;篡改凭证里的路径 -> verify 假(MAC 覆盖路径)', () => {
    expect(gate.authorize(dest('https://gw.example.test/v2'), ['docs'], 'extract', NOW)).toEqual({
      kind: 'denied',
      layer: 'approval',
      code: 'E_APPROVAL_DESTINATION',
    });
    const auth = gate.authorize(
      dest('https://gw.example.test/v1'),
      ['docs'],
      'extract',
      NOW,
    ) as SendAuthorization;
    const forged: SendAuthorization = {
      ...auth,
      destination: { ...auth.destination, endpoint: 'https://gw.example.test:443/v2' },
    };
    expect(gate.verify(forged)).toBe(false);
  });
});
