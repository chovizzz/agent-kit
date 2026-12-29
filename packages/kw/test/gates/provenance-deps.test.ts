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
  it('ports/provenance.ts 只有本目录的类型导入(文件存在;每条 import 都是 import type 且解析在 ports/ 内)', () => {
    const f = files.find((x) => x.rel === 'ports/provenance.ts');
    expect(f).toBeDefined();
    const text = f?.text ?? '';
    const specs = importsOf(text);
    expect(specs.length).toBeGreaterThan(0);
    for (const s of specs) expect(/^\.\/[a-z-]+\.js$/.test(s), s).toBe(true);
    const lines = text.split('\n').filter((l) => /^import\s/.test(l));
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(l.startsWith('import type '), l).toBe(true);
    expect(/^export\s+(const|function|class|let|var|enum)\b/m.test(text)).toBe(false);
  });
  it('签发入口(createProvenance)只被组合根装配处引用', () => {
    const users = files
      .filter((f) => /\bcreateProvenance\b/.test(f.text) && f.rel !== 'model/provenance.ts')
      .map((f) => f.rel);
    // S5.3b-3b:`kw eval` 的夹具 + fake 路径是第二个组合根装配处(只在 cli/ 下,real 路径不经它:见 eval-answer-deps 的 real 不可达断言)
    expect(users.sort()).toEqual(['cli/eval-run.ts', 'cli/real-build.ts']);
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

describe('组合根接线(§19.16 第 19b 条)', () => {
  it('cmdBuild 里 real 装配的 wirePipeline 调用实参带 provenanceOf(pass, 按配置生成的抽取模板)(去掉注释后在调用括号内)', () => {
    const main = srcFiles().find((f) => f.rel === 'cli/main.ts');
    expect(main).toBeDefined();
    const code = (main?.text ?? '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const at = code.indexOf('wirePipeline(');
    expect(at).toBeGreaterThanOrEqual(0);
    // 取调用的配平括号区间
    let depth = 0;
    let end = at;
    for (let i = code.indexOf('(', at); i < code.length; i++) {
      if (code[i] === '(') depth++;
      if (code[i] === ')' && --depth === 0) {
        end = i;
        break;
      }
    }
    const call = code.slice(at, end);
    expect(/provenance:\s*provenanceOf\(pass,\s*extractPromptCfgOf\(cfg\)\)/.test(call)).toBe(true);
    // 组合根不得自己生成模板文本再传入(模板在 provenanceOf 内部取)
    expect(/provenanceOf\([^)]*extractSystemOf/.test(call)).toBe(false);
    // 且只在 pass 存在(real)的分支里给:缺省分支不得带
    expect(/pass\s*===\s*undefined\s*\?\s*undefined/.test(call)).toBe(true);
  });
  it('provenanceOf 在内部用配置视图经 extractSystemOf 取抽取模板(入参不是任意文本)', () => {
    const rb = srcFiles().find((f) => f.rel === 'cli/real-build.ts');
    const code = (rb?.text ?? '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(
      /export function provenanceOf\(\s*pass: RealCorpusPass,\s*extractCfg: ExtractPromptCfg,?\s*\)/.test(
        code,
      ),
    ).toBe(true);
    // 两处:provenanceOf(build)与 evalProvenanceOf(eval,§25)
    expect(code.match(/extract_system:\s*extractSystemOf\(extractCfg\)/g)).toHaveLength(2);
    expect(
      /export function evalProvenanceOf\(\s*pass: RealCorpusPass,\s*extractCfg: ExtractPromptCfg,?\s*\)/.test(
        code,
      ),
    ).toBe(true);
    expect(/extract_system:\s*extractSystem\b/.test(code)).toBe(false);
  });
  it('ports/provenance.ts 不含值重导出 / 动态 import', () => {
    const f = srcFiles().find((x) => x.rel === 'ports/provenance.ts');
    expect(/export\s+(\*|\{[^}]*\})\s+from/.test(f?.text ?? '')).toBe(false);
    expect(/\bimport\(/.test(f?.text ?? '')).toBe(false);
  });
});
