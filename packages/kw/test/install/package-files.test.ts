/**
 * KW7 7a:`files` 列出的文件在仓库里都存在(npm 会静默跳过缺失项,§21.1 第 2 条按「少一个」拒);
 * kw 的 LICENSE 与仓库根同一份 MIT 文本。
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PKG_ROOT, REPO_ROOT } from '../helpers/deps.js';

const pkg = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8')) as { files: string[] };

describe('发布包文件', () => {
  it('files 的每一项在包目录里存在(dist/ 与 dist-worker/ 是构建产物,由打包门禁核)', () => {
    const built = ['dist/', 'dist-worker/'];
    for (const b of built) expect(pkg.files).toContain(b);
    for (const f of pkg.files.filter((x) => !built.includes(x))) {
      const p = join(PKG_ROOT, f);
      expect(existsSync(p), f).toBe(true);
      expect(statSync(p).isDirectory(), f).toBe(f.endsWith('/'));
    }
  });
  it('examples/ 的说明文件不进包(npm 会顺带收进 files 条目上层目录的 README)', () => {
    const ignore = readFileSync(join(PKG_ROOT, 'examples/.npmignore'), 'utf8');
    expect(ignore.split('\n')).toContain('README.md');
  });
  it('LICENSE 与仓库根逐字节相同', () => {
    expect(readFileSync(join(PKG_ROOT, 'LICENSE'))).toEqual(
      readFileSync(join(REPO_ROOT, 'LICENSE')),
    );
  });
});
