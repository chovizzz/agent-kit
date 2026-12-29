import { describe, expect, it } from 'vitest';
import { codeOf, srcFiles } from '../helpers/deps.js';

/** KW5-CUR(CONTRACT §24 第 5 条):真实构建对验收记录的口径核对,接在命令入口的哪一步。 */
const files = srcFiles();

describe('依赖闸:currency 的验收记录核对', () => {
  it('验收记录核对:命令入口在登记之前调用一次,并把封存清单的复核交给流水线', () => {
    const main = codeOf(files.find((f) => f.rel === 'cli/main.ts')?.text ?? '');
    expect([...main.matchAll(/await assertCurrencyApproved\(/g)]).toHaveLength(1);
    expect(main.indexOf('await assertCurrencyApproved(')).toBeLessThan(
      main.indexOf('buildRegistryOf({'),
    );
    expect([...main.matchAll(/assertSealed: sealedCurrencyGuardOf\(pass\)/g)]).toHaveLength(1);
  });
});
