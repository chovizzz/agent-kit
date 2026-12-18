import { describe, expect, it } from 'vitest';
import { parseSyntheticBatchBlock } from '../../src/config/synthetic-batch.js';
import { BASE_YAML, cfgEnv, codeOf, patch } from '../helpers/cfg-env.js';
import { KwError } from '../../src/ports/errors.js';

/** KW5 S5.2c-2 §19.25:`egress.synthetic_batch` 块的形状(只验形状,不 stat、不读两个文件)。全部合成值。 */

const ACC = '/safe/synth/acceptance.json';
const BUD = '/safe/synth/budget.json';
const BLOCK = `  synthetic_batch:
    acceptance_record:
      path: ${ACC}
    budget_confirmation:
      path: ${BUD}
`;
const REAL_BLOCK = `  real_corpus:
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
      sha256: ${'a'.repeat(64)}
      tool_version: tool-1
      prompt_version: prompt-1
`;
const withBlock = (block = BLOCK): string =>
  patch('allow_categories: [docs]\n', `allow_categories: [docs]\n${block}`);

describe('egress.synthetic_batch:形状', () => {
  it('fixture 语料 + 完整块 -> 通过;块原样登记(与 corpus 取值无关,不要求 real_corpus 块)', async () => {
    const c = await cfgEnv().validate(withBlock());
    expect(c.project.corpus).toBe('fixture');
    expect(c.egress.synthetic_batch).toEqual({
      acceptance_record: { path: ACC },
      budget_confirmation: { path: BUD },
    });
    expect(c.egress.real_corpus).toBeUndefined();
  });
  it('real 语料 + 两个块并存 -> 通过,互不影响', async () => {
    const y = patch('corpus: fixture', 'corpus: real').replace(
      'allow_categories: [docs]\n',
      `allow_categories: [docs]\n${REAL_BLOCK}${BLOCK}`,
    );
    const c = await cfgEnv().validate(y);
    expect(c.egress.synthetic_batch?.acceptance_record.path).toBe(ACC);
    expect(c.egress.real_corpus?.acceptance_record.path).toBe('/safe/ctl/acceptance.json');
  });
  it('不带块 = 旧行为:字段不出现', async () => {
    const c = await cfgEnv().validate(BASE_YAML);
    expect('synthetic_batch' in c.egress).toBe(false);
  });
  it.each(['acceptance_record', 'budget_confirmation'])(
    '负:缺键 %s -> E_CONFIG_HALF 并点名',
    async (k) => {
      const lines = BLOCK.split('\n').filter((l) => l !== '');
      const i = lines.findIndex((l) => l.startsWith(`    ${k}:`));
      const cut = [...lines.slice(0, i), ...lines.slice(i + 2)].join('\n') + '\n';
      const r = await codeOf(cfgEnv().validate(withBlock(cut)));
      expect(r.code).toBe('E_CONFIG_HALF');
      expect(String(r.detail['missing'])).toContain(`egress.synthetic_batch.${k}`);
    },
  );
  it('负:多键(块与子块)-> E_CONFIG{unknown_key};endpoint_facts -> not_configurable', async () => {
    const r1 = await codeOf(cfgEnv().validate(withBlock(BLOCK + '    extra: 1\n')));
    expect(r1).toMatchObject({ code: 'E_CONFIG', detail: { reason: 'unknown_key' } });
    const r2 = await codeOf(
      cfgEnv().validate(withBlock(BLOCK.replace(`path: ${ACC}`, `path: ${ACC}\n      sha256: x`))),
    );
    expect(r2).toMatchObject({ code: 'E_CONFIG', detail: { reason: 'unknown_key' } });
    const r3 = await codeOf(cfgEnv().validate(withBlock(BLOCK + '    endpoint_facts: x\n')));
    expect(r3).toMatchObject({ code: 'E_CONFIG', detail: { reason: 'not_configurable' } });
  });
  it.each(['relative/p.json', '/a/../b.json', '/a/./b.json', '/a//b.json'])(
    '负:路径 %s 非绝对规范路径 -> E_CONFIG{path_not_canonical}',
    async (p) => {
      const r = await codeOf(cfgEnv().validate(withBlock(BLOCK.replace(ACC, p))));
      expect(r).toMatchObject({ code: 'E_CONFIG', detail: { reason: 'path_not_canonical' } });
    },
  );
  it.each([
    ['块不是映射', '  synthetic_batch: 7\n', 'not_a_map'],
    [
      '子块不是映射',
      '  synthetic_batch:\n    acceptance_record: 7\n    budget_confirmation: 7\n',
      'not_a_map',
    ],
    [
      'path 不是字符串',
      '  synthetic_batch:\n    acceptance_record:\n      path: 7\n    budget_confirmation:\n      path: /x/y\n',
      'not_a_string',
    ],
  ])('负:%s -> E_CONFIG', async (_n, block, reason) => {
    const r = await codeOf(cfgEnv().validate(withBlock(block)));
    expect(r).toMatchObject({ code: 'E_CONFIG', detail: { reason } });
  });
  it('直接调用解析器:数组 / null / 缺值同样拒绝', () => {
    for (const raw of [[], null, 'x', undefined]) {
      let err: unknown;
      try {
        parseSyntheticBatchBlock(raw);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(KwError);
      expect(err).toMatchObject({ code: 'E_CONFIG', detail: { reason: 'not_a_map' } });
    }
  });
  it('不读文件:路径指向不存在的文件仍通过;校验期间对两个路径的 fs 调用数 = 0(M-SYNBATCH-NO-READ 的配置层一半)', async () => {
    const e = cfgEnv();
    await e.validate(withBlock());
    expect(e.rec.touching('/safe/synth')).toEqual([]);
    expect(e.rec.touching(ACC)).toEqual([]);
    expect(e.rec.touching(BUD)).toEqual([]);
  });
});
