import { describe, expect, it } from 'vitest';
import { parseRealCorpusBlock } from '../../src/config/real-corpus.js';
import { scanSecretLiterals } from '../../src/config/validate.js';
import { exitCodeOf } from '../../src/ports/errors.js';
import type { KwErrorCode } from '../../src/ports/errors.js';
import { BASE_YAML, CLOUDFLARE_STORAGE, cfgEnv, codeOf, patch } from '../helpers/cfg-env.js';

/** KW5 S5.2 §19.2:`egress.real_corpus` 块的形状、X2 订正与三类错误的优先级。 */

const SHA = 'a'.repeat(64);
/** 合法块(全部为合成值;路径只是字符串,形状校验不读文件)。 */
export const BLOCK = `  real_corpus:
    scope: public_only
    lock:
      path: /safe/out/REALCORPUS.lock.json
    owner_grant:
      path: /safe/ctl/grant.json
    acceptance_record:
      path: /safe/ctl/acceptance.json
    budget_confirmation:
      path: /safe/ctl/budget.json
    judge_quality_report:
      path: /safe/ctl/quality.json
      sha256: ${SHA}
      tool_version: tool-1
      prompt_version: prompt-1
`;
const withBlock = (block = BLOCK, corpus = 'real'): string =>
  patch('corpus: fixture', `corpus: ${corpus}`).replace(
    'allow_categories: [docs]\n',
    `allow_categories: [docs]\n${block}`,
  );
const blockWithout = (key: string): string => {
  const lines = BLOCK.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i] as string;
    if (l.startsWith(`    ${key}:`)) {
      i++;
      while (i < lines.length && (lines[i] as string).startsWith('      ')) i++;
      i--;
      continue;
    }
    out.push(l);
  }
  return out.join('\n');
};

describe('egress.real_corpus:形状', () => {
  it('real + 完整块 -> 配置校验通过;块原样登记;kw_contract 为 3', async () => {
    const c = await cfgEnv().validate(withBlock());
    expect(c.project.corpus).toBe('real');
    expect(c.kw_contract).toBe(3);
    expect(c.egress.real_corpus).toEqual({
      scope: 'public_only',
      lock: { path: '/safe/out/REALCORPUS.lock.json' },
      owner_grant: { path: '/safe/ctl/grant.json' },
      acceptance_record: { path: '/safe/ctl/acceptance.json' },
      budget_confirmation: { path: '/safe/ctl/budget.json' },
      judge_quality_report: {
        path: '/safe/ctl/quality.json',
        sha256: SHA,
        tool_version: 'tool-1',
        prompt_version: 'prompt-1',
      },
    });
  });
  it('负:real 无块 -> E_CORPUS_REAL_UNAVAILABLE(X2 不变,含缺省 corpus)', async () => {
    const e = cfgEnv();
    expect((await codeOf(e.validate(patch('corpus: fixture', 'corpus: real')))).code).toBe(
      'E_CORPUS_REAL_UNAVAILABLE',
    );
    expect((await codeOf(e.validate(patch('  corpus: fixture\n', '')))).code).toBe(
      'E_CORPUS_REAL_UNAVAILABLE',
    );
  });
  it('负:fixture 带块 -> E_CONFIG{not_for_corpus}(块只属于 corpus: real)', async () => {
    const r = await codeOf(cfgEnv().validate(withBlock(BLOCK, 'fixture')));
    expect(r.code).toBe('E_CONFIG');
    expect(r.detail).toMatchObject({ path: 'egress.real_corpus', reason: 'not_for_corpus' });
  });
  it.each([
    'scope',
    'lock',
    'owner_grant',
    'acceptance_record',
    'budget_confirmation',
    'judge_quality_report',
  ])('负:缺键 %s -> E_CONFIG_HALF 并点名(含缺 scope:键集规则先于 scope 字面量)', async (k) => {
    const r = await codeOf(cfgEnv().validate(withBlock(blockWithout(k))));
    expect(r.code).toBe('E_CONFIG_HALF');
    expect(String(r.detail['missing'])).toContain(`egress.real_corpus.${k}`);
  });
  it('负:未知键(块与子块)-> E_CONFIG{unknown_key}', async () => {
    const r1 = await codeOf(cfgEnv().validate(withBlock(BLOCK + '    extra: 1\n')));
    expect(r1).toMatchObject({ code: 'E_CONFIG', detail: { reason: 'unknown_key' } });
    const r2 = await codeOf(
      cfgEnv().validate(
        withBlock(
          BLOCK.replace(
            'path: /safe/ctl/grant.json',
            'path: /safe/ctl/grant.json\n      sha256: x',
          ),
        ),
      ),
    );
    expect(r2).toMatchObject({ code: 'E_CONFIG', detail: { reason: 'unknown_key' } });
  });
  it('负:endpoint_facts(块内任一层)-> E_CONFIG{not_configurable};不能靠配置把四项事实洗成「已确认」', async () => {
    for (const b of [
      BLOCK + '    endpoint_facts:\n      retention: confirmed_ok\n',
      BLOCK.replace(
        '      tool_version: tool-1\n',
        '      tool_version: tool-1\n      endpoint_facts: x\n',
      ),
    ]) {
      const r = await codeOf(cfgEnv().validate(withBlock(b)));
      expect(r).toMatchObject({ code: 'E_CONFIG', detail: { reason: 'not_configurable' } });
    }
  });
  it('负:scope 非字面量 public_only -> E_REAL_CORPUS_GATE{scope}(退出码 3);非字符串 -> E_CONFIG', async () => {
    const r = await codeOf(
      cfgEnv().validate(withBlock(BLOCK.replace('scope: public_only', 'scope: private_ok'))),
    );
    expect(r).toMatchObject({ code: 'E_REAL_CORPUS_GATE', detail: { reason: 'scope' } });
    expect(exitCodeOf(r.code as KwErrorCode)).toBe(3);
    const n = await codeOf(
      cfgEnv().validate(withBlock(BLOCK.replace('scope: public_only', 'scope: 7'))),
    );
    expect(n).toMatchObject({ code: 'E_CONFIG', detail: { reason: 'not_a_string' } });
  });
  it.each(['relative/p.json', '/a/../b.json', '/a/./b.json', '/a//b.json'])(
    '负:路径 %s 非绝对规范路径 -> E_CONFIG{path_not_canonical}',
    async (p) => {
      const r = await codeOf(
        cfgEnv().validate(withBlock(BLOCK.replace('/safe/ctl/grant.json', p))),
      );
      expect(r).toMatchObject({ code: 'E_CONFIG', detail: { reason: 'path_not_canonical' } });
    },
  );
  it('负:judge_quality_report.sha256 非 64 位小写 hex -> bad_format', async () => {
    for (const bad of ['A'.repeat(64), 'a'.repeat(63), 'zz']) {
      const r = await codeOf(cfgEnv().validate(withBlock(BLOCK.replace(SHA, bad))));
      expect(r).toMatchObject({ code: 'E_CONFIG', detail: { reason: 'bad_format' } });
    }
  });
  it('parseRealCorpusBlock:非映射 -> not_a_map;数组 / null 同', () => {
    for (const v of [null, [], 'x', 3])
      expect(() => parseRealCorpusBlock(v)).toThrowError(/E_CONFIG/);
  });
});

describe('优先级:X5 → X4 → 适配器可用 → X2(含带块)', () => {
  // 6b3 开门:三个后端都过 X5,「X5 在先」的三例改用收窄的 X5 集合(测试缝,只能收窄)构造一个仍不放行的后端
  const x5Closed = (): ReturnType<typeof cfgEnv> => cfgEnv({ x5Backends: ['local', 'ssh'] });
  it('带块的 real + X5 不放行的后端 -> E_BACKEND_UNAVAILABLE(X5 在先)', async () => {
    const y = withBlock() + CLOUDFLARE_STORAGE;
    expect((await codeOf(x5Closed().validate(y))).code).toBe('E_BACKEND_UNAVAILABLE');
  });
  it('带块的 real + claude-cli -> E_ADAPTER_EXPERIMENTAL(X4 在先)', async () => {
    const y = withBlock().replace(
      'adapter: fake\n  fake:\n    script: /repo/examples/synthetic/fake-script.json',
      'adapter: claude-cli\n  endpoint_env: E\n  models: {extract: a, verify: b, curate: c}',
    );
    expect((await codeOf(cfgEnv().validate(y))).code).toBe('E_ADAPTER_EXPERIMENTAL');
  });
  it('带块的 real + 错 scope + X5 不放行的后端 -> 仍先报 E_BACKEND_UNAVAILABLE(scope 字面量属 X2 段,排在 X5 之后)', async () => {
    const y = withBlock(BLOCK.replace('scope: public_only', 'scope: other')) + CLOUDFLARE_STORAGE;
    expect((await codeOf(x5Closed().validate(y))).code).toBe('E_BACKEND_UNAVAILABLE');
  });
  it('6b3 开门:X5 放行 cloudflare 后,带块的 real + cloudflare 走到 X2 段(错 scope -> E_REAL_CORPUS_GATE{scope});无块 -> E_CORPUS_REAL_UNAVAILABLE', async () => {
    const wrong = await codeOf(
      cfgEnv().validate(
        withBlock(BLOCK.replace('scope: public_only', 'scope: other')) + CLOUDFLARE_STORAGE,
      ),
    );
    expect(wrong).toMatchObject({ code: 'E_REAL_CORPUS_GATE', detail: { reason: 'scope' } });
    const none = await codeOf(
      cfgEnv().validate(patch('corpus: fixture', 'corpus: real') + CLOUDFLARE_STORAGE),
    );
    expect(none.code).toBe('E_CORPUS_REAL_UNAVAILABLE');
  });
  it('KW6 6a4:X5 放行 ssh 后,带块的 real + ssh 走到 X2 段(错 scope -> E_REAL_CORPUS_GATE{scope});无块 -> E_CORPUS_REAL_UNAVAILABLE', async () => {
    const ssh = 'storage:\n  backend: ssh\n  ssh: {host: h, dir: /d, approval_id: a1}\n';
    const wrong = await codeOf(
      cfgEnv().validate(withBlock(BLOCK.replace('scope: public_only', 'scope: other')) + ssh),
    );
    expect(wrong).toMatchObject({ code: 'E_REAL_CORPUS_GATE', detail: { reason: 'scope' } });
    const none = await codeOf(cfgEnv().validate(patch('corpus: fixture', 'corpus: real') + ssh));
    expect(none.code).toBe('E_CORPUS_REAL_UNAVAILABLE');
  });
  it('无块 + X5 不放行的后端 -> E_BACKEND_UNAVAILABLE;无块 real 的 X2 不被带块路径取代', async () => {
    const y = patch('corpus: fixture', 'corpus: real') + CLOUDFLARE_STORAGE;
    expect((await codeOf(x5Closed().validate(y))).code).toBe('E_BACKEND_UNAVAILABLE');
  });
});

describe('SECRET_NAME_EXEMPT:只加 eval_max_tokens 这一个精确名', () => {
  it('eval_max_tokens(字面数字)通过;max_tokens / eval_tokens / token 等清单外名字仍被拒', () => {
    expect(() => scanSecretLiterals({ eval_max_tokens: 5 })).not.toThrow();
    for (const k of [
      'max_tokens',
      'eval_tokens',
      'eval_max_token',
      'token',
      'x_eval_max_tokens',
      'EVAL_MAX_TOKENS',
    ])
      expect(() => scanSecretLiterals({ [k]: 5 }), k).toThrowError(/E_CONFIG_SECRET_LITERAL/);
  });
  it('既有豁免名不变', () => {
    for (const k of [
      'build_max_tokens',
      'call_max_tokens',
      'daily_max_tokens',
      'max_output_tokens',
    ])
      expect(() => scanSecretLiterals({ [k]: 5 })).not.toThrow();
  });
});

describe('BASE_YAML 不含块时的既有行为不变', () => {
  it('fixture + 无块 -> 通过,egress 里没有 real_corpus 键', async () => {
    const c = await cfgEnv().validate(BASE_YAML);
    expect('real_corpus' in c.egress).toBe(false);
  });
});
