import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { PKG_ROOT } from '../helpers/deps.js';
import { transpileClosure } from '../helpers/real-process.js';

const dirs: string[] = [];
const mk = (): string => {
  const d = mkdtempSync(join(process.env['KIT_TMP'] ?? tmpdir(), 'kwclo-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('transpileClosure(助手入口的相对导入闭包)', () => {
  it('闭包完整:每个输出文件的相对导入都已在输出里,且入口在内', () => {
    const out = transpileClosure(mk(), 'adapters/capture-helper.ts');
    expect(existsSync(join(out, 'adapters', 'capture-helper.js'))).toBe(true);
    const stack = [join(out, 'adapters', 'capture-helper.js')];
    const seen = new Set<string>();
    while (stack.length > 0) {
      const f = stack.pop() as string;
      if (seen.has(f)) continue;
      seen.add(f);
      for (const m of ts.preProcessFile(readFileSync(f, 'utf8'), true, true).importedFiles) {
        if (!m.fileName.startsWith('.')) continue;
        const t = join(dirname(f), m.fileName);
        expect(existsSync(t), `${f} -> ${m.fileName}`).toBe(true);
        stack.push(t);
      }
    }
    expect(seen.size).toBeGreaterThan(1);
  });

  it('只转译闭包:输出文件数严格少于 src 下的 .ts 总数', () => {
    const count = (d: string, ext: string): number =>
      readdirSync(d, { withFileTypes: true }).reduce(
        (n, e) =>
          n + (e.isDirectory() ? count(join(d, e.name), ext) : e.name.endsWith(ext) ? 1 : 0),
        0,
      );
    const out = transpileClosure(mk(), 'adapters/capture-helper.ts');
    expect(count(out, '.js')).toBeLessThan(count(join(PKG_ROOT, 'src'), '.ts'));
  });

  it('入口不存在即抛错(不静默跳过)', () => {
    expect(() => transpileClosure(mk(), 'adapters/no-such-entry.ts')).toThrow();
  });

  /** 临时源码树 `<临时目录>/src/entry.ts`,正文由用例给出。 */
  const srcWith = (entry: string): string => {
    const src = join(mk(), 'src');
    mkdirSync(src);
    writeFileSync(join(src, 'entry.ts'), entry);
    return src;
  };

  it('入口存在但相对导入缺失即抛错', () => {
    const src = srcWith("import './no-such-dep.js';\n");
    expect(() => transpileClosure(mk(), 'entry.ts', src)).toThrow(/no-such-dep/);
  });

  it('相对导入越界出 src 即抛错(越界目标存在也不放行)', () => {
    const src = srcWith("import '../outside.js';\n");
    writeFileSync(join(src, '..', 'outside.ts'), 'export {};\n');
    expect(() => transpileClosure(mk(), 'entry.ts', src)).toThrow(/import escapes src/);
  });
});
