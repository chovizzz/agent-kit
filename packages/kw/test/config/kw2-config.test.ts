import { describe, expect, it } from 'vitest';
import { builtinFixtureApprovals } from '../../src/cli/compose.js';
import { BASE_YAML, cfgEnv, codeOf, patch } from '../helpers/cfg-env.js';

/** KW2 §16.1 / §16.2:真适配器配置(fixture 语料 + 非 fake 适配器 + 显式审批),corpus: real 仍恒拒。 */
const FAKE_MODEL = 'adapter: fake\n  fake:\n    script: /repo/examples/synthetic/fake-script.json';
const gwModel = (adapter = 'gateway', extra = '  account: team-a\n'): string =>
  `adapter: ${adapter}\n  endpoint_env: KW_GW_URL\n  api_key_env: KW_GW_CRED\n${extra}  models: {extract: m1, verify: m2, curate: m3}`;
const approvalYaml = (
  over: Record<string, string> = {},
  purposes = ['extract', 'verify', 'curate'],
): string =>
  '  approvals:\n' +
  purposes
    .map((p) => {
      const f = {
        id: `ap-${p}`,
        purpose: p,
        adapter: 'gateway',
        endpoint: 'https://gw.example.test/v1',
        account: 'team-a',
        categories: '[docs]',
        expires_at: '2026-12-01T00:00:00Z',
        approved_by: 'owner',
        approved_on: '2026-05-30',
        ...over,
      };
      return Object.entries(f)
        .map(([k, v], i) => `${i === 0 ? '    - ' : '      '}${k}: ${v}\n`)
        .join('');
    })
    .join('');
const gwYaml = (o: { model?: string; approvals?: string | null; base?: string } = {}): string =>
  patch(
    'egress:\n  allow_categories: [docs]\n',
    `egress:\n  allow_categories: [docs]\n${o.approvals === null ? '' : (o.approvals ?? approvalYaml())}`,
    patch(FAKE_MODEL, o.model ?? gwModel(), o.base ?? BASE_YAML),
  );

describe('KW2 配置:model.account 与非 fake 适配器的可运行条件', () => {
  it('gateway / claude-api + fixture + 显式审批 + account -> 通过校验;account 进 ValidatedConfig;无 fake 段', async () => {
    for (const adapter of ['gateway', 'claude-api']) {
      const e = cfgEnv();
      const c = await e.validate(
        gwYaml({ model: gwModel(adapter), approvals: approvalYaml({ adapter }) }),
      );
      expect(c.model.adapter).toBe(adapter);
      expect(c.model.account).toBe('team-a');
      expect(c.model.fake).toBeUndefined();
      expect(c.model.endpoint_env).toBe('KW_GW_URL');
    }
  });
  it('缺 model.account -> E_CONFIG_HALF(一半配置),消息列键路径', async () => {
    const e = cfgEnv();
    const r = await codeOf(e.validate(gwYaml({ model: gwModel('gateway', '') })));
    expect(r.code).toBe('E_CONFIG_HALF');
    expect(String(r.detail['missing'])).toContain('model.account');
  });
  it.each(['', 'has space', '-lead', 'a'.repeat(65), 'x/y'])(
    'account 格式非法 %j -> E_CONFIG',
    async (acct) => {
      const e = cfgEnv();
      const r = await codeOf(
        e.validate(gwYaml({ model: gwModel('gateway', `  account: "${acct}"\n`) })),
      );
      expect(r.code).toBe('E_CONFIG');
    },
  );
  it('account 只对 gateway / claude-api 有意义:fake 带 account -> E_CONFIG', async () => {
    const e = cfgEnv();
    const y = patch(FAKE_MODEL, FAKE_MODEL + '\n  account: team-a');
    const r = await codeOf(e.validate(y));
    expect(r.code).toBe('E_CONFIG');
    expect(r.detail['path']).toBe('model.account');
  });
  it('corpus: real 仍恒拒(X2),即使审批齐全', async () => {
    const e = cfgEnv();
    const y = gwYaml().replace('corpus: fixture', 'corpus: real');
    expect((await codeOf(e.validate(y))).code).toBe('E_CORPUS_REAL_UNAVAILABLE');
  });
  it('X1 订正:非 fake 的 fixture 仍须每个源根带 .kw-fixture 标记(缺 -> E_FIXTURE_CONDITION marker_missing)', async () => {
    const e = cfgEnv();
    e.mem.mkdirp('/repo/examples/nomark');
    const y = gwYaml().replace('root: /repo/examples/synthetic', 'root: /repo/examples/nomark');
    const r = await codeOf(e.validate(y));
    expect(r.code).toBe('E_FIXTURE_CONDITION');
    expect(r.detail['reason']).toBe('marker_missing');
  });
  it('X1 订正:非 fake 适配器不得带 model.fake(only_for_fake 仍成立)', async () => {
    const e = cfgEnv();
    const y = gwYaml({
      model: gwModel() + '\n  fake:\n    script: /repo/examples/synthetic/fake-script.json',
    });
    const r = await codeOf(e.validate(y));
    expect(r.code).toBe('E_CONFIG');
    expect(r.detail['reason']).toBe('only_for_fake');
  });
});

describe('KW2 配置:非 fake 的 fixture 必须有显式审批(内置夹具审批不对非 fake 生效)', () => {
  it('完全没有审批 -> E_APPROVAL_MISSING', async () => {
    const e = cfgEnv();
    expect((await codeOf(e.validate(gwYaml({ approvals: null })))).code).toBe('E_APPROVAL_MISSING');
  });
  it.each([
    ['缺 verify 用途', approvalYaml({}, ['extract', 'curate'])],
    ['适配器不符(fake)', approvalYaml({ adapter: 'fake' })],
    ['account 不符', approvalYaml({ account: 'team-b' })],
    ['类别未覆盖', approvalYaml({ categories: '[other]' })],
    ['已过期', approvalYaml({ expires_at: '2026-05-31T00:00:00Z' })],
  ])('有审批但不覆盖 -> E_APPROVAL_DESTINATION(%s)', async (_n, approvals) => {
    const e = cfgEnv();
    expect((await codeOf(e.validate(gwYaml({ approvals })))).code).toBe('E_APPROVAL_DESTINATION');
  });
  it('内置夹具审批对非 fake 适配器与 real 语料都为空(契约化的负例)', async () => {
    const e = cfgEnv();
    const c = await e.validate(gwYaml());
    expect(builtinFixtureApprovals(c, new Date('2026-06-01T00:00:00Z'))).toEqual([]);
    const f = await e.validate(BASE_YAML);
    expect(builtinFixtureApprovals(f, new Date('2026-06-01T00:00:00Z'))).toHaveLength(3);
  });
  it('审批的 endpoint 含 query / 歧义路径 -> E_CONFIG(与规范化函数共用)', async () => {
    const e = cfgEnv();
    for (const ep of ['https://gw.example.test/v1?x=1', 'https://gw.example.test/a/../b']) {
      const r = await codeOf(e.validate(gwYaml({ approvals: approvalYaml({ endpoint: ep }) })));
      expect(r.code, ep).toBe('E_CONFIG');
    }
  });
});

describe('KW2 配置:claude-cli 在第 6 段前仍不可用', () => {
  it('claude-cli + fixture -> E_ADAPTER_UNAVAILABLE;claude-cli + real -> E_ADAPTER_EXPERIMENTAL(X4 在前)', async () => {
    const e = cfgEnv();
    expect((await codeOf(e.validate(gwYaml({ model: gwModel('claude-cli', '') })))).code).toBe(
      'E_ADAPTER_UNAVAILABLE',
    );
    const y = gwYaml({ model: gwModel('claude-cli', '') }).replace(
      'corpus: fixture',
      'corpus: real',
    );
    expect((await codeOf(e.validate(y))).code).toBe('E_ADAPTER_EXPERIMENTAL');
  });
});
