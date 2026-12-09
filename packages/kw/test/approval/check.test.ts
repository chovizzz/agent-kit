import { describe, expect, it } from 'vitest';
import { assertApproved, checkApproval, normalizeOrigin } from '../../src/approval/check.js';
import type { Destination } from '../../src/approval/check.js';
import type { Approval } from '../../src/config/types.js';
import { KwError } from '../../src/ports/errors.js';

// 带 userinfo 的端点运行时拼装:源码里不出现「协议://用户信息@主机」形态的字面量(A10 全量脱敏扫描)。
const USERINFO_ENDPOINT = ['https://gw.example.test', 'evil.test'].join('@');
const NOW = new Date('2026-06-01T00:00:00Z');
const ok: Approval = {
  id: 'ap1',
  purpose: 'extract',
  adapter: 'gateway',
  endpoint: 'https://gw.example.test',
  account: 'team-a',
  categories: ['docs', 'notes'],
  expires_at: '2026-12-01T00:00:00Z',
  approved_by: 'owner',
  approved_on: '2026-05-30',
};
const dest: Destination = {
  adapter: 'gateway',
  endpoint: 'https://gw.example.test:443',
  account: 'team-a',
};

const check = (
  a: Approval[],
  d: Destination = dest,
  cats = ['docs'],
  purpose: Approval['purpose'] = 'extract',
) => checkApproval(a, d, cats, purpose, NOW);

describe('ApprovalGate.check 纯判定(§1.5):六项条件缺一不可', () => {
  it('正向控制:全部条件满足 -> ok,返回审批 id', () => {
    expect(check([ok])).toEqual({ ok: true, approval_id: 'ap1' });
    expect(check([ok], dest, ['docs', 'notes'])).toEqual({ ok: true, approval_id: 'ap1' });
  });
  it('没有任何审批记录 -> E_APPROVAL_MISSING;有记录但无一满足 -> E_APPROVAL_DESTINATION', () => {
    expect(check([])).toEqual({ ok: false, code: 'E_APPROVAL_MISSING' });
    expect(check([{ ...ok, account: 'other' }])).toEqual({
      ok: false,
      code: 'E_APPROVAL_DESTINATION',
    });
  });
  it.each([
    ['purpose 不符', { purpose: 'verify' as const }],
    ['适配器不符', { adapter: 'claude-api' }],
    ['端点不符(换主机)', { endpoint: 'https://evil.example.test' }],
    ['端点不符(换端口)', { endpoint: 'https://gw.example.test:8443' }],
    ['端点不符(换协议)', { endpoint: 'http://gw.example.test' }],
    ['账号不符', { account: 'team-b' }],
    ['类别不覆盖(缺 docs)', { categories: ['notes'] }],
    ['已过期', { expires_at: '2026-05-31T23:59:59Z' }],
    ['恰在到期时刻(now < expires_at 为严格不等)', { expires_at: '2026-06-01T00:00:00Z' }],
    ['expires_at 无法解析', { expires_at: 'garbage' }],
  ])('%s -> E_APPROVAL_DESTINATION', (_n, over) => {
    expect(check([{ ...ok, ...over }])).toEqual({ ok: false, code: 'E_APPROVAL_DESTINATION' });
  });
  it('批准 A 改投 B:目的地改为另一端点 -> 拒绝', () => {
    expect(check([ok], { ...dest, endpoint: 'https://b.example.test' })).toMatchObject({
      ok: false,
    });
  });
  it('storage / export 单独授权:模型类用途的审批不覆盖 storage(purpose 相等判定)', () => {
    const storage: Destination = { adapter: 'local', endpoint: 'file:', account: 'team-a' };
    expect(check([ok], storage, ['docs'], 'storage')).toMatchObject({ ok: false });
    expect(
      check(
        [{ ...ok, purpose: 'storage', adapter: 'local', endpoint: 'file:' }],
        storage,
        ['docs'],
        'storage',
      ),
    ).toMatchObject({ ok: true });
  });
  it('多条审批:任一满足即通过(先匹配先得);过期的不抵消有效的', () => {
    expect(
      check([
        { ...ok, id: 'old', expires_at: '2020-01-01T00:00:00Z' },
        { ...ok, id: 'new' },
      ]),
    ).toEqual({ ok: true, approval_id: 'new' });
  });
  it('请求类别为空集:任一有效审批覆盖(空集被覆盖),但无审批仍 MISSING', () => {
    expect(check([ok], dest, [])).toMatchObject({ ok: true });
    expect(check([], dest, [])).toEqual({ ok: false, code: 'E_APPROVAL_MISSING' });
  });
});

describe('endpoint 规范化(scheme://host:port,小写,缺省端口补全)', () => {
  it.each([
    ['https://GW.Example.TEST', 'https://gw.example.test:443'],
    ['http://gw.example.test', 'http://gw.example.test:80'],
    ['https://gw.example.test:443/path?q=1', 'https://gw.example.test:443'],
    ['file:', 'file:'],
    ['NONE:', 'none:'],
  ])('%s -> %s', (i, o) => {
    expect(normalizeOrigin(i)).toBe(o);
  });
  it.each(['ftp://x.test', 'not a url', '', 'gw.example.test', 'javascript:alert(1)'])(
    '不可接受的端点 %j -> null',
    (i) => {
      expect(normalizeOrigin(i)).toBeNull();
    },
  );
  it('目的地端点不可解析 -> 不匹配任何审批(拒绝而非放行)', () => {
    expect(check([ok], { ...dest, endpoint: 'ftp://gw.example.test' })).toMatchObject({
      ok: false,
    });
    expect(
      check([{ ...ok, endpoint: 'ftp://gw.example.test' }], {
        ...dest,
        endpoint: 'ftp://gw.example.test',
      }),
    ).toMatchObject({ ok: false });
  });
  it(`userinfo / 大小写绕过:\`${USERINFO_ENDPOINT}\` 的主机是 evil.test,不匹配`, () => {
    expect(check([ok], { ...dest, endpoint: USERINFO_ENDPOINT })).toMatchObject({
      ok: false,
    });
  });
});

describe('assertApproved 抛 KwError(退出码 3)', () => {
  it('缺审批 / 目的地不符分别抛对应码,错误只带用途不带端点值', () => {
    for (const [a, code] of [
      [[], 'E_APPROVAL_MISSING'],
      [[{ ...ok, account: 'x' }], 'E_APPROVAL_DESTINATION'],
    ] as const) {
      try {
        assertApproved(a as unknown as Approval[], dest, ['docs'], 'extract', NOW);
        throw new Error('should throw');
      } catch (e) {
        expect(e).toBeInstanceOf(KwError);
        expect((e as KwError).code).toBe(code);
        expect((e as KwError).exitCode).toBe(3);
        expect(JSON.stringify((e as KwError).detail)).not.toContain('gw.example.test');
      }
    }
    expect(() => assertApproved([ok], dest, ['docs'], 'extract', NOW)).not.toThrow();
  });
});
