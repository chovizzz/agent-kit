import { afterEach, describe, expect, it, vi } from 'vitest';
import { BASE_YAML, cfgEnv, codeOf, patch } from '../helpers/cfg-env.js';

/** KW5-CUR C1(CONTRACT §24 第 1、7 条):`sources[].currency` 的取值、与 format 的组合、未接线时的拒绝与先后次序。 */
// 只在本文件里放开解除点,用来证明「解除之后」其余校验仍在;生产没有对应的参数或变量(见 test/gates/currency-deps.test.ts)
const wired = vi.hoisted(() => ({ open: false }));
vi.mock('../../src/source/currency-wired.js', async (orig) => {
  const actual = await orig<typeof import('../../src/source/currency-wired.js')>();
  return {
    assertCurrencyWired: (...a: Parameters<typeof actual.assertCurrencyWired>) =>
      wired.open ? undefined : actual.assertCurrencyWired(...a),
  };
});
afterEach(() => {
  wired.open = false;
});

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
  ])('非法取值 %s -> %s(解除点开或关都拒)', async (lit, reason) => {
    for (const open of [false, true]) {
      wired.open = open;
      expect(await codeOf(cfgEnv().validate(withLine(lit)))).toEqual(reject(reason));
    }
  });
  it.each(['json', 'csv'])('stated 配 %s -> not_for_format,先于 not_wired', async (format) => {
    for (const open of [false, true]) {
      wired.open = open;
      expect(await codeOf(cfgEnv().validate(withLine('stated', format)))).toEqual(
        reject('not_for_format'),
      );
    }
  });
  it('explicit 可配任何格式', async () => {
    for (const format of ['markdown', 'text', 'json', 'csv'])
      expect((await codeOf(cfgEnv().validate(withLine('explicit', format)))).code, format).toBe(
        'NO_ERROR',
      );
  });
  it.each(['markdown', 'text'])('stated 配 %s:未接线 -> not_wired;解除后通过', async (format) => {
    expect(await codeOf(cfgEnv().validate(withLine('stated', format)))).toEqual(
      reject('not_wired'),
    );
    wired.open = true;
    const c = await cfgEnv().validate(withLine('stated', format));
    expect(c.sources[0]?.currency).toBe('stated');
  });
});
