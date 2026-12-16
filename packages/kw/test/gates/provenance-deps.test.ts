import { describe, expect, it } from 'vitest';
import { importsOf, srcFiles } from '../helpers/deps.js';

/**
 * KW5 S5.3b-2 依赖闸(§19.16):`model/provenance.ts` 只引 `ports/` 与纯函数 `util/hash`、`util/display-esc`(验证端口在 `ports/` 声明,
 * 具体实现在装配处注入);`ports/provenance.ts` 零运行时依赖;只有 `model/provenance.ts` 能签发标签 / 记录
 * (其余模块拿到的是 `ProvenanceGate` 的窄端口或不透明类型)。
 */
describe('来源标签依赖闸', () => {
  const files = srcFiles();
  const prov = files.find((f) => f.rel === 'model/provenance.ts');
  it('扫描不是空转:文件存在且有 import', () => {
    expect(prov).toBeDefined();
    expect(importsOf(prov?.text ?? '').length).toBeGreaterThan(0);
  });
  it('model/provenance.ts 只引 ports/ 与 util/hash、util/display-esc', () => {
    for (const s of importsOf(prov?.text ?? ''))
      expect(/^\.\.\/(ports\/[a-z-]+|util\/(hash|display-esc))\.js$/.test(s), s).toBe(true);
  });
  it('ports/provenance.ts 只引本目录(类型)', () => {
    const f = files.find((x) => x.rel === 'ports/provenance.ts');
    for (const s of importsOf(f?.text ?? '')) expect(s.startsWith('./'), s).toBe(true);
  });
  it('签发入口(createProvenance)只被组合根装配处引用', () => {
    const users = files
      .filter((f) => /\bcreateProvenance\b/.test(f.text) && f.rel !== 'model/provenance.ts')
      .map((f) => f.rel);
    expect(users).toEqual(['cli/real-build.ts']);
  });
  it('负例:引 realcorpus / adapters / budget 会被上面的白名单正则拒', () => {
    for (const bad of [
      '../realcorpus/gate.js',
      '../adapters/fake.js',
      '../budget/gate.js',
      '../util/fs.js',
    ])
      expect(/^\.\.\/(ports\/[a-z-]+|util\/(hash|display-esc))\.js$/.test(bad), bad).toBe(false);
  });
});
