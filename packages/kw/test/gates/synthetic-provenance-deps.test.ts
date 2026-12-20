import { describe, expect, it } from 'vitest';
import { importsOf, srcFiles } from '../helpers/deps.js';

/** KW5 W5 依赖闸(§19.26-w5):合成来源实例只引 ports/、util/hash 与同目录的 provenance;签发入口只被 cli/ 引用。 */
describe('合成来源标签依赖闸', () => {
  const files = srcFiles();
  const f = files.find((x) => x.rel === 'model/synthetic-provenance.ts');
  const OK = /^(\.\.\/(ports\/[a-z-]+|util\/hash)\.js|\.\/provenance\.js)$/;
  it('扫描不是空转:文件存在且有 import', () => {
    expect(f).toBeDefined();
    expect(importsOf(f?.text ?? '').length).toBeGreaterThan(0);
  });
  it('只引 ports/、util/hash、./provenance', () => {
    for (const s of importsOf(f?.text ?? '')) expect(OK.test(s), s).toBe(true);
  });
  it('负例:引 realcorpus / adapters / budget 会被白名单正则拒', () => {
    for (const bad of ['../realcorpus/gate.js', '../adapters/fake.js', '../budget/gate.js'])
      expect(OK.test(bad), bad).toBe(false);
  });
  it('签发入口 createSyntheticProvenance 的引用者只在 cli/(本块无引用者:W6 才接)', () => {
    const users = files
      .filter(
        (x) =>
          /\bcreateSyntheticProvenance\b/.test(x.text) && x.rel !== 'model/synthetic-provenance.ts',
      )
      .map((x) => x.rel);
    expect(users.every((r) => r.startsWith('cli/'))).toBe(true);
  });
  it('judge.ts 对来源实例只依赖窄接口(不引 model/provenance 的值 / 类型实现)', () => {
    const j = files.find((x) => x.rel === 'model/judge.ts');
    expect(
      importsOf(j?.text ?? '').some((s) => /provenance\.js$/.test(s) && s.includes('model')),
    ).toBe(false);
    expect(importsOf(j?.text ?? '')).not.toContain('./provenance.js');
  });
});
