import { describe, expect, it } from 'vitest';
import { builtinFixtureApprovals } from '../../src/cli/compose.js';
import { REAL_PURPOSES } from '../../src/realcorpus/approvals.js';
import { cfgEnv, codeOf, patch } from '../helpers/cfg-env.js';

/**
 * KW5 S5.3(CONTRACT §19.15 第 2 条):审批用途枚举新增 `answer`;不进夹具内置审批,不进 ModelPurpose 面。
 */
const withPurpose = (purpose: string): string =>
  patch(
    'allow_categories: [docs]',
    `allow_categories: [docs]
  approvals:
    - id: a1
      purpose: ${purpose}
      adapter: fake
      endpoint: "none:"
      account: acct
      categories: [docs]
      expires_at: "2026-12-01T00:00:00Z"
      approved_by: someone
      approved_on: "2026-05-30"`,
  );

describe('Approval.purpose 枚举含 answer', () => {
  it('purpose: answer 通过配置校验并原样保留', async () => {
    const c = await cfgEnv().validate(withPurpose('answer'));
    expect(c.egress.approvals.map((a) => a.purpose)).toEqual(['answer']);
  });
  it('既有取值仍可用;未知取值(含大小写 / 近似写法)-> E_CONFIG bad_enum', async () => {
    for (const p of ['extract', 'verify', 'curate', 'storage', 'export'])
      await expect(cfgEnv().validate(withPurpose(p))).resolves.toBeTruthy();
    for (const p of ['Answer', 'answers', 'ask', 'judge'])
      expect(await codeOf(cfgEnv().validate(withPurpose(p)))).toMatchObject({
        code: 'E_CONFIG',
        detail: { reason: 'bad_enum' },
      });
  });
  it('夹具内置审批不含 answer(只有 extract / verify / curate);真语料的 eval 用途集合含 answer、build 不含', () => {
    const cfg = {
      project: { corpus: 'fixture' },
      model: { adapter: 'fake' },
      egress: { allow_categories: ['docs'] },
    } as never;
    const ps = builtinFixtureApprovals(cfg, new Date('2026-06-01T00:00:00Z')).map((a) => a.purpose);
    expect(ps.sort()).toEqual(['curate', 'extract', 'verify']);
    expect([...REAL_PURPOSES.eval]).toContain('answer');
    expect([...REAL_PURPOSES.build]).not.toContain('answer');
  });
});
