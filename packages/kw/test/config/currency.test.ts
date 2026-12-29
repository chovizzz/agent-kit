import { describe, expect, it } from 'vitest';
import { BASE_YAML, cfgEnv, codeOf, patch } from '../helpers/cfg-env.js';

/** KW5-CUR C1(CONTRACT §24 第 1、7 条):`sources[].currency` 的取值,以及与 format 的组合。 */

const withLine = (lit: string, format = 'markdown'): string =>
  patch('    format: markdown\n', `    format: ${format}\n    currency: ${lit}\n`);
const PATH = 'sources[0].currency';
const reject = (reason: string) => ({ code: 'E_CONFIG', detail: { path: PATH, reason } });

describe('sources[].currency', () => {
  it('不写 = explicit;写 explicit 与不写等价', async () => {
    const e = cfgEnv();
    const absent = await e.validate(BASE_YAML);
    const written = await e.validate(withLine('explicit'));
    expect(absent.sources[0]?.currency).toBe('explicit');
    expect(written.sources).toEqual(absent.sources);
  });
  it.each([
    ['true', 'not_a_string'],
    ['1', 'not_a_string'],
    ['null', 'not_a_string'],
    ['""', 'not_a_string'],
    ['[stated]', 'not_a_string'],
    ['STATED', 'bad_enum'],
    ['Stated', 'bad_enum'],
    ['" stated"', 'bad_enum'],
    ['current', 'bad_enum'],
  ])('非法取值 %s -> %s', async (lit, reason) => {
    expect(await codeOf(cfgEnv().validate(withLine(lit)))).toEqual(reject(reason));
  });
  it.each(['json', 'csv'])('stated 配 %s -> not_for_format', async (format) => {
    expect(await codeOf(cfgEnv().validate(withLine('stated', format)))).toEqual(
      reject('not_for_format'),
    );
  });
  it('explicit 可配任何格式', async () => {
    for (const format of ['markdown', 'text', 'json', 'csv'])
      expect((await codeOf(cfgEnv().validate(withLine('explicit', format)))).code, format).toBe(
        'NO_ERROR',
      );
  });
  it.each(['markdown', 'text'])('stated 配 %s:通过,口径原样进配置', async (format) => {
    const c = await cfgEnv().validate(withLine('stated', format));
    expect(c.sources[0]?.currency).toBe('stated');
  });
});
