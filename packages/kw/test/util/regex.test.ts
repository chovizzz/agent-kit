import { describe, expect, it } from 'vitest';
import { KwError } from '../../src/ports/errors.js';
import { compileSafeRegex, regexStructureProblem } from '../../src/util/regex.js';

describe('正则结构性拒绝(CONTRACT §1.2)', () => {
  it.each([
    ['(a+)+$', 'nested_quantifier'],
    ['(x|x)+$', 'nested_quantifier'],
    ['(x?x)+$', 'nested_quantifier'],
    ['(\\d|\\d)+$', 'nested_quantifier'],
    ['(?:a|a)*b', 'nested_quantifier'],
    ['(a|aa){2,}', 'nested_quantifier'],
    ['((x|x))+$', 'nested_quantifier'],
    ['(\\1)', 'backreference'],
    ['(?=a)a', 'lookaround'],
  ])('拒绝 %s', (src, why) => {
    expect(regexStructureProblem(src)).toBe(why);
  });
  it.each([
    '^\\S.{0,119}$',
    '^[a-z]+-\\d+$',
    '(ab)+',
    '(a|b)',
    'a?b+',
    '(a+)?',
    '^(?:foo|bar)-\\d{3}$',
  ])('正向控制:放行 %s', (src) => {
    expect(regexStructureProblem(src)).toBeNull();
  });
  it('compileSafeRegex:危险模式 -> E_CONFIG(regex_nested_quantifier),带路径', () => {
    for (const src of ['(x|x)+$', '(x?x)+$', '(\\d|\\d)+$']) {
      try {
        compileSafeRegex(src, 'p.q');
        throw new Error('NOT_REJECTED');
      } catch (e) {
        expect(e).toBeInstanceOf(KwError);
        expect((e as KwError).code).toBe('E_CONFIG');
        expect(JSON.stringify((e as KwError).detail)).toContain('regex_nested_quantifier');
      }
    }
  });
  it('compileSafeRegex:合法模式返回 RegExp', () => {
    expect(compileSafeRegex('^[a-z]+$', 'p.q').test('abc')).toBe(true);
  });
});
