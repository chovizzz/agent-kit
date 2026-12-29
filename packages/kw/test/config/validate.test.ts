import { assert, describe, expect, it } from 'vitest';
import { OPEN_BACKENDS } from '../../src/cli/backends.js';
import type { ValidatedSource } from '../../src/config/types.js';
import {
  X5_BACKENDS,
  checkFixtureConditions,
  requireRealApprovals,
} from '../../src/config/validate.js';
import { EXIT_CODE_OF, KwError, exitCodeOf } from '../../src/ports/errors.js';
import type { KwErrorCode } from '../../src/ports/errors.js';
import { BASE_YAML, CLOUDFLARE_STORAGE, cfgEnv, codeOf, patch } from '../helpers/cfg-env.js';
import { settled } from '../helpers/settled.js';

describe('kw.yaml 校验:通过与缺省补全', () => {
  it('合法 fixture 配置通过;缺省值在内存中补全', async () => {
    const e = cfgEnv();
    const c = await e.validate(BASE_YAML);
    expect(c.project.language).toBe('zh');
    expect(c.paths.allow_inside_git).toBe(false);
    expect(c.model.budget.timezone).toBe('UTC');
    expect(c.model.timeout_ms).toBe(120_000);
    expect(c.model.retry.max_attempts).toBe(3);
    expect(c.egress.statement_types).toHaveLength(5);
    expect(c.egress.scan.entropy).toEqual({ enabled: true, min_len: 24, bits_per_char: 4 });
    expect(c.sources[0]?.max_file_bytes).toBe(1_048_576);
    expect(c.storage.local.root).toBe('/home/u/.kw/demo/store');
    expect(c.hints.source_not_allowed).toEqual([]);
  });
  it('~ 展开、相对路径相对配置文件所在目录', async () => {
    const e = cfgEnv();
    const y = patch('data_dir: /home/u/.kw/demo', 'data_dir: ~/.kw/other').replace(
      'root: /repo/examples/synthetic',
      'root: ../../../../repo/examples/synthetic',
    );
    const c = await e.validate(y);
    expect(c.paths.data_dir).toBe('/home/u/.kw/other');
    expect(c.sources[0]?.root).toBe('/repo/examples/synthetic');
  });
  it('T1.5:类别不在 allow_categories 的源 -> hints.source_not_allowed(不是错误)', async () => {
    const e = cfgEnv();
    e.mem.writeFile('/repo/examples/synthetic2/.kw-fixture', 'synthetic\n');
    const y = patch(
      'sources:\n',
      `sources:
  - id: priv
    category: secret
    root: /repo/examples/synthetic2
    include: ['**/*.md']
    format: markdown
`,
    );
    const c = await e.validate(y);
    expect(c.hints.source_not_allowed).toEqual(['priv']);
    expect(c.sources.find((s) => s.id === 'priv')?.allowed).toBe(false);
    expect(c.sources.find((s) => s.id === 'docs')?.allowed).toBe(true);
  });
  it('两个源 root 相等 -> E_CONFIG', async () => {
    const e = cfgEnv();
    const y = patch(
      'sources:\n',
      `sources:
  - id: dup
    category: docs
    root: /repo/examples/synthetic
    include: ['**/*.md']
    format: markdown
`,
    );
    expect((await codeOf(e.validate(y))).code).toBe('E_CONFIG');
  });
});

describe('E_CONFIG:形状 / 未知键 / 类型 / 越界(退出码 2)', () => {
  it.each([
    ['未知键(拼写错误)', patch('language: zh', 'langauge: zh')],
    ['类型不符', patch('version: 2', 'version: "2"')],
    ['值越界', patch('max_concurrency: 4', 'max_concurrency: 100')],
    ['重复键', patch('version: 2', 'version: 2\nversion: 2')],
    ['include 缺失(必须显式)', patch("    include: ['**/*.md']\n", '')],
    ['entity_types 为空', patch('    task:\n      attributes: [status, owner]\n', '')],
    [
      'X7 max_output_tokens > call_max_tokens',
      patch('  budget:', '  params:\n    max_output_tokens: 99999\n  budget:'),
    ],
    [
      'X6 allow_categories 含无源类别',
      patch('allow_categories: [docs]', 'allow_categories: [docs, ghost]'),
    ],
    ['源 root 不是已存在目录', patch('root: /repo/examples/synthetic', 'root: /nope')],
    ['源 root 过宽(家目录)', patch('root: /repo/examples/synthetic', 'root: /home/u')],
    ['glob 含 ..', patch("['**/*.md']", "['../x.md']")],
    ['预算顺序倒置', patch('build_max_tokens: 200000', 'build_max_tokens: 100')],
    ['非法时区', patch('max_concurrency: 4', 'max_concurrency: 4\n    timezone: Mars/Base')],
    [
      '危险正则(嵌套量词)',
      patch(
        'attributes: [status, owner]',
        'key:\n        pattern: "(a+)+$"\n      attributes: [status, owner]',
      ),
    ],
  ])('%s', async (_n, y) => {
    const e = cfgEnv();
    const r = await codeOf(e.validate(y));
    expect(r.code).toBe('E_CONFIG');
    expect(exitCodeOf(r.code as KwErrorCode)).toBe(2);
  });
  it('顶层不是映射 / YAML 语法错误', async () => {
    const e = cfgEnv();
    expect((await codeOf(e.validate('- a\n- b\n'))).code).toBe('E_CONFIG');
    expect((await codeOf(e.validate('a: [1, 2'))).code).toBe('E_CONFIG');
  });
  it('错误详情只带键路径与原因类别,不带值', async () => {
    const e = cfgEnv();
    const r = await codeOf(e.validate(patch('language: zh', 'language: SECRET-VALUE-123')));
    expect(JSON.stringify(r.detail)).not.toContain('SECRET-VALUE-123');
  });
});

describe('E_CONFIG_YAML_FEATURE / E_CONFIG_SECRET_LITERAL / E_CONFIG_SYMLINK', () => {
  it('锚点 / 别名 / 合并键 / 自定义标签 -> E_CONFIG_YAML_FEATURE', async () => {
    const e = cfgEnv();
    const anchor = patch('language: zh', 'language: &l zh');
    const alias = BASE_YAML.replace('category: docs', 'category: &c docs').replace(
      'allow_categories: [docs]',
      'allow_categories: [*c]',
    );
    const merge = patch('paths:\n  data_dir: /home/u/.kw/demo', 'paths:\n  <<: {data_dir: /x}');
    const tag = patch('language: zh', 'language: !!str zh');
    for (const y of [anchor, alias, merge, tag]) {
      expect((await codeOf(e.validate(y))).code).toBe('E_CONFIG_YAML_FEATURE');
    }
  });
  it('配置里出现 *key* / *token* / *secret* / *password* 字面量 -> E_CONFIG_SECRET_LITERAL(且错误不含值)', async () => {
    const e = cfgEnv();
    for (const k of ['api_key', 'auth_token', 'client_secret', 'db_password']) {
      const y = patch('model:\n', `model:\n  ${k}: literal-value-xyz\n`);
      const r = await codeOf(e.validate(y));
      expect(r.code).toBe('E_CONFIG_SECRET_LITERAL');
      expect(JSON.stringify(r.detail)).not.toContain('literal-value-xyz');
    }
  });
  it('显式 duplicate_key(reject / disambiguate)不是密钥字面量:经 YAML 入口校验通过并落入配置;非法值 E_CONFIG', async () => {
    const e = cfgEnv();
    for (const v of ['reject', 'disambiguate'] as const) {
      const cfg = await e.validate(
        patch('    format: markdown\n', `    format: markdown\n    duplicate_key: ${v}\n`),
      );
      expect(cfg.sources[0]?.duplicate_key).toBe(v);
    }
    const r = await codeOf(
      e.validate(
        patch('    format: markdown\n', '    format: markdown\n    duplicate_key: merge\n'),
      ),
    );
    expect(r.code).toBe('E_CONFIG');
  });
  it('预算字段(*_max_tokens)是数量不是凭据:不触发;改名成别的 *token* 字段仍触发', async () => {
    const e = cfgEnv();
    expect((await codeOf(e.validate(BASE_YAML))).code).not.toBe('E_CONFIG_SECRET_LITERAL');
    const y = patch('    max_concurrency: 4', '    max_concurrency: 4\n    max_tokens: 4');
    expect((await codeOf(e.validate(y))).code).toBe('E_CONFIG_SECRET_LITERAL');
  });
  it('字段名以 _env 结尾的环境变量名不算字面量', async () => {
    const e = cfgEnv();
    const envLine = ['  api_key_env', 'KW_KEY'].join(': ');
    const y = patch('model:\n  adapter: fake', `model:\n${envLine}\n  adapter: fake`);
    // fake 适配器配 api_key_env 不是未知键(允许形状),但此处只验证不触发 SECRET_LITERAL
    const r = await codeOf(e.validate(y));
    expect(r.code).toBe('NO_ERROR');
  });
  it('follow_symlinks: true -> E_CONFIG_SYMLINK;false 通过', async () => {
    const e = cfgEnv();
    expect(
      (
        await codeOf(
          e.validate(
            patch('    format: markdown\n', '    format: markdown\n    follow_symlinks: true\n'),
          ),
        )
      ).code,
    ).toBe('E_CONFIG_SYMLINK');
    await expect(
      e.validate(
        patch('    format: markdown\n', '    format: markdown\n    follow_symlinks: false\n'),
      ),
    ).resolves.toBeTruthy();
  });
});

describe('一半配置(十条,退出码 2,E_CONFIG_HALF,消息列缺失键路径不列值)', () => {
  const half = async (y: string, missingHas: string): Promise<void> => {
    const e = cfgEnv();
    const r = await codeOf(e.validate(y));
    expect(r.code).toBe('E_CONFIG_HALF');
    expect(String(r.detail['missing'])).toContain(missingHas);
  };
  it('1 model.budget 缺任一项 / 整块缺失', async () => {
    await half(patch('    max_concurrency: 4\n', ''), 'model.budget.max_concurrency');
    await half(patch(/budget:[\s\S]*$/.exec(BASE_YAML)?.[0] as string, ''), 'model.budget');
  });
  it('2 gateway / claude-api 缺 endpoint_env / api_key_env / models.*', async () => {
    await half(
      patch(
        'adapter: fake\n  fake:\n    script: /repo/examples/synthetic/fake-script.json',
        'adapter: gateway\n  api_key_env: K\n  models: {extract: a, verify: b, curate: c}',
      ),
      'model.endpoint_env',
    );
    await half(
      patch(
        'adapter: fake\n  fake:\n    script: /repo/examples/synthetic/fake-script.json',
        'adapter: claude-api\n  endpoint_env: E\n  api_key_env: K\n  models: {extract: a}',
      ),
      'model.models.verify',
    );
  });
  it('3 adapter: fake 缺 fake.script', async () => {
    await half(
      patch('  fake:\n    script: /repo/examples/synthetic/fake-script.json\n', ''),
      'model.fake.script',
    );
  });
  it('4 csv.* 出现在非 csv 源 / csv.header=false 却给字符串 key_column', async () => {
    await half(
      patch('    format: markdown\n', "    format: markdown\n    csv: {delimiter: ';'}\n"),
      'sources[0]',
    );
    await half(
      patch(
        '    format: markdown\n',
        '    format: csv\n    csv: {header: false, key_column: name}\n',
      ),
      'csv.header',
    );
  });
  it('5 storage ssh 缺 host / dir / approval_id;cloudflare 缺任一', async () => {
    await half(BASE_YAML + 'storage:\n  backend: ssh\n  ssh: {host: h}\n', 'storage.ssh.dir');
    await half(
      BASE_YAML + 'storage:\n  backend: cloudflare\n  cloudflare: {bucket: b}\n',
      'storage.cloudflare.worker_name',
    );
  });
  it('6 Approval 缺任一必填字段', async () => {
    await half(
      patch(
        'allow_categories: [docs]',
        'allow_categories: [docs]\n  approvals:\n    - id: a1\n      purpose: extract',
      ),
      'egress.approvals[0].adapter',
    );
  });
  it('7 entropy.enabled=true 缺 min_len 或 bits_per_char', async () => {
    await half(
      patch(
        'allow_categories: [docs]',
        'allow_categories: [docs]\n  scan:\n    entropy: {enabled: true, min_len: 10}',
      ),
      'bits_per_char',
    );
  });
  it('8 eval 出现但缺 questions 或 thresholds', async () => {
    await half(BASE_YAML + 'eval:\n  questions: q.json\n', 'eval.thresholds');
  });
  it('9 serve.remote 缺 token_env 或 project_scope', async () => {
    await half(BASE_YAML + 'serve:\n  remote: {token_env: T}\n', 'serve.remote.project_scope');
  });
  it('10 scope.kind=fixed 缺 value;path_segment 缺 index', async () => {
    await half(
      patch('    format: markdown\n', '    format: markdown\n    scope: {kind: fixed}\n'),
      'scope.value',
    );
    await half(
      patch('    format: markdown\n', '    format: markdown\n    scope: {kind: path_segment}\n'),
      'scope.index',
    );
  });
  it('lost_ack 缺字段 -> E_CONFIG_HALF', async () => {
    await half(BASE_YAML + 'lost_ack:\n  - {fact_id: f1}\n', 'lost_ack[0]');
  });
});

describe('路径规则进入配置校验(退出码 2 / 3)', () => {
  it('E_PATH_OVERLAP:data_dir 与 sources root 互相包含;storage.local.root 位于 root 内(X8)', async () => {
    const e = cfgEnv();
    expect(
      (
        await codeOf(
          e.validate(
            patch('data_dir: /home/u/.kw/demo', 'data_dir: /repo/examples/synthetic/data'),
          ),
        )
      ).code,
    ).toBe('E_PATH_OVERLAP');
    const y = BASE_YAML + 'storage:\n  local:\n    root: /repo/examples/synthetic/store\n';
    expect((await codeOf(e.validate(y))).code).toBe('E_PATH_OVERLAP');
    expect(exitCodeOf('E_PATH_OVERLAP')).toBe(2);
  });
  it('E_PATH_IN_TOOL_REPO:data_dir 位于工具仓库树内(无豁免,即使 allow_inside_git)', async () => {
    const e = cfgEnv();
    const y = patch(
      'data_dir: /home/u/.kw/demo',
      'data_dir: /repo/out/data\n  allow_inside_git: true',
    );
    const r = await codeOf(e.validate(y));
    expect(r.code).toBe('E_PATH_IN_TOOL_REPO');
    expect(exitCodeOf('E_PATH_IN_TOOL_REPO')).toBe(3);
  });
  it('E_PATH_IN_GIT_TREE:data_dir 位于任意 git 工作树内;allow_inside_git 放行', async () => {
    const e = cfgEnv();
    e.mem.mkdirp('/work/proj/.git');
    const y = patch('data_dir: /home/u/.kw/demo', 'data_dir: /work/proj/data');
    expect((await codeOf(e.validate(y))).code).toBe('E_PATH_IN_GIT_TREE');
    await expect(
      e.validate(
        patch('data_dir: /home/u/.kw/demo', 'data_dir: /work/proj/data\n  allow_inside_git: true'),
      ),
    ).resolves.toBeTruthy();
  });
});

describe('第 1 块策略规则(退出码 3)', () => {
  it('T0.3 corpus: real + 完整 fake 审批 -> E_CORPUS_REAL_UNAVAILABLE;缺省 corpus 同样拒绝', async () => {
    const e = cfgEnv();
    const approval = `
  approvals:
    - id: a1
      purpose: extract
      adapter: fake
      endpoint: "none:"
      account: acct
      categories: [docs]
      expires_at: "2026-12-01T00:00:00Z"
      approved_by: someone
      approved_on: "2026-05-30"`;
    const real = patch('corpus: fixture', 'corpus: real').replace(
      'allow_categories: [docs]',
      `allow_categories: [docs]${approval}`,
    );
    const r = await codeOf(e.validate(real));
    expect(r.code).toBe('E_CORPUS_REAL_UNAVAILABLE');
    expect(exitCodeOf(r.code as KwErrorCode)).toBe(3);
    const dflt = patch('  corpus: fixture\n', '');
    expect((await codeOf(e.validate(dflt))).code).toBe('E_CORPUS_REAL_UNAVAILABLE');
  });
  it('T0.3 fixture 但 fake.script 在 fixture root 之外 -> E_FIXTURE_CONDITION', async () => {
    const e = cfgEnv();
    e.mem.writeFile('/data/corpus/script.json', '{}');
    const y = patch(
      'script: /repo/examples/synthetic/fake-script.json',
      'script: /data/corpus/script.json',
    );
    const r = await codeOf(e.validate(y));
    expect(r.code).toBe('E_FIXTURE_CONDITION');
    expect(r.detail['reason']).toBe('script_outside_fixture_roots');
  });
  it('X1:缺 .kw-fixture 标记 / 标记内容不对 / root 不在工具仓库树内 -> E_FIXTURE_CONDITION', async () => {
    const e = cfgEnv();
    e.mem.removeTree('/repo/examples/synthetic/.kw-fixture');
    expect((await codeOf(e.validate(BASE_YAML))).detail['reason']).toBe('marker_missing');
    e.mem.writeFile('/repo/examples/synthetic/.kw-fixture', 'wrong\n');
    expect((await codeOf(e.validate(BASE_YAML))).detail['reason']).toBe('marker_missing');
    const e2 = cfgEnv();
    e2.mem.writeFile('/data/corpus/.kw-fixture', 'synthetic\n');
    e2.mem.writeFile('/data/corpus/s.json', '{}');
    const y = patch('root: /repo/examples/synthetic', 'root: /data/corpus').replace(
      '/repo/examples/synthetic/fake-script.json',
      '/data/corpus/s.json',
    );
    expect((await codeOf(e2.validate(y))).detail['reason']).toBe('root_outside_tool_repo');
  });
  it('X1:标记与脚本是外链 -> E_FIXTURE_CONDITION 且外部对象未被读取', async () => {
    const e = cfgEnv();
    e.mem.writeFile('/data/corpus/real-script.json', '{"x":1}');
    e.mem.removeTree('/repo/examples/synthetic/fake-script.json');
    e.mem.symlink('/data/corpus/real-script.json', '/repo/examples/synthetic/fake-script.json');
    const r = await codeOf(e.validate(BASE_YAML));
    expect(r.code).toBe('E_FIXTURE_CONDITION');
    expect(e.rec.touching('/data/corpus').filter((x) => x.op === 'open')).toEqual([]);
    // 标记是外链
    const e2 = cfgEnv();
    e2.mem.writeFile('/data/corpus/marker', 'synthetic\n');
    e2.mem.removeTree('/repo/examples/synthetic/.kw-fixture');
    e2.mem.symlink('/data/corpus/marker', '/repo/examples/synthetic/.kw-fixture');
    expect((await codeOf(e2.validate(BASE_YAML))).code).toBe('E_FIXTURE_CONDITION');
    expect(e2.rec.touching('/data/corpus').filter((x) => x.op === 'open')).toEqual([]);
  });
  it('X1:fake.script 的父目录是外链 -> E_FIXTURE_CONDITION,外部未被读取', async () => {
    const e = cfgEnv();
    e.mem.writeFile('/data/corpus/sub/s.json', '{}');
    e.mem.symlink('/data/corpus/sub', '/repo/examples/synthetic/linked');
    const y = patch(
      'script: /repo/examples/synthetic/fake-script.json',
      'script: /repo/examples/synthetic/linked/s.json',
    );
    expect((await codeOf(e.validate(y))).code).toBe('E_FIXTURE_CONDITION');
    expect(e.rec.touching('/data/corpus').filter((x) => x.op === 'open')).toEqual([]);
  });
  it('X1:没有 fake 脚本配置 -> E_FIXTURE_CONDITION / no_fake_script(而不是解引用空值崩溃)', async () => {
    const e = cfgEnv();
    const r = await codeOf(checkFixtureConditions(e.rec, [], undefined, '/repo'));
    expect(r.code).toBe('E_FIXTURE_CONDITION');
    expect(r.detail['reason']).toBe('no_fake_script');
  });
  it('X1:源根按路径组件判断是否在工具仓库内(/repo2 不是 /repo 的子树)', async () => {
    const e = cfgEnv();
    e.mem.writeFile('/repo2/syn/.kw-fixture', 'synthetic\n');
    e.mem.writeFile('/repo2/syn/s.json', '{}');
    const src = [
      { root: '/repo2/syn', rootIdentity: e.mem.identity('/repo2/syn', true) },
    ] as unknown as ValidatedSource[];
    const r = await codeOf(
      checkFixtureConditions(e.rec, src, { script: '/repo2/syn/s.json' }, '/repo'),
    );
    expect(r.code).toBe('E_FIXTURE_CONDITION');
    expect(r.detail['reason']).toBe('root_outside_tool_repo');
  });
  it('X1:脚本路径按组件判断是否在源根内(synthetic-other 不在 synthetic 内),judge_script 同样', async () => {
    const e = cfgEnv();
    e.mem.writeFile('/repo/examples/synthetic-other/x.json', '{}');
    // 若按字符串前缀(无分隔符)误判为根内,会截成 other/x.json 去读这个文件
    e.mem.writeFile('/repo/examples/synthetic/other/x.json', '{}');
    const script = 'script: /repo/examples/synthetic/fake-script.json';
    const r1 = await codeOf(
      e.validate(patch(script, 'script: /repo/examples/synthetic-other/x.json')),
    );
    expect(r1.code).toBe('E_FIXTURE_CONDITION');
    expect(r1.detail['reason']).toBe('script_outside_fixture_roots');
    const r2 = await codeOf(
      e.validate(
        patch(script, `${script}\n    judge_script: /repo/examples/synthetic-other/x.json`),
      ),
    );
    expect(r2.code).toBe('E_FIXTURE_CONDITION');
    expect(r2.detail['reason']).toBe('script_outside_fixture_roots');
  });
  it('X1:judge_script 与 script 一样受检:根外 / 不是 JSON / 不是对象都拒', async () => {
    const script = 'script: /repo/examples/synthetic/fake-script.json';
    const withJudge = (path: string): string =>
      patch(script, `${script}\n    judge_script: ${path}`);
    const e = cfgEnv();
    e.mem.writeFile('/data/corpus/j.json', '{}');
    const outside = await codeOf(e.validate(withJudge('/data/corpus/j.json')));
    expect(outside.code).toBe('E_FIXTURE_CONDITION');
    expect(outside.detail['reason']).toBe('script_outside_fixture_roots');
    e.mem.writeFile('/repo/examples/synthetic/bad.json', 'not json');
    const bad = await codeOf(e.validate(withJudge('/repo/examples/synthetic/bad.json')));
    expect(bad.code).toBe('E_FIXTURE_CONDITION');
    expect(bad.detail['reason']).toBe('script_not_json');
    for (const body of ['5', 'null', '"text"']) {
      e.mem.writeFile('/repo/examples/synthetic/scalar.json', body);
      const asJudge = await codeOf(e.validate(withJudge('/repo/examples/synthetic/scalar.json')));
      expect(asJudge.code, body).toBe('E_FIXTURE_CONDITION');
      expect(asJudge.detail['reason'], body).toBe('script_not_object');
      const asScript = await codeOf(
        e.validate(patch(script, 'script: /repo/examples/synthetic/scalar.json')),
      );
      expect(asScript.code, body).toBe('E_FIXTURE_CONDITION');
      expect(asScript.detail['reason'], body).toBe('script_not_object');
    }
  });
  it('适配器第 1 块不可用 -> E_ADAPTER_UNAVAILABLE;claude-cli + real -> E_ADAPTER_EXPERIMENTAL', async () => {
    const e = cfgEnv();
    const gw = patch(
      'adapter: fake\n  fake:\n    script: /repo/examples/synthetic/fake-script.json',
      'adapter: gateway\n  endpoint_env: E\n  api_key_env: K\n  models: {extract: a, verify: b, curate: c}',
    );
    // KW2 裁定 2:gateway 现为可运行适配器,缺 model.account 是一半配置(原期望 E_ADAPTER_UNAVAILABLE 由裁定 1/2 订正);
    // 「适配器不可用」的见证换成claude-cli(恒实验,见 kw2-config.test.ts)。
    expect((await codeOf(e.validate(gw))).code).toBe('E_CONFIG_HALF');
    const cli = patch('corpus: fixture', 'corpus: real').replace(
      'adapter: fake\n  fake:\n    script: /repo/examples/synthetic/fake-script.json',
      'adapter: claude-cli\n  endpoint_env: E\n  api_key_env: K\n  models: {extract: a, verify: b, curate: c}',
    );
    expect((await codeOf(e.validate(cli))).code).toBe('E_ADAPTER_EXPERIMENTAL');
  });
  // 6b3 开门:原断言「cloudflare -> E_BACKEND_UNAVAILABLE」改为对仍不放行的情形(收窄的 X5 集合)断言;生产集合下
  // cloudflare 通过且结果带 backend: cloudflare
  it('X5(KW6 6a4 / 6b3 开门订正):ssh 与 cloudflare 通过且结果带配置的后端;收窄集合外的 cloudflare -> E_BACKEND_UNAVAILABLE', async () => {
    const e = cfgEnv();
    const cf = BASE_YAML + CLOUDFLARE_STORAGE;
    expect(await codeOf(cfgEnv({ x5Backends: ['local', 'ssh'] }).validate(cf))).toEqual({
      code: 'E_BACKEND_UNAVAILABLE',
      detail: { backend: 'cloudflare' },
    });
    const rc = await settled(e.validate(cf));
    assert(rc.ok, JSON.stringify(rc));
    expect(rc.value.storage.backend).toBe('cloudflare');
    expect(rc.value.storage.cloudflare).toMatchObject({
      account_id_env: 'KW_CF_ACCOUNT',
      bucket: 'b',
      approval_id: 'a1',
    });
    const r = await settled(
      e.validate(
        BASE_YAML + 'storage:\n  backend: ssh\n  ssh: {host: h, dir: /d, approval_id: a1}\n',
      ),
    );
    assert(r.ok, JSON.stringify(r));
    const c = r.value;
    // M-WIRE-X5-CARRIED:结果里的后端是配置写的 ssh,不是硬写的 local
    expect(c.storage.backend).toBe('ssh');
    expect(c.storage.ssh).toEqual({ host: 'h', dir: '/d', approval_id: 'a1' });
    expect((await e.validate(BASE_YAML)).storage.backend).toBe('local');
  });
  it('M-WIRE-X5:X5 的放行集合等于开门表(OPEN_BACKENDS);两处分开写,这里钉住一致', async () => {
    const e = cfgEnv();
    const yamlOf: Record<string, string> = {
      local: BASE_YAML,
      ssh: BASE_YAML + 'storage:\n  backend: ssh\n  ssh: {host: h, dir: /d, approval_id: a1}\n',
      cloudflare: BASE_YAML + CLOUDFLARE_STORAGE,
    };
    const passed: string[] = [];
    for (const b of ['local', 'ssh', 'cloudflare']) {
      const r = await codeOf(e.validate(yamlOf[b] as string));
      if (r.code === 'NO_ERROR') passed.push(b);
      else expect(r.code, b).toBe('E_BACKEND_UNAVAILABLE');
    }
    expect(passed).toEqual([...OPEN_BACKENDS]);
    expect([...X5_BACKENDS]).toEqual([...OPEN_BACKENDS]);
  });
  it('X5 的测试缝只能收窄:收窄到 local -> ssh 也拒;空集 -> local 也拒;不传 -> 生产集合', async () => {
    const ssh =
      BASE_YAML + 'storage:\n  backend: ssh\n  ssh: {host: h, dir: /d, approval_id: a1}\n';
    const narrowed = cfgEnv({ x5Backends: ['local'] });
    expect((await codeOf(narrowed.validate(ssh))).code).toBe('E_BACKEND_UNAVAILABLE');
    expect((await codeOf(narrowed.validate(BASE_YAML))).code).toBe('NO_ERROR');
    expect((await codeOf(cfgEnv({ x5Backends: [] }).validate(BASE_YAML))).code).toBe(
      'E_BACKEND_UNAVAILABLE',
    );
    expect((await codeOf(cfgEnv().validate(ssh))).code).toBe('NO_ERROR');
  });
  describe('审批 endpoint 的存放形状(KW6 6a4,§20.9)', () => {
    const SCHEME = ['ssh', '//'].join(':');
    const withApproval = (purpose: string, endpoint: string): string =>
      patch(
        'allow_categories: [docs]',
        [
          'allow_categories: [docs]',
          '  approvals:',
          '    - id: a1',
          `      purpose: ${purpose}`,
          '      adapter: ssh',
          `      endpoint: "${endpoint}"`,
          '      account: kwpub',
          '      categories: [docs]',
          '      expires_at: "2026-07-01T00:00:00Z"',
          '      approved_by: owner',
          '      approved_on: "2026-05-01"',
        ].join('\n'),
      );
    const SSH_EP = `${SCHEME}store.example.invalid:2222/srv/kw/demo`;
    it('purpose: storage + ssh 目的地 -> 通过,endpoint 原样登记', async () => {
      const r = await settled(cfgEnv().validate(withApproval('storage', SSH_EP)));
      assert(r.ok, JSON.stringify(r));
      const c = r.value;
      expect(c.egress.approvals.map((a) => [a.purpose, a.endpoint])).toEqual([['storage', SSH_EP]]);
    });
    it.each(['extract', 'verify', 'curate', 'answer', 'export'])(
      'M-WIRE-APPROVAL-STORAGE-SHAPE:purpose: %s + ssh 目的地 -> E_CONFIG{bad_origin}',
      async (purpose) => {
        const r = await codeOf(cfgEnv().validate(withApproval(purpose, SSH_EP)));
        expect(r).toMatchObject({ code: 'E_CONFIG', detail: { reason: 'bad_origin' } });
      },
    );
    it.each([
      `${SCHEME}-bad.example.invalid:22/srv/kw/demo`,
      `${SCHEME}store.example.invalid:22/srv/../kw`,
      `${SCHEME}store.example.invalid:0/srv/kw`,
      `${SCHEME}store.example.invalid:22`,
    ])('purpose: storage + 不合形状的 ssh 目的地 %s -> E_CONFIG{bad_origin}', async (ep) => {
      const r = await codeOf(cfgEnv().validate(withApproval('storage', ep)));
      expect(r).toMatchObject({ code: 'E_CONFIG', detail: { reason: 'bad_origin' } });
    });
  });
  it('X3(第 2 块起生效的判定函数):real 缺覆盖审批 -> E_APPROVAL_MISSING,有覆盖通过', async () => {
    const e = cfgEnv();
    const c = await e.validate(BASE_YAML);
    const NOW = new Date('2026-06-01T00:00:00Z');
    expect(() => requireRealApprovals(c, NOW, 'acct', 'none:')).toThrow(KwError);
    const ap = (purpose: 'extract' | 'verify'): (typeof c.egress.approvals)[number] => ({
      id: purpose,
      purpose,
      adapter: 'fake',
      endpoint: 'none:',
      account: 'acct',
      categories: ['docs'],
      expires_at: '2026-12-01T00:00:00Z',
      approved_by: 'x',
      approved_on: '2026-05-01',
    });
    c.egress.approvals = [ap('extract')];
    expect(() => requireRealApprovals(c, NOW, 'acct', 'none:')).toThrow(KwError);
    c.egress.approvals = [ap('extract'), ap('verify')];
    expect(() => requireRealApprovals(c, NOW, 'acct', 'none:')).not.toThrow();
  });
  it('X3 错误码跟随 checkApproval:无任何审批 -> E_APPROVAL_MISSING;有审批但目的地不符 -> E_APPROVAL_DESTINATION', async () => {
    const e = cfgEnv();
    const c = await e.validate(BASE_YAML);
    const NOW = new Date('2026-06-01T00:00:00Z');
    const codeOfCall = (): string => {
      try {
        requireRealApprovals(c, NOW, 'acct', 'none:');
      } catch (err) {
        if (err instanceof KwError) return err.code;
        throw err;
      }
      return 'NO_ERROR';
    };
    c.egress.approvals = [];
    expect(codeOfCall()).toBe('E_APPROVAL_MISSING');
    c.egress.approvals = [
      {
        id: 'x',
        purpose: 'extract',
        adapter: 'fake',
        endpoint: 'none:',
        account: 'other-account',
        categories: ['docs'],
        expires_at: '2026-12-01T00:00:00Z',
        approved_by: 'x',
        approved_on: '2026-05-01',
      },
    ];
    expect(codeOfCall()).toBe('E_APPROVAL_DESTINATION');
  });
});

describe('退出码映射表', () => {
  it('码表是封闭的:每个码都有 1..8 的退出码', () => {
    for (const [code, exit] of Object.entries(EXIT_CODE_OF)) {
      expect(code.startsWith('E_')).toBe(true);
      expect(exit).toBeGreaterThanOrEqual(1);
      expect(exit).toBeLessThanOrEqual(8);
    }
  });
  it.each([
    ['E_CONFIG', 2],
    ['E_CONFIG_HALF', 2],
    ['E_CONFIG_SECRET_LITERAL', 2],
    ['E_CONFIG_YAML_FEATURE', 2],
    ['E_CONFIG_SYMLINK', 2],
    ['E_SOURCE_OVERLAP', 2],
    ['E_PATH_OVERLAP', 2],
    ['E_CORPUS_REAL_UNAVAILABLE', 3],
    ['E_FIXTURE_CONDITION', 3],
    ['E_APPROVAL_MISSING', 3],
    ['E_APPROVAL_DESTINATION', 3],
    ['E_PATH_IN_TOOL_REPO', 3],
    ['E_PATH_IN_GIT_TREE', 3],
    ['E_PATH_PERMS', 3],
    ['E_PATH_LEAF', 3],
    ['E_ADAPTER_UNAVAILABLE', 3],
    ['E_ADAPTER_CREDENTIAL', 3],
    ['E_EVAL_JUDGE_PAIRS', 3],
    ['E_EVAL_FREEZE', 3],
    ['E_EVAL_ARMS', 3],
    ['E_EVAL_BUDGET', 4],
    ['E_EVAL_JUDGE_FAIL', 5],
    ['E_BACKEND_UNAVAILABLE', 3],
    ['E_BACKEND_PROTO', 3],
    ['E_SETUP_STEP', 3],
    ['E_SNAPSHOT_UNSEALED', 6],
    ['E_SNAPSHOT_MISMATCH', 6],
    ['E_SNAPSHOT_EXTRA_FILE', 6],
    ['E_SNAPSHOT_MISSING_FILE', 6],
    ['E_RACE', 6],
    ['E_SCAN_FAILED', 6],
    ['E_STORE_CORRUPT', 7],
    ['E_COMMIT_UNKNOWN', 7],
    ['E_BUILD_LOCKED', 8],
    ['E_LEDGER_CORRUPT', 4],
  ] as const)('%s -> %i', (code, exit) => {
    expect(exitCodeOf(code)).toBe(exit);
    expect(new KwError(code).exitCode).toBe(exit);
  });
});
