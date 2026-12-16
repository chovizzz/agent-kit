import { posix } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { srcFiles } from '../helpers/deps.js';

/**
 * KW5 S5.5-a:leakscan/ 只经窄端口(LeakFsPort)读文件;只许引 leakscan/ 自身、ports/、util/、paths/guard,
 * 内置模块只许 node:crypto(摘要)。不得引 cli/ model/ adapters/ budget/ scan/(旧扫描器行为不被复用也不被改)、fs/ 实现、node:fs、网络。
 */
const ALLOWED = [/^leakscan\//, /^ports\//, /^util\//, /^paths\/guard\.js$/];
const BUILTIN_OK = new Set(['node:crypto']);
/** 导入之外的全局能力:环境 / 进程 / 全局 fetch / eval / require(用语法形态判,不只看 import)。 */
const globalsOf = (code: string): string[] =>
  [/\bprocess\b/, /\bglobalThis\b/, /\bfetch\b/, /\beval\b/, /\brequire\b/]
    .filter((re) => re.test(code))
    .map(String);
const targetOf = (rel: string, spec: string): string =>
  posix.normalize(posix.join(posix.dirname(rel), spec));
/** 用语法树抽模块说明符:静态 import / export-from / import = require / import() / import 类型;目标不是字符串字面量的一律记为不可判定。 */
const UNDECIDABLE = '<non-literal>';
const specsOf = (code: string): string[] => {
  const sf = ts.createSourceFile('x.ts', code, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const lit = (n: ts.Node | undefined): string =>
    n && ts.isStringLiteralLike(n) ? n.text : UNDECIDABLE;
  const walk = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n)) out.push(lit(n.moduleSpecifier));
    else if (ts.isExportDeclaration(n) && n.moduleSpecifier) out.push(lit(n.moduleSpecifier));
    else if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference))
      out.push(lit(n.moduleReference.expression));
    else if (ts.isImportTypeNode(n))
      out.push(ts.isLiteralTypeNode(n.argument) ? lit(n.argument.literal) : UNDECIDABLE);
    else if (
      ts.isCallExpression(n) &&
      (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(n.expression) && n.expression.text === 'require'))
    )
      out.push(n.arguments.length === 1 ? lit(n.arguments[0]) : UNDECIDABLE);
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return out;
};
const violations = (rel: string, code: string): string[] =>
  specsOf(code)
    .filter((s) =>
      s.startsWith('.') ? !ALLOWED.some((re) => re.test(targetOf(rel, s))) : !BUILTIN_OK.has(s),
    )
    .map((s) => `${rel}: ${s}`);

describe('依赖闸:leakscan/(KW5 S5.5-a)', () => {
  const files = srcFiles().filter((f) => f.rel.startsWith('leakscan/'));
  it('各模块都在,且零违规;不读 process.env / process.argv', () => {
    const names = files.map((f) => f.rel).sort();
    for (const n of [
      'automaton',
      'entries',
      'enumerate',
      'match',
      'rules',
      'scan',
      'types',
      'variants',
      'words',
    ])
      expect(names, n).toContain(`leakscan/${n}.ts`);
    expect(files.flatMap((f) => violations(f.rel, f.text))).toEqual([]);
    for (const f of files)
      expect(
        globalsOf(f.text.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')),
        f.rel,
      ).toEqual([]);
  });
  it('负:引 cli / model / adapters / budget / scan / fs 实现 / node:fs / 网络都被发现;引允许层放行', () => {
    for (const s of [
      '../cli/compose.js',
      '../model/pipeline.js',
      '../adapters/http-transport.js',
      '../budget/gate.js',
      '../scan/scanner.js',
      '../fs/node-fs.js',
      '../paths/other.js',
      'node:fs',
      'node:https',
      'node:child_process',
    ])
      expect(violations('leakscan/x.ts', `import x from '${s}';`), s).toHaveLength(1);
    for (const s of [
      '../ports/leak-fs.js',
      '../util/hash.js',
      '../paths/guard.js',
      './types.js',
      'node:crypto',
    ])
      expect(violations('leakscan/x.ts', `import x from '${s}';`), s).toEqual([]);
  });
  it('负:动态 import / require / import 类型 / export-from 与不可判定的目标都被发现', () => {
    for (const code of [
      "const m = import('node:zlib' as string);",
      "const m = await import('node:zlib');",
      'const m = await import(name);',
      "export * from 'node:zlib';",
      "import z = require('node:zlib');",
      "type T = import('node:zlib').Gzip;",
      'const m = require(name);',
    ])
      expect(violations('leakscan/x.ts', code).length, code).toBeGreaterThan(0);
    // 对照:允许目标的动态形态放行(检出确实来自目标而非形态)
    expect(violations('leakscan/x.ts', "const m = await import('node:crypto');")).toEqual([]);
  });
});
