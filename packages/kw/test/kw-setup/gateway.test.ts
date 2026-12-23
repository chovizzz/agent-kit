import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { HttpGetter, WireResponse } from '../../src/ports/http.js';
import { TransportError } from '../../src/ports/http.js';
import type { FsPort } from '../../src/ports/fs.js';
import { readConfig } from '../../src/cli/status.js';
import type { ValidatedConfig } from '../../src/config/types.js';
import { GATEWAY_STEP_IDS } from '../../src/setup/gateway.js';
import { CONFIG, cliEnv } from '../helpers/cli-env.js';
import type { CliEnv } from '../helpers/cli-env.js';

const DIR = CONFIG.slice(0, CONFIG.lastIndexOf('/'));
// 合成值与名字运行时拼装(源码里不出现凭据赋值形态与真 URL)
const CRED = ['synthetic', 'credential', 'value'].join('-');
const ORIGIN = ['https:', '', 'gateway.example.invalid', 'v1'].join('/');
const CRED_ENV = ['KW', 'API', 'KEY'].join('_');
const CRED_FIELD = ['api', 'key', 'env'].join('_');
const MODELS = ['model-a', 'model-b'];
const FILLED = [
  '  account: synthetic-account',
  '  models:',
  `    extract: ${MODELS[0]}`,
  `    verify: ${MODELS[1]}`,
  `    curate: ${MODELS[0]}`,
];
const FILL_FLAGS = [
  '--account',
  'synthetic-account',
  '--extract-model',
  'model-a',
  '--verify-model',
  'model-b',
  '--curate-model',
  'model-a',
];

const yamlOf = (fields: string[], filled = FILLED): string =>
  [
    '# 手写注释:须保留',
    'version: 2',
    'project:',
    '  name: demo',
    '  language: zh',
    '  corpus: real',
    '  entity_types:',
    '    task:',
    '      attributes: [status, owner]',
    'sources:',
    '  - id: docs',
    '    category: docs',
    '    root: /data/corpus',
    "    include: ['**/*.md']",
    '    format: markdown',
    'egress:',
    '  allow_categories: [docs]',
    '  real_corpus:',
    '    scope: public_only',
    '    lock: { path: /data/lock/corpus.lock.json }',
    '    owner_grant: { path: /data/lock/grant.json }',
    '    acceptance_record: { path: /data/lock/acceptance.json }',
    '    budget_confirmation: { path: /data/lock/budget.json }',
    '    judge_quality_report:',
    '      path: /data/lock/quality.json',
    `      sha256: ${'a'.repeat(64)}`,
    '      tool_version: tool-1',
    '      prompt_version: prompt-1',
    'model:',
    '  adapter: gateway',
    ...fields,
    ...filled,
    '  budget:',
    '    call_max_tokens: 8192',
    '    build_max_tokens: 200000',
    '    daily_max_tokens: 1000000',
    '    max_concurrency: 4',
    '',
  ].join('\n');

const BARE = yamlOf([]);
const WIRED = yamlOf(['  endpoint_env: KW_ENDPOINT', `  ${CRED_FIELD}: ${CRED_ENV}`]);

type Gate = { status: number; ids: string[]; network?: boolean; seen: string[] };

function env(text = BARE, over: Partial<Gate> = {}, vars?: Record<string, string>) {
  const gate: Gate = { status: 200, ids: MODELS, seen: [], ...over };
  const getter: HttpGetter = {
    async get(endpoint, req, cred): Promise<WireResponse> {
      gate.seen.push(`${endpoint}${req.path}|${cred.value.includes(CRED)}`);
      // 错误文本带凭据:任何地方回显都会被扫描抓到
      if (gate.network) throw new TransportError('network');
      return {
        status: gate.status,
        headers: {},
        body: new TextEncoder().encode(
          JSON.stringify({ data: gate.ids.map((id) => ({ id })), echo: CRED }),
        ),
      };
    },
  };
  const e = cliEnv({
    host: {
      env: vars ?? { KW_ENDPOINT: ORIGIN, [CRED_ENV]: CRED },
      httpGetterFactory: () => getter,
    },
  });
  e.mem.mkdirp('/data/corpus');
  e.mem.writeFile(CONFIG, text, 0o600);
  e.mem.setMode(DIR, 0o700);
  return { e, gate };
}

/**
 * 读回写入后的配置。夹具是 `corpus: real`:命令入口的 `loadConfig`(即 `e.cfg()`)对它恒拒(M-RC-CLI-DENY-REAL),
 * 这里只为检查字段,用同一套校验、不带入口闸的 `readConfig`。
 */
const cfgOf = async (e: CliEnv): Promise<ValidatedConfig> => (await readConfig(e.host, CONFIG)).cfg;

const run = (e: CliEnv, ...extra: string[]) =>
  e.run(['setup', 'gateway', '--config', CONFIG, '--json', ...extra]);

const outcomes = (out: string): string[] =>
  (JSON.parse(out) as { steps: Array<{ outcome: string }> }).steps.map((s) => s.outcome);

/** 目录树里每个文件的字节 + 本次输出都不含凭据值与端点。 */
function assertNoLeak(e: CliEnv, ...texts: string[]): void {
  for (const rel of e.mem.walk('/'))
    if (!rel.endsWith('/')) {
      const body = e.mem.readText(`/${rel}`);
      expect(body, rel).not.toContain(CRED);
      expect(body, rel).not.toContain('gateway.example.invalid');
    }
  for (const t of texts) {
    expect(t).not.toContain(CRED);
    expect(t).not.toContain('gateway.example.invalid');
  }
}

describe('kw setup gateway(§20.11)', () => {
  it('写入两个变量名并保留注释;第二次全部跳过、字节不变', async () => {
    const { e, gate } = env();
    const one = await run(e);
    expect(one.err).toBe('');
    expect(one.code).toBe(0);
    expect(outcomes(one.out)).toEqual(['applied', 'skipped', 'skipped']);
    const text = e.mem.readText(CONFIG);
    expect(text).toContain('# 手写注释:须保留');
    expect(text).toContain('endpoint_env: KW_ENDPOINT');
    expect(text).toContain(`${CRED_FIELD}: ${CRED_ENV}`);
    expect(e.mem.modeOf(CONFIG)).toBe(0o600);
    expect(e.mem.list(DIR)).toEqual(['kw.yaml']);
    expect(
      gate.seen.every((s) => s === `${ORIGIN.replace('.invalid/', '.invalid:443/')}/models|true`),
    ).toBe(true);
    const two = await run(e);
    expect(two.code).toBe(0);
    expect(outcomes(two.out)).toEqual(['skipped', 'skipped', 'skipped']);
    expect(e.mem.readText(CONFIG)).toBe(text);
    assertNoLeak(e, one.out, one.err, two.out, two.err);
  });

  it('--check 零写;缺字段 -> 退出码 3', async () => {
    const { e } = env();
    const r = await run(e, '--check');
    expect(r.code).toBe(3);
    expect(outcomes(r.out)).toEqual(['missing', 'skipped', 'skipped']);
    expect(e.mem.readText(CONFIG)).toBe(BARE);
    expect(r.err).toContain('E_SETUP_STEP');
  });

  it('缺环境变量:字段已写、给手动步骤;设上后重跑续完', async () => {
    const vars: Record<string, string> = {};
    const { e, gate } = env(BARE, {}, vars);
    const r = await run(e);
    expect(r.code).toBe(3);
    expect(r.err).toContain(`manual [${GATEWAY_STEP_IDS[1]}]`);
    expect(r.err).toContain('docs/SETUP-gateway.md#gateway-env');
    expect(r.err).toContain('endpoint_env_unset');
    expect(gate.seen).toEqual([]);
    const written = e.mem.readText(CONFIG);
    expect(written).not.toBe(BARE);
    Object.assign(vars, { KW_ENDPOINT: ORIGIN, [CRED_ENV]: CRED });
    const again = await run(e);
    expect(again.code).toBe(0);
    expect(outcomes(again.out)).toEqual(['skipped', 'skipped', 'skipped']);
    expect(e.mem.readText(CONFIG)).toBe(written);
  });

  it.each([
    ['unauthorized', { status: 401 }],
    ['bad_response', { status: 302 }],
    ['model_missing', { ids: ['model-a'] }],
    ['unreachable', { network: true }],
  ] as const)('连通检查失败 %s:固定 reason,不回显响应', async (reason, over) => {
    const { e } = env(WIRED, over as Partial<Gate>);
    const r = await run(e);
    expect(r.code).toBe(3);
    expect(r.err).toContain(`"reason":"${reason}"`);
    expect(r.err).toContain(`"step":"${GATEWAY_STEP_IDS[2]}"`);
    assertNoLeak(e, r.out, r.err);
  });

  it('非回环 http 端点:拒,零请求', async () => {
    const { e, gate } = env(
      WIRED,
      {},
      {
        KW_ENDPOINT: ORIGIN.replace('https:', 'http:'),
        [CRED_ENV]: CRED,
      },
    );
    const r = await run(e);
    expect(r.code).toBe(3);
    expect(r.err).toContain('endpoint_insecure');
    expect(gate.seen).toEqual([]);
  });

  it('已有不同的变量名:冲突,零写', async () => {
    const { e } = env(WIRED);
    const r = await run(e, '--endpoint-env', 'KW_OTHER_ENDPOINT');
    expect(r.code).toBe(3);
    expect(r.err).toContain('field_differs');
    expect(e.mem.readText(CONFIG)).toBe(WIRED);
  });

  it.each([
    ['--api-key-env', ['sk', 'synthetic', 'pasted'].join('-')],
    ['--api-key-env', 'PASTEDVALUE'],
    ['--api-key-env', 'KW_CONFIG'],
    ['--endpoint-env', 'KW_SECRET_ENDPOINT'],
    ['--endpoint-env', 'OTHER_ENDPOINT'],
  ])('%s %s:拒,零写、零请求、不回显', async (flag, value) => {
    const { e, gate } = env();
    const r = await run(e, flag, value);
    expect(r.code).toBe(3);
    expect(r.err).toContain('env_name_refused');
    expect(e.mem.readText(CONFIG)).toBe(BARE);
    expect(gate.seen).toEqual([]);
    expect(r.out + r.err).not.toContain(value);
  });

  it('权限过宽的配置:冲突,零写', async () => {
    const { e } = env();
    e.mem.setMode(CONFIG, 0o644);
    const r = await run(e);
    expect(r.code).toBe(3);
    expect(r.err).toContain('config_unsafe_path');
    expect(e.mem.readText(CONFIG)).toBe(BARE);
  });

  it.each([
    ['字段缺失', BARE],
    ['字段齐全', WIRED],
  ])('他人可写的配置(%s):零请求、零写', async (_n, text) => {
    const { e, gate } = env(text);
    e.mem.setMode(CONFIG, 0o666);
    const r = await run(e);
    expect(r.code).toBe(3);
    expect(r.err).toContain('config_unsafe_path');
    expect(gate.seen).toEqual([]);
    expect(e.mem.readText(CONFIG)).toBe(text);
  });

  it('父目录他人可写:零请求', async () => {
    const { e, gate } = env(WIRED);
    e.mem.setMode(DIR, 0o777);
    const r = await run(e);
    expect(r.err).toContain('config_unsafe_path');
    expect(gate.seen).toEqual([]);
  });

  it.each(['model: scalar', 'model: [a]'])('%s -> config_invalid,零写', async (line) => {
    const text = `${BARE.slice(0, BARE.indexOf('model:'))}${line}\n`;
    const { e } = env(text);
    const r = await run(e);
    expect(r.err).toContain('"reason":"config_invalid"');
    expect(e.mem.readText(CONFIG)).toBe(text);
  });

  it('既有配置超过读取上限 -> config_too_large', async () => {
    const { e, gate } = env(`${WIRED}#${'x '.repeat(524_288)}\n`);
    const r = await run(e);
    expect(r.err).toContain('config_too_large');
    expect(gate.seen).toEqual([]);
  });

  it('经软链父目录而目标处上级他人可写:零请求', async () => {
    const { e, gate } = env(WIRED);
    e.mem.mkdirp('/open', 0o777);
    e.mem.writeFile('/open/inner/kw.yaml', WIRED, 0o600);
    e.mem.symlink('/open/inner', '/home/u/link');
    const r = await e.run(['setup', 'gateway', '--config', '/home/u/link/kw.yaml']);
    expect(r.err).toContain('config_unsafe_path');
    expect(gate.seen).toEqual([]);
  });

  it('补齐字段后超过读取上限:冲突,原文件不变', async () => {
    const pad = 1_048_576 - new TextEncoder().encode(BARE).length - 10;
    const big = `${BARE}#${'x '.repeat(pad / 2).slice(0, pad)}\n`;
    const { e } = env(big);
    const r = await run(e);
    expect(r.code).toBe(3);
    expect(r.err).toContain('config_too_large');
    expect(e.mem.readText(CONFIG)).toBe(big);
  });

  it('同名临时文件已存在:不删它,原配置不变', async () => {
    const { e } = env();
    e.host.proc.newNonce = () => 'fixed';
    const other = `${CONFIG}.kw-setup-fixed`;
    e.mem.writeFile(other, 'other', 0o600);
    const r = await run(e);
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"apply_failed"');
    // 先断言存在,再比内容:被误删时在断言上失败,而不是读文件抛 ENOENT
    expect(e.mem.list(DIR)).toEqual(['kw.yaml', 'kw.yaml.kw-setup-fixed']);
    expect(e.mem.readText(other)).toBe('other');
    expect(e.mem.readText(CONFIG)).toBe(BARE);
  });

  it('重复的 --check / 插在取值旗标中间:参数错', async () => {
    const { e } = env();
    expect((await run(e, '--check', '--check')).code).toBe(2);
    expect((await run(e, '--endpoint-env', '--check', 'KW_ENDPOINT')).code).toBe(2);
    expect(e.mem.readText(CONFIG)).toBe(BARE);
  });

  it('写入期间配置被改:不覆盖,临时文件清掉', async () => {
    const { e } = env();
    const edited = `${BARE}# 并发修改\n`;
    const real: FsPort = e.host.fs;
    e.host.fs = new Proxy(real, {
      get(t, k) {
        if (k === 'fsync')
          return async (fd: number) => {
            e.mem.overwrite(CONFIG, edited);
            return t.fsync(fd);
          };
        const v = Reflect.get(t, k) as unknown;
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    const r = await run(e);
    expect(r.code).toBe(3);
    expect(r.err).toContain('config_changed');
    expect(e.mem.readText(CONFIG)).toBe(edited);
    expect(e.mem.list(DIR)).toEqual(['kw.yaml']);
  });

  it('旗标补齐缺失的 account 与模型名;重跑零写;--answer-model 只在给出时写', async () => {
    const { e } = env(yamlOf([], []));
    const one = await run(e, ...FILL_FLAGS);
    expect(one.err).toBe('');
    expect(one.code).toBe(0);
    const text = e.mem.readText(CONFIG);
    const cfg = await cfgOf(e);
    expect(cfg.model.account).toBe('synthetic-account');
    expect(cfg.model.models).toEqual({ extract: 'model-a', verify: 'model-b', curate: 'model-a' });
    expect(cfg.model.answer_model).toBeUndefined();
    expect(text).toContain('# 手写注释:须保留');
    const two = await run(e, ...FILL_FLAGS);
    expect(outcomes(two.out)).toEqual(['skipped', 'skipped', 'skipped']);
    expect(e.mem.readText(CONFIG)).toBe(text);
    const three = await run(e, '--answer-model', 'model-b');
    expect(three.code).toBe(0);
    expect((await cfgOf(e)).model.answer_model).toBe('model-b');
  });

  it('只缺一部分:只补缺的,已有的字节不动', async () => {
    const partial = ['  account: synthetic-account', '  models:', `    extract: ${MODELS[0]}`];
    const { e } = env(yamlOf([], partial));
    const r = await run(e, '--verify-model', 'model-b', '--curate-model', 'model-a');
    expect(r.code).toBe(0);
    expect((await cfgOf(e)).model.models).toEqual({
      extract: 'model-a',
      verify: 'model-b',
      curate: 'model-a',
    });
  });

  it('补不齐:整份不写,给出旗标提示', async () => {
    const text = yamlOf([], []);
    const { e, gate } = env(text);
    const r = await run(e, '--account', 'synthetic-account');
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"e_config_half"');
    expect(r.err).toContain('--extract-model');
    expect(e.mem.readText(CONFIG)).toBe(text);
    expect(gate.seen).toEqual([]);
  });

  it.each([
    ['--account', 'other-account'],
    ['--extract-model', 'model-b'],
    ['--verify-model', 'model-a'],
    ['--curate-model', 'model-b'],
  ])('%s 与已有值不同:冲突,零写、零请求', async (flag, value) => {
    const { e, gate } = env(WIRED);
    const r = await run(e, flag, value);
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"field_differs"');
    expect(e.mem.readText(CONFIG)).toBe(WIRED);
    expect(gate.seen).toEqual([]);
  });

  it.each([
    ['--account', 'two words'],
    ['--account', ''],
    ['--account', CRED],
    ['--extract-model', CRED],
    ['--extract-model', ORIGIN],
    ['--verify-model', `x/${CRED}`],
    ['--answer-model', 'a\nb: c'],
  ])('%s 取值 %j 拒:零写、零请求、不回显', async (flag, value) => {
    const text = yamlOf([], []);
    const { e, gate } = env(text);
    const r = await run(e, flag, value);
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"value_refused"');
    expect(e.mem.readText(CONFIG)).toBe(text);
    expect(gate.seen).toEqual([]);
    if (value !== '') expect(r.out + r.err).not.toContain(value);
  });

  // 现行为说明:只判「参数包含当前取值」这一个方向。短取值因此会误杀碰巧含它的合法账号;反方向(参数是取值的一段)放行
  it('短凭据取值:账号标识碰巧包含它 -> value_refused,零写', async () => {
    const text = yamlOf([], []);
    const { e, gate } = env(text, {}, { KW_ENDPOINT: ORIGIN, [CRED_ENV]: 'count' });
    const r = await run(e, '--account', 'synthetic-account');
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"value_refused"');
    expect(e.mem.readText(CONFIG)).toBe(text);
    expect(gate.seen).toEqual([]);
  });

  it('参数只是凭据取值的一段(反方向包含)-> 不拒,照常写入', async () => {
    const { e } = env(yamlOf([], []), {}, { KW_ENDPOINT: ORIGIN, [CRED_ENV]: CRED });
    const part = CRED.slice(0, CRED.lastIndexOf('-'));
    const r = await run(e, '--account', part, ...FILL_FLAGS.slice(2));
    expect(r.code).toBe(0);
    expect((await cfgOf(e)).model.account).toBe(part);
  });

  it('models 段不是映射而给了模型名 -> config_invalid,零写', async () => {
    const text = yamlOf([], ['  account: synthetic-account', '  models: scalar']);
    const { e } = env(text);
    const r = await run(e, '--extract-model', 'model-a');
    expect(r.err).toContain('"reason":"config_invalid"');
    expect(e.mem.readText(CONFIG)).toBe(text);
  });

  it('--check 带补齐旗标:零写', async () => {
    const text = yamlOf([], []);
    const { e } = env(text);
    const r = await run(e, '--check', ...FILL_FLAGS);
    expect(r.code).toBe(3);
    expect(outcomes(r.out)[0]).toBe('missing');
    expect(e.mem.readText(CONFIG)).toBe(text);
  });

  it('未知目标 / 未知旗标:拒', async () => {
    const { e } = env();
    expect((await e.run(['setup', 'nothing'])).code).toBe(3);
    expect((await e.run(['setup'])).code).toBe(2);
    expect((await run(e, '--bogus', 'x')).code).toBe(2);
  });

  it('属性:任一写类 fs 调用处中断后重跑,终态与不中断一致', async () => {
    const clean = env();
    expect((await run(clean.e)).code).toBe(0);
    const want = clean.e.mem.readText(CONFIG);
    expect(want).not.toBe(BARE);
    const out = await fc.check(
      fc.asyncProperty(
        fc.constantFrom('open', 'write', 'fsync', 'rename', 'fsyncDir'),
        async (op) => {
          const { e } = env();
          const real: FsPort = e.host.fs;
          let armed = true;
          e.host.fs = new Proxy(real, {
            get(t, k) {
              const v = Reflect.get(t, k) as unknown;
              if (typeof v !== 'function') return v;
              return (...a: unknown[]) => {
                if (armed && k === op && !(op === 'open' && a[1] === 'read')) {
                  armed = false;
                  return Promise.reject(new Error('interrupted'));
                }
                return (v as (...x: unknown[]) => unknown).apply(t, a);
              };
            },
          });
          await run(e);
          expect(armed).toBe(false);
          expect([BARE, want]).toContain(e.mem.readText(CONFIG));
          const again = await run(e);
          expect(again.code).toBe(0);
          expect(e.mem.readText(CONFIG)).toBe(want);
          expect(e.mem.list(DIR)).toEqual(['kw.yaml']);
        },
      ),
      { numRuns: 25 },
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
  });
});

describe('kw setup gateway:真语料配置(§20.11 6c 订正)', () => {
  const CORPUS_MARK = 'synthetic corpus body';
  /** 记录每次带 `/data/` 路径参数的 fs 调用(方法名 + 路径)。 */
  function watched(e: CliEnv): string[] {
    e.mem.writeFile('/data/corpus/a.md', `# a\n${CORPUS_MARK}\n`);
    for (const n of ['corpus.lock', 'grant', 'acceptance', 'budget', 'quality'])
      e.mem.writeFile(`/data/lock/${n}.json`, '{}');
    const calls: string[] = [];
    const real: FsPort = e.host.fs;
    e.host.fs = new Proxy(real, {
      get(t, k) {
        const v = Reflect.get(t, k) as unknown;
        if (typeof v !== 'function') return v;
        return (...a: unknown[]) => {
          for (const x of a)
            if (typeof x === 'string' && x.startsWith('/data/')) calls.push(`${String(k)} ${x}`);
          return (v as (...x: unknown[]) => unknown).apply(t, a);
        };
      },
    });
    return calls;
  }

  it('补齐并连通;语料根只有元数据查询,锁与授权文件零触碰,请求只有模型查询', async () => {
    const { e, gate } = env(yamlOf([], []));
    const calls = watched(e);
    const r = await run(e, ...FILL_FLAGS);
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect((await cfgOf(e)).project.corpus).toBe('real');
    // 配置校验只对源根做 realpath / lstat(根存在且是目录);不打开、不枚举语料,不碰 egress.real_corpus 的任何文件
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c).toMatch(/^(?:lstat|realpath) \/data\/corpus$/);
    // 端口只有 GET(无请求体);每次请求都是模型清单,且不含语料内容
    expect(gate.seen.length).toBeGreaterThan(0);
    for (const s of gate.seen) {
      expect(s).toMatch(/\/models\|true$/);
      expect(s).not.toContain(CORPUS_MARK);
    }
    expect(r.out).not.toContain(CORPUS_MARK);
    assertNoLeak(e, r.out, r.err);
  });

  it('真语料配置下回环 http 端点同样拒(M-SETUP-REAL-VIEW):零请求', async () => {
    // 回环地址按片段拼装(源码里不出现地址与 URL 字面量,A10 脱敏扫描)
    const host = [['127', '0', '0', '1'].join('.'), '8080'].join(':');
    const loopback = ['http:', '', host, 'v1'].join('/');
    const { e, gate } = env(WIRED, {}, { KW_ENDPOINT: loopback, [CRED_ENV]: CRED });
    const r = await run(e);
    expect(r.code).toBe(3);
    expect(r.err).toContain('endpoint_insecure');
    expect(gate.seen).toEqual([]);
  });

  it('setup 之后,同一份真语料配置的其余命令入口照旧恒拒(M-RC-CLI-DENY-REAL)', async () => {
    const { e } = env(yamlOf([], []));
    expect((await run(e, ...FILL_FLAGS)).code).toBe(0);
    const text = e.mem.readText(CONFIG);
    const calls = watched(e);
    const s = await e.run(['status', '--config', CONFIG]);
    expect(s.code).toBe(3);
    expect(s.err).toContain('E_REAL_CORPUS_GATE');
    expect(s.err).toContain('cli_not_wired');
    await expect(e.cfg()).rejects.toMatchObject({
      code: 'E_REAL_CORPUS_GATE',
      detail: { reason: 'cli_not_wired' },
    });
    expect(e.mem.readText(CONFIG)).toBe(text);
    for (const c of calls) expect(c).toMatch(/^(?:lstat|realpath) \/data\/corpus$/);
  });
});
