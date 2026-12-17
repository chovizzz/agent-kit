import { posix } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { srcFiles } from '../helpers/deps.js';

/**
 * KW5 S5.5-a:leakscan/ 只经窄端口(LeakFsPort)读文件;只许引 leakscan/ 自身、ports/、util/、paths/guard,
 * 内置模块只许 node:crypto(摘要)与 node:util/types(只用 isProxy:判别端口抛出的值时不触发 Proxy 陷阱)。不得引 cli/ model/ adapters/ budget/ scan/(旧扫描器行为不被复用也不被改)、fs/ 实现、node:fs、网络。
 */
const ALLOWED = [/^leakscan\//, /^ports\//, /^util\//, /^paths\/guard\.js$/];
const BUILTIN_OK = new Set(['node:crypto', 'node:util/types']);
/**
 * 导入之外的全局能力:环境 / 进程 / 全局 fetch / eval / require。用语法树判标识符引用:
 * 字符串里的 `//`、注释里的字样都不会误判 / 漏判;属性名(`x.fetch`、`{ process: 1 }`)不算引用。
 */
const GLOBAL_NAMES = new Set(['process', 'global', 'globalThis', 'fetch', 'eval', 'require']);
const isMemberName = (n: ts.Identifier): boolean => {
  const p = n.parent;
  return (
    (ts.isPropertyAccessExpression(p) && p.name === n) ||
    (ts.isQualifiedName(p) && p.right === n) ||
    ((ts.isPropertyAssignment(p) ||
      ts.isPropertySignature(p) ||
      ts.isPropertyDeclaration(p) ||
      ts.isMethodDeclaration(p) ||
      ts.isMethodSignature(p) ||
      ts.isEnumMember(p)) &&
      p.name === n)
  );
};
const globalsOf = (code: string): string[] => {
  const sf = ts.createSourceFile('x.ts', code, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const walk = (n: ts.Node): void => {
    if (ts.isIdentifier(n) && GLOBAL_NAMES.has(n.text) && !isMemberName(n)) out.push(n.text);
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return out;
};
/** `compiledOf`(签发词表 -> 编译产物)只许 `leakscan/scan.ts` 取用:其余文件导入 words 模块的该名字 / 整个命名空间都算违规。 */
const COMPILED_OF_USER = 'leakscan/scan.ts';
const compiledOfViolations = (rel: string, code: string): string[] => {
  const sf = ts.createSourceFile('x.ts', code, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const isWords = (spec: ts.Expression | undefined): boolean =>
    spec !== undefined &&
    ts.isStringLiteralLike(spec) &&
    spec.text.startsWith('.') &&
    posix.normalize(posix.join(posix.dirname(rel), spec.text)) === 'leakscan/words.js';
  const walk = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) && isWords(n.moduleSpecifier)) {
      const nb = n.importClause?.namedBindings;
      const names =
        nb !== undefined && ts.isNamedImports(nb)
          ? nb.elements.map((e) => (e.propertyName ?? e.name).text)
          : [];
      if (
        rel !== COMPILED_OF_USER &&
        (names.includes('compiledOf') ||
          (nb !== undefined && ts.isNamespaceImport(nb)) ||
          n.importClause?.name !== undefined)
      )
        out.push(`${rel}: compiledOf`);
    } else if (
      ts.isExportDeclaration(n) &&
      isWords(n.moduleSpecifier) &&
      rel !== COMPILED_OF_USER
    ) {
      const c = n.exportClause;
      if (
        c === undefined ||
        ts.isNamespaceExport(c) ||
        c.elements.some((e) => (e.propertyName ?? e.name).text === 'compiledOf')
      )
        out.push(`${rel}: compiledOf`);
    } else if (rel !== COMPILED_OF_USER) {
      // 动态 import / require / import = require / import 类型:取 words 模块一律违规
      if (
        ts.isCallExpression(n) &&
        (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(n.expression) && n.expression.text === 'require')) &&
        isWords(n.arguments[0])
      )
        out.push(`${rel}: compiledOf`);
      else if (
        ts.isImportEqualsDeclaration(n) &&
        ts.isExternalModuleReference(n.moduleReference) &&
        isWords(n.moduleReference.expression)
      )
        out.push(`${rel}: compiledOf`);
      else if (
        ts.isImportTypeNode(n) &&
        ts.isLiteralTypeNode(n.argument) &&
        isWords(n.argument.literal as ts.Expression)
      )
        out.push(`${rel}: compiledOf`);
    }
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return out;
};
/** 本文件把导入的 `compiledOf`(含 `as` 别名)再导出(`export { compiledOf }` / `export default compiledOf` / `export const x = compiledOf`)。 */
const reexportsCompiledOf = (code: string): boolean => {
  const sf = ts.createSourceFile('x.ts', code, ts.ScriptTarget.Latest, true);
  let bad = false;
  // 导入时起的别名同样算
  const local = new Set(['compiledOf']);
  for (const st of sf.statements) {
    const nb = ts.isImportDeclaration(st) ? st.importClause?.namedBindings : undefined;
    if (nb === undefined || !ts.isNamedImports(nb)) continue;
    for (const e of nb.elements) if (e.propertyName?.text === 'compiledOf') local.add(e.name.text);
  }
  const walk = (n: ts.Node): void => {
    if (
      ts.isExportDeclaration(n) &&
      n.moduleSpecifier === undefined &&
      n.exportClause !== undefined &&
      ts.isNamedExports(n.exportClause) &&
      n.exportClause.elements.some((e) => local.has((e.propertyName ?? e.name).text))
    )
      bad = true;
    if (ts.isExportAssignment(n) && ts.isIdentifier(n.expression) && local.has(n.expression.text))
      bad = true;
    if (
      ts.isVariableStatement(n) &&
      n.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) === true &&
      n.declarationList.declarations.some(
        (d) =>
          d.initializer !== undefined &&
          ts.isIdentifier(d.initializer) &&
          local.has(d.initializer.text),
      )
    )
      bad = true;
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return bad;
};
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
      'errid',
      'match',
      'rules',
      'scan',
      'types',
      'variants',
      'words',
    ])
      expect(names, n).toContain(`leakscan/${n}.ts`);
    expect(files.flatMap((f) => violations(f.rel, f.text))).toEqual([]);
    for (const f of files) expect(globalsOf(f.text), f.rel).toEqual([]);
  });
  it('compiledOf 只被 scan.ts 取用(src 全部文件;命名导入 / 命名空间 / 再导出都算)', () => {
    const all = srcFiles();
    expect(all.length).toBeGreaterThan(50); // 不是空扫
    expect(all.flatMap((f) => compiledOfViolations(f.rel, f.text))).toEqual([]);
    const scan = all.find((f) => f.rel === COMPILED_OF_USER);
    expect(scan?.text).toContain('compiledOf'); // 对照:唯一的使用者确实在用
    expect(reexportsCompiledOf(scan?.text ?? '<missing>')).toBe(false); // 唯一的使用者不得再导出它
  });
  it('负:再导出被发现(命名导出 / 默认导出 / 导出常量);普通使用不算', () => {
    for (const code of [
      "import { compiledOf } from './words.js'; export { compiledOf };",
      "import { compiledOf } from './words.js'; export { compiledOf as get };",
      "import { compiledOf } from './words.js'; export default compiledOf;",
      "import { compiledOf } from './words.js'; export const get = compiledOf;",
      "import { compiledOf as c } from './words.js'; export { c };",
      "import { compiledOf as c } from './words.js'; export const get = c;",
    ])
      expect(reexportsCompiledOf(code), code).toBe(true);
    expect(
      reexportsCompiledOf("import { compiledOf } from './words.js'; const x = compiledOf(v);"),
    ).toBe(false);
  });
  it('负:compiledOf 的各种外部取法都被发现;scan.ts 自己放行', () => {
    for (const code of [
      "import { compiledOf } from './words.js';",
      "import { compiledOf as c } from './words.js';",
      "import * as w from './words.js';",
      "export * from './words.js';",
      "export { compiledOf } from './words.js';",
      "const m = await import('./words.js');",
      "const m = require('./words.js');",
      "import w = require('./words.js');",
      "type T = import('./words.js').CompiledWords;",
    ])
      expect(compiledOfViolations('leakscan/x.ts', code).length, code).toBe(1);
    expect(
      compiledOfViolations('leakscan/scan.ts', "import { compiledOf } from './words.js';"),
    ).toEqual([]);
    // 对照:取别的名字不算
    expect(compiledOfViolations('leakscan/x.ts', "import { tighten } from './words.js';")).toEqual(
      [],
    );
  });
  it('全局能力检查用语法树:字符串里的 // 不会吞掉后面的真实调用;注释 / 字符串 / 属性名里的字样不误报', () => {
    for (const code of [
      'fetch(target);',
      "const marker = '//'; fetch(target);",
      'const t = `//`; globalThis.fetch(x);',
      'const e = process.env.X;',
      "eval('1');",
      'const r = require(name);',
      'const o = { fetch };',
      'global.process.env.X;',
      'global.fetch(x);',
    ])
      expect(globalsOf(code).length, code).toBeGreaterThan(0);
    for (const code of [
      '// fetch(x) process eval',
      '/* globalThis require */ const a = 1;',
      "const s = 'fetch process eval';",
      'const o = { process: 1 }; o.fetch;',
      'class A { fetch() { return 1; } }',
    ])
      expect(globalsOf(code), code).toEqual([]);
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
      'node:util/types',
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
