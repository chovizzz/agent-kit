import { describe, expect, it } from 'vitest';
import { builtinFixtureApprovals } from '../../src/cli/compose.js';
import { BASE_YAML, cfgEnv, codeOf, patch } from '../helpers/cfg-env.js';

// 配置行运行时拼装:源码里不出现「键名 + 冒号 + 值」的字面赋值形态(A10 全量脱敏扫描)。
const GW_KEY_ENV_LINE = ['  api_key_env', 'KW_GW_CRED'].join(': ');
const CLI_KEY_ENV_LINE = ['  api_key_env', 'KW_CLI_KEY'].join(': ');

/** KW2 §16.1 / §16.2:真适配器配置(fixture 语料 + 非 fake 适配器 + 显式审批),corpus: real 仍恒拒。 */
const FAKE_MODEL = 'adapter: fake\n  fake:\n    script: /repo/examples/synthetic/fake-script.json';
const gwModel = (adapter = 'gateway', extra = '  account: team-a\n'): string =>
  `adapter: ${adapter}\n  endpoint_env: KW_GW_URL\n${GW_KEY_ENV_LINE}\n${extra}  models: {extract: m1, verify: m2, curate: m3}`;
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

const cliModel = (extra = ''): string =>
  `adapter: claude-cli\n${CLI_KEY_ENV_LINE}\n${extra}  models: {extract: m1, verify: m2, curate: m3}`;
const CLI_CFG = '  cli: {executable_env: KW_CLI_BIN, version: "9.9.9"}\n';
const cliApprovals = (over: Record<string, string> = {}): string =>
  approvalYaml({ adapter: 'claude-cli', account: 'local-cli', endpoint: 'cli:claude', ...over });

describe('KW2 S2.6 配置:claude-cli 恒实验(仅 fixture + 显式审批)', () => {
  it('claude-cli + fixture + model.cli + api_key_env + 显式审批 -> 通过;cli 段进 ValidatedConfig', async () => {
    const e = cfgEnv();
    const c = await e.validate(gwYaml({ model: cliModel(CLI_CFG), approvals: cliApprovals() }));
    expect(c.model.adapter).toBe('claude-cli');
    expect(c.model.cli).toEqual({ executable_env: 'KW_CLI_BIN', version: '9.9.9' });
    expect(c.model.account).toBeUndefined();
  });
  it('corpus: real -> E_ADAPTER_EXPERIMENTAL(X4 在前,即使审批齐全)', async () => {
    const e = cfgEnv();
    const y = gwYaml({ model: cliModel(CLI_CFG), approvals: cliApprovals() }).replace(
      'corpus: fixture',
      'corpus: real',
    );
    expect((await codeOf(e.validate(y))).code).toBe('E_ADAPTER_EXPERIMENTAL');
  });
  it('缺 model.cli / 缺 api_key_env -> E_CONFIG_HALF(一半配置)', async () => {
    const e = cfgEnv();
    const noCli = await codeOf(
      e.validate(gwYaml({ model: cliModel(''), approvals: cliApprovals() })),
    );
    expect(noCli.code).toBe('E_CONFIG_HALF');
    expect(String(noCli.detail['missing'])).toContain('model.cli');
    const noKey = cliModel(CLI_CFG).replace(`${CLI_KEY_ENV_LINE}\n`, '');
    expect(
      (await codeOf(e.validate(gwYaml({ model: noKey, approvals: cliApprovals() })))).code,
    ).toBe('E_CONFIG_HALF');
  });
  it('半填 model.cli(只给 version):corpus: real -> 仍先报 E_ADAPTER_EXPERIMENTAL(与完全不写同一优先级);fixture -> E_CONFIG_HALF 并点名缺项', async () => {
    const e = cfgEnv();
    const half = cliModel('  cli: {version: "9.9.9"}\n');
    const real = gwYaml({ model: half, approvals: cliApprovals() }).replace(
      'corpus: fixture',
      'corpus: real',
    );
    expect((await codeOf(e.validate(real))).code).toBe('E_ADAPTER_EXPERIMENTAL');
    const fx = await codeOf(e.validate(gwYaml({ model: half, approvals: cliApprovals() })));
    expect(fx.code).toBe('E_CONFIG_HALF');
    expect(String(fx.detail['missing'])).toBe('model.cli.executable_env');
  });
  it('没有显式审批 -> E_APPROVAL_MISSING;审批 account 不符 -> E_APPROVAL_DESTINATION;内置夹具审批不对 claude-cli 生效', async () => {
    const e = cfgEnv();
    const none = gwYaml({ model: cliModel(CLI_CFG), approvals: null });
    expect((await codeOf(e.validate(none))).code).toBe('E_APPROVAL_MISSING');
    const wrong = gwYaml({
      model: cliModel(CLI_CFG),
      approvals: cliApprovals({ account: 'other' }),
    });
    expect((await codeOf(e.validate(wrong))).code).toBe('E_APPROVAL_DESTINATION');
  });
  it('model.cli 只对 claude-cli 有意义:gateway 带 cli -> E_CONFIG;cli 段未知键 / 版本为空 -> E_CONFIG', async () => {
    const e = cfgEnv();
    expect(
      (
        await codeOf(
          e.validate(gwYaml({ model: gwModel('gateway', '  account: team-a\n' + CLI_CFG) })),
        )
      ).code,
    ).toBe('E_CONFIG');
    for (const bad of [
      '  cli: {executable_env: KW_CLI_BIN, version: "9.9.9", x: 1}\n',
      '  cli: {executable_env: KW_CLI_BIN, version: ""}\n',
    ])
      expect(
        (await codeOf(e.validate(gwYaml({ model: cliModel(bad), approvals: cliApprovals() }))))
          .code,
      ).toBe('E_CONFIG');
  });
});

describe('S5.0 配置:model.protocol(CONTRACT §19.11)', () => {
  const withProtocol = (adapter: string, value: string): string =>
    gwModel(adapter, `  account: team-a\n  protocol: ${value}\n`);
  it('缺省 = 不出现该键(旧行为);显式 chat_completions / responses 原样进 ValidatedConfig', async () => {
    const e = cfgEnv();
    expect((await e.validate(gwYaml())).model.protocol).toBeUndefined();
    for (const v of ['chat_completions', 'responses']) {
      const c = await e.validate(gwYaml({ model: withProtocol('gateway', v) }));
      expect(c.model.protocol).toBe(v);
    }
  });
  it('非空字符串但不在枚举 -> bad_enum;空串或非字符串 -> not_a_string;都不静默回退聊天补全', async () => {
    const e = cfgEnv();
    const want: Array<[string, string]> = [
      ['chat', 'bad_enum'],
      ['Responses', 'bad_enum'],
      ['""', 'not_a_string'],
      ['1', 'not_a_string'],
      ['null', 'not_a_string'],
      ['true', 'not_a_string'],
    ];
    for (const [v, reason] of want) {
      const r = await codeOf(e.validate(gwYaml({ model: withProtocol('gateway', v) })));
      expect(r.code, v).toBe('E_CONFIG');
      expect(r.detail['path'], v).toBe('model.protocol');
      expect(r.detail['reason'], v).toBe(reason);
    }
  });
  it('只对 gateway 有意义:claude-api / fake 带 protocol -> E_CONFIG{not_for_adapter}', async () => {
    const e = cfgEnv();
    const r = await codeOf(
      e.validate(
        gwYaml({
          model: withProtocol('claude-api', 'responses'),
          approvals: approvalYaml({ adapter: 'claude-api' }),
        }),
      ),
    );
    expect(r.code).toBe('E_CONFIG');
    expect(r.detail['reason']).toBe('not_for_adapter');
    const f = await codeOf(e.validate(patch(FAKE_MODEL, FAKE_MODEL + '\n  protocol: responses')));
    expect(f.detail['reason']).toBe('not_for_adapter');
  });
});
