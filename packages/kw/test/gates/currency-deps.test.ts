import { describe, expect, it } from 'vitest';
import { assertCurrencyWired } from '../../src/source/currency-wired.js';
import { codeOf, importsOf, srcFiles } from '../helpers/deps.js';

/**
 * KW5-CUR C1(CONTRACT §24 第 7 条):`stated` 的解除点只有一处,生产没有绕过它的开关。C3 解除时本文件一并删除。
 */
const files = srcFiles();
const importers = (name: string): string[] =>
  files
    .filter((f) => importsOf(f.text).some((s) => s.endsWith(`/${name}.js`)))
    .map((f) => f.rel)
    .sort();
const callsIn = (rel: string): number =>
  [...codeOf(files.find((f) => f.rel === rel)?.text ?? '').matchAll(/\bassertCurrencyWired\(/g)]
    .length;

describe('依赖闸:currency 的解除点', () => {
  it('调用方恰为配置校验与重建入口,各一次', () => {
    expect(importers('currency-wired')).toEqual(['config/validate.ts', 'pipeline/pipeline.ts']);
    expect(callsIn('config/validate.ts')).toBe(1);
    expect(callsIn('pipeline/pipeline.ts')).toBe(1);
  });
  it('解除点是无条件的:只有取值与报错位置两个入参,只引端口层;`not_wired` 对 stated 恒抛', () => {
    const text = files.find((f) => f.rel === 'source/currency-wired.ts')?.text ?? '';
    expect(importsOf(text)).toEqual(['../ports/errors.js', '../ports/types.js']);
    expect(assertCurrencyWired.length).toBe(2);
    expect(() => assertCurrencyWired('stated', 'p')).toThrow('E_CONFIG');
    expect(() => assertCurrencyWired('explicit', 'p')).not.toThrow();
  });
  it('验收记录核对:命令入口在登记之前调用一次,并把封存清单的复核交给流水线', () => {
    const main = codeOf(files.find((f) => f.rel === 'cli/main.ts')?.text ?? '');
    expect([...main.matchAll(/await assertCurrencyApproved\(/g)]).toHaveLength(1);
    expect(main.indexOf('await assertCurrencyApproved(')).toBeLessThan(
      main.indexOf('buildRegistryOf({'),
    );
    expect([...main.matchAll(/assertSealed: sealedCurrencyGuardOf\(pass\)/g)]).toHaveLength(1);
  });
});
