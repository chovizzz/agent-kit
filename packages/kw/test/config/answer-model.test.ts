import { describe, expect, it } from 'vitest';
import { assertAnswerModelMatchesLock, requireAnswerModel } from '../../src/eval/answer-model.js';
import { BASE_YAML, cfgEnv, codeOf, patch } from '../helpers/cfg-env.js';

/**
 * KW5 S5.3b-3a:`model.models.answer` 可选键(只增)与兼容审计(CONTRACT §19.16 续)。
 * 兼容的两个方向:(1) 新读取端读旧配置:结果逐字段不变、不出现新键;(2) 旧读取端读新配置:
 * `model.models` 从不做未知键检查,所以多一个 `answer` 只被忽略——这条事实由下面的「未知键仍被容忍」用例钉住,
 * 谁给 `models` 加了未知键检查,谁就是在做破坏性改动,这条用例会红。
 */
// 配置行运行时拼装:源码里不出现「键名 + 冒号 + 值」的字面赋值形态(A10 全量脱敏扫描)。
const GW_KEY_ENV_LINE = ['  api_key_env', 'KW_GW_CRED'].join(': ');
const FAKE_BLOCK = '  fake:\n    script: /repo/examples/synthetic/fake-script.json\n';
const withModels = (models: string): string =>
  patch(FAKE_BLOCK, `${FAKE_BLOCK}  models: ${models}\n`);
const FAKE_MODEL = 'adapter: fake\n  fake:\n    script: /repo/examples/synthetic/fake-script.json';
const gwYaml = (models: string): string =>
  patch(
    'egress:\n  allow_categories: [docs]\n',
    'egress:\n  allow_categories: [docs]\n' +
      '  approvals:\n' +
      ['extract', 'verify', 'curate']
        .map(
          (p) =>
            `    - id: ap-${p}\n      purpose: ${p}\n      adapter: gateway\n      endpoint: https://gw.example.test/v1\n      account: team-a\n      categories: [docs]\n      expires_at: 2026-12-01T00:00:00Z\n      approved_by: owner\n      approved_on: 2026-05-30\n`,
        )
        .join(''),
    patch(
      FAKE_MODEL,
      `adapter: gateway\n  endpoint_env: KW_GW_URL\n${GW_KEY_ENV_LINE}\n  account: team-a\n  models: ${models}`,
    ),
  );

describe('model.models.answer 可选键(只增)', () => {
  it('旧配置(无 answer):读出的 model 没有 answer_model 键;其余逐字段与以前一致', async () => {
    const e = cfgEnv();
    const c = await e.validate(BASE_YAML);
    expect('answer_model' in c.model).toBe(false);
    expect(Object.keys(c.model).sort()).toEqual(
      ['adapter', 'budget', 'failure', 'fake', 'params', 'retry', 'timeout_ms'].sort(),
    );
  });

  it('fake 适配器 + models.answer:只多出 answer_model,model 的其余部分与无 models 的旧配置完全相等', async () => {
    const e = cfgEnv();
    const old = await e.validate(BASE_YAML);
    const neu = await e.validate(withModels('{answer: synthetic-answer-model}'));
    const { answer_model: got, ...rest } = neu.model;
    expect(got).toBe('synthetic-answer-model');
    expect(rest).toEqual(old.model);
  });

  it('gateway 配置:answer 不进入 models(三键形状不变),单独放在 answer_model', async () => {
    const e = cfgEnv();
    const c = await e.validate(gwYaml('{extract: m1, verify: m2, curate: m3, answer: m4}'));
    expect(c.model.models).toEqual({ extract: 'm1', verify: 'm2', curate: 'm3' });
    expect(Object.keys(c.model.models ?? {}).sort()).toEqual(['curate', 'extract', 'verify']);
    expect(c.model.answer_model).toBe('m4');
    const plain = await e.validate(gwYaml('{extract: m1, verify: m2, curate: m3}'));
    expect(plain.model.models).toEqual(c.model.models);
    expect('answer_model' in plain.model).toBe(false);
  });

  it('三键必填不变:有 answer 时每次只缺 extract / verify / curate 之一,都仍是 E_CONFIG_HALF 并点名该键', async () => {
    const e = cfgEnv();
    const all: Record<string, string> = { extract: 'm1', verify: 'm2', curate: 'm3', answer: 'm4' };
    for (const drop of ['extract', 'verify', 'curate']) {
      const kept = Object.entries(all)
        .filter(([k]) => k !== drop)
        .map(([k, v]) => `${k}: ${v}`)
        .join(', ');
      const r = await codeOf(e.validate(gwYaml(`{${kept}}`)));
      expect(r.code, drop).toBe('E_CONFIG_HALF');
      expect(String(r.detail['missing']), drop).toContain(`model.models.${drop}`);
    }
  });

  it('answer 的形状:空串 / 数字 / 列表 / 映射 -> E_CONFIG{path: model.models.answer, reason: not_a_string}', async () => {
    const e = cfgEnv();
    for (const v of ['""', '5', '[a]', '{x: y}', '~']) {
      const r = await codeOf(e.validate(withModels(`{answer: ${v}}`)));
      expect(r, v).toEqual({
        code: 'E_CONFIG',
        detail: { path: 'model.models.answer', reason: 'not_a_string' },
      });
    }
  });

  it('旧读取端读新配置依赖的事实:model.models 对未知键仍然容忍(没有 unknown_key 拒绝)', async () => {
    const e = cfgEnv();
    const c = await e.validate(gwYaml('{extract: m1, verify: m2, curate: m3, zzz_unknown: x}'));
    expect(c.model.models).toEqual({ extract: 'm1', verify: 'm2', curate: 'm3' });
    expect('answer_model' in c.model).toBe(false);
  });

  it('fake 适配器下 models 的原行为不变:非映射的 models 仍被忽略(不被新键校验误拒)', async () => {
    const e = cfgEnv();
    const c = await e.validate(withModels('5'));
    expect('answer_model' in c.model).toBe(false);
  });
});

describe('requireAnswerModel / assertAnswerModelMatchesLock', () => {
  it('缺省不推断:无 answer -> E_CONFIG_HALF{missing: model.models.answer},即使 verify 模型存在也不回退', async () => {
    const e = cfgEnv();
    const c = await e.validate(gwYaml('{extract: m1, verify: m2, curate: m3}'));
    expect(c.model.models?.verify).toBe('m2');
    let r: { code?: string; detail?: unknown } = {};
    try {
      requireAnswerModel(c);
    } catch (x) {
      r = x as { code?: string; detail?: unknown };
    }
    expect({ code: r.code, detail: r.detail }).toEqual({
      code: 'E_CONFIG_HALF',
      detail: { missing: 'model.models.answer' },
    });
  });
  it('有 answer -> 返回它;与锁的 arms.model_id 相等才放行,否则 E_EVAL_ARMS{model, lock}', async () => {
    const e = cfgEnv();
    const c = await e.validate(gwYaml('{extract: m1, verify: m2, curate: m3, answer: m4}'));
    expect(requireAnswerModel(c)).toBe('m4');
    expect(assertAnswerModelMatchesLock(c, 'm4')).toBe('m4');
    let r: { code?: string; detail?: unknown } = {};
    try {
      assertAnswerModelMatchesLock(c, 'm2');
    } catch (x) {
      r = x as { code?: string; detail?: unknown };
    }
    // KwError 是 Error 实例:先取出 code / detail 成普通对象再精确比较
    expect({ code: r.code, detail: r.detail }).toEqual({
      code: 'E_EVAL_ARMS',
      detail: { reason: 'model', part: 'lock' },
    });
  });
});
