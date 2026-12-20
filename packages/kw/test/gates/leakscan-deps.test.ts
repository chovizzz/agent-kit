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

/**
 * KW5 S5.5-b:封存层的出入口约束。
 * - `seal.ts`(`sealRun`)只许 leakscan/ 内部导入;S5.5-c 落地时只放行其启动器一个文件(此处列表届时增加一项,不得更多);
 * - `atomic.ts`(「写全 + fsync + link 不覆盖」两步原语)只许 `seal.ts` 与 `reference.ts` 导入:它不对外成为「提交 PASS」入口;
 * - `sealedInternals`(句柄登记表里的内部数据)只许 `reference.ts` 取用;发布字节只许来自 `openSealed`。
 */
const SEAL_IMPORTERS_OUTSIDE_LEAKSCAN: readonly string[] = [];
/** 某文件从目标模块导入 / 再导出的绑定名;命名空间、默认、副作用、动态、require、import 类型一律记为 `*`。 */
const bindingsFrom = (rel: string, code: string, target: string): string[] => {
  const sf = ts.createSourceFile('x.ts', code, ts.ScriptTarget.Latest, true);
  const hits = (spec: ts.Node | undefined): boolean =>
    spec !== undefined &&
    ts.isStringLiteralLike(spec) &&
    spec.text.startsWith('.') &&
    targetOf(rel, spec.text) === target;
  const out: string[] = [];
  const walk = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) && hits(n.moduleSpecifier)) {
      const c = n.importClause;
      const nb = c?.namedBindings;
      if (c === undefined || c.name !== undefined || (nb !== undefined && ts.isNamespaceImport(nb)))
        out.push('*');
      if (nb !== undefined && ts.isNamedImports(nb))
        for (const e of nb.elements) out.push((e.propertyName ?? e.name).text);
    } else if (ts.isExportDeclaration(n) && hits(n.moduleSpecifier)) {
      const c = n.exportClause;
      if (c === undefined || ts.isNamespaceExport(c)) out.push('*');
      else for (const e of c.elements) out.push((e.propertyName ?? e.name).text);
    } else if (
      ts.isCallExpression(n) &&
      (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(n.expression) && n.expression.text === 'require')) &&
      hits(n.arguments[0])
    )
      out.push('*');
    else if (
      ts.isImportEqualsDeclaration(n) &&
      ts.isExternalModuleReference(n.moduleReference) &&
      hits(n.moduleReference.expression)
    )
      out.push('*');
    else if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument) && hits(n.argument.literal))
      out.push('*');
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return out;
};
/** 某文件导出的**值**名字(函数 / 类 / 变量 / `export { }`;`export type` 与接口、类型别名不算)。 */
const exportedValues = (code: string): string[] => {
  const sf = ts.createSourceFile('x.ts', code, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const exported = (n: ts.Node): boolean =>
    ts.canHaveModifiers(n) &&
    (ts.getModifiers(n) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && exported(st) && st.name !== undefined)
      out.push(st.name.text);
    else if (ts.isClassDeclaration(st) && exported(st) && st.name !== undefined)
      out.push(st.name.text);
    else if (ts.isVariableStatement(st) && exported(st))
      for (const d of st.declarationList.declarations)
        if (ts.isIdentifier(d.name)) out.push(d.name.text);
    if (
      ts.isExportDeclaration(st) &&
      !st.isTypeOnly &&
      st.exportClause !== undefined &&
      ts.isNamedExports(st.exportClause)
    )
      for (const e of st.exportClause.elements) if (!e.isTypeOnly) out.push(e.name.text);
  }
  return out.sort();
};

describe('依赖闸:封存层(KW5 S5.5-b)', () => {
  const all = srcFiles();
  const lk = all.filter((f) => f.rel.startsWith('leakscan/'));
  const importersOf = (target: string): Array<{ rel: string; names: string[] }> =>
    all
      .map((f) => ({ rel: f.rel, names: bindingsFrom(f.rel, f.text, target) }))
      .filter((x) => x.names.length > 0);

  it('封存层各模块都在,依赖零违规(沿用 a 块的允许层)', () => {
    const names = lk.map((f) => f.rel);
    for (const n of [
      'atomic',
      'control',
      'freeze',
      'fsio',
      'records',
      'reference',
      'seal',
      'sealed-run',
    ])
      expect(names, n).toContain(`leakscan/${n}.ts`);
    expect(lk.flatMap((f) => violations(f.rel, f.text))).toEqual([]);
    for (const f of lk) expect(globalsOf(f.text), f.rel).toEqual([]);
  });

  it('seal.ts 只被 leakscan/ 之外的受控文件导入(目前没有任何一个);对外只导出 sealRun', () => {
    const outside = importersOf('leakscan/seal.js')
      .map((x) => x.rel)
      .filter((r) => !r.startsWith('leakscan/'));
    expect(outside).toEqual([...SEAL_IMPORTERS_OUTSIDE_LEAKSCAN]);
    const seal = all.find((f) => f.rel === 'leakscan/seal.ts');
    expect(exportedValues(seal?.text ?? '<missing>')).toEqual(['sealRun']);
  });

  it('atomic.ts 只被 seal.ts 与 reference.ts 导入;它们确实在用(对照)', () => {
    const who = importersOf('leakscan/atomic.js');
    expect(who.map((x) => x.rel).sort()).toEqual(['leakscan/reference.ts', 'leakscan/seal.ts']);
    expect(who.every((x) => x.names.includes('publish') && x.names.includes('prepare'))).toBe(true);
  });

  it('sealedInternals 只被 reference.ts 取用;命名空间 / 默认 / 动态取法都算', () => {
    const who = importersOf('leakscan/sealed-run.js');
    const bad = who.filter(
      (x) =>
        x.rel !== 'leakscan/reference.ts' &&
        (x.names.includes('sealedInternals') || x.names.includes('*')),
    );
    expect(bad).toEqual([]);
    expect(who.find((x) => x.rel === 'leakscan/reference.ts')?.names).toContain('sealedInternals');
  });

  it('负:各种导入形态都被 bindingsFrom 发现;无关模块不算', () => {
    const t = 'leakscan/atomic.js';
    for (const code of [
      "import { publish } from './atomic.js';",
      "import { publish as p } from './atomic.js';",
      "import * as a from './atomic.js';",
      "import a from './atomic.js';",
      "import './atomic.js';",
      "export * from './atomic.js';",
      "export { publish } from './atomic.js';",
      "const m = await import('./atomic.js');",
      "const m = require('./atomic.js');",
      "import m = require('./atomic.js');",
      "type T = import('./atomic.js').Prepared;",
    ])
      expect(bindingsFrom('leakscan/x.ts', code, t).length, code).toBeGreaterThan(0);
    expect(bindingsFrom('leakscan/x.ts', "import { x } from './types.js';", t)).toEqual([]);
    expect(bindingsFrom('cli/x.ts', "import { publish } from '../leakscan/atomic.js';", t)).toEqual(
      ['publish'],
    );
  });

  it('负:exportedValues 把导出的函数 / 常量 / 类 / export { } 都算作值;类型不算', () => {
    expect(
      exportedValues(
        'export function a() {}\nexport const b = 1;\nexport class C {}\nconst d = 2;\nexport { d };\nexport type T = 1;\nexport interface I {}\nexport type { T as U };',
      ),
    ).toEqual(['C', 'a', 'b', 'd']);
  });
});

/**
 * KW5 S5.5-b(修复单 1,M):受限绑定不得被再导出——`atomic.ts` 的全部值、`sealedInternals`、`sealRun` 只许被直接导入使用。
 * 非类型的 `export * from` / 命名空间转导出 / 具名转导出,以及「先导入再 `export { x }` / `export default x` / `export const y = x`」都算违规;
 * 纯类型再导出(`export type { }`、`export { type X }`)不算。
 */
const restrictedReexports = (
  rel: string,
  code: string,
  target: string,
  names: readonly string[] | '*',
): string[] => {
  const sf = ts.createSourceFile('x.ts', code, ts.ScriptTarget.Latest, true);
  const hits = (spec: ts.Node | undefined): boolean =>
    spec !== undefined &&
    ts.isStringLiteralLike(spec) &&
    spec.text.startsWith('.') &&
    targetOf(rel, spec.text) === target;
  const restricted = (n: string): boolean => names === '*' || names.includes(n);
  const out: string[] = [];
  const local = new Set<string>();
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !hits(st.moduleSpecifier)) continue;
    const c = st.importClause;
    if (c === undefined || c.isTypeOnly) continue;
    if (c.name !== undefined) local.add(c.name.text);
    const nb = c.namedBindings;
    if (nb !== undefined && ts.isNamespaceImport(nb)) local.add(nb.name.text);
    else if (nb !== undefined && ts.isNamedImports(nb))
      for (const e of nb.elements)
        if (!e.isTypeOnly && restricted((e.propertyName ?? e.name).text)) local.add(e.name.text);
  }
  const rooted = (e: ts.Expression): boolean => {
    let x: ts.Expression = e;
    // 属性 / 下标访问,以及不改变运行时值的语法包装(括号、as、satisfies、!、<T>)都剥掉再看根
    while (
      ts.isPropertyAccessExpression(x) ||
      ts.isElementAccessExpression(x) ||
      ts.isParenthesizedExpression(x) ||
      ts.isAsExpression(x) ||
      ts.isSatisfiesExpression(x) ||
      ts.isNonNullExpression(x) ||
      ts.isTypeAssertionExpression(x)
    )
      x = x.expression;
    return ts.isIdentifier(x) && local.has(x.text);
  };
  for (const st of sf.statements) {
    if (ts.isExportDeclaration(st) && !st.isTypeOnly) {
      const c = st.exportClause;
      if (hits(st.moduleSpecifier)) {
        if (c === undefined || ts.isNamespaceExport(c)) out.push(`${rel}: export * / namespace`);
        else
          for (const e of c.elements)
            if (!e.isTypeOnly && restricted((e.propertyName ?? e.name).text))
              out.push(`${rel}: export { ${(e.propertyName ?? e.name).text} }`);
      } else if (st.moduleSpecifier === undefined && c !== undefined && ts.isNamedExports(c)) {
        for (const e of c.elements)
          if (!e.isTypeOnly && local.has((e.propertyName ?? e.name).text))
            out.push(`${rel}: export { ${(e.propertyName ?? e.name).text} }`);
      }
    } else if (ts.isExportAssignment(st) && rooted(st.expression))
      out.push(`${rel}: export default`);
    else if (
      ts.isVariableStatement(st) &&
      st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) === true
    )
      for (const d of st.declarationList.declarations)
        if (d.initializer !== undefined && rooted(d.initializer)) out.push(`${rel}: export const`);
  }
  return out;
};

describe('依赖闸:受限模块不得被再导出（KW5 S5.5-b 修复单 1）', () => {
  const all = srcFiles();
  const RESTRICTED: Array<[string, readonly string[] | '*']> = [
    ['leakscan/atomic.js', '*'],
    ['leakscan/seal.js', '*'],
    ['leakscan/sealed-run.js', ['sealedInternals']],
  ];
  it('src 全部文件:没有任何对受限绑定的非类型再导出', () => {
    expect(all.length).toBeGreaterThan(50); // 不是空扫
    for (const [t, names] of RESTRICTED)
      expect(
        all.flatMap((f) => restrictedReexports(f.rel, f.text, t, names)),
        t,
      ).toEqual([]);
    // 对照:合法的直接使用者确实存在(检出器没有因为目标写错而空转)
    const ref = all.find((f) => f.rel === 'leakscan/reference.ts');
    expect(ref?.text).toContain("from './atomic.js'");
  });
  it('负:各种再导出写法都被发现;纯类型再导出与无关绑定不算', () => {
    const t = 'leakscan/atomic.js';
    for (const code of [
      "export * from './atomic.js';",
      "export * as a from './atomic.js';",
      "export { publish } from './atomic.js';",
      "export { publish as p } from './atomic.js';",
      "import { publish } from './atomic.js'; export { publish };",
      "import { publish as p } from './atomic.js'; export { p };",
      "import { publish } from './atomic.js'; export const p = (publish);",
      "import { publish } from './atomic.js'; export const p = publish as unknown;",
      "import { publish } from './atomic.js'; export default publish!;",
      "import * as a from './atomic.js'; export { a };",
      "import a from './atomic.js'; export default a;",
      "import * as a from './atomic.js'; export const f = a.publish;",
      "import { publish } from './atomic.js'; export const f = publish;",
    ])
      expect(restrictedReexports('leakscan/x.ts', code, t, '*').length, code).toBeGreaterThan(0);
    for (const code of [
      "export type { Prepared } from './atomic.js';",
      "export { type Prepared } from './atomic.js';",
      "import type { Prepared } from './atomic.js'; export type { Prepared };",
      "import { publish } from './atomic.js'; export const f = () => publish;",
      "import { x } from './types.js'; export { x };",
    ])
      expect(restrictedReexports('leakscan/x.ts', code, t, '*'), code).toEqual([]);
  });
  it('负:按名字受限的模块只拦受限名字;export * 一律拦', () => {
    const t = 'leakscan/sealed-run.js';
    const only = ['sealedInternals'];
    expect(
      restrictedReexports(
        'leakscan/x.ts',
        "export { sealedInternals } from './sealed-run.js';",
        t,
        only,
      ).length,
    ).toBe(1);
    expect(
      restrictedReexports(
        'leakscan/x.ts',
        "export { openSealed } from './sealed-run.js';",
        t,
        only,
      ),
    ).toEqual([]);
    expect(
      restrictedReexports('leakscan/x.ts', "export * from './sealed-run.js';", t, only).length,
    ).toBe(1);
  });
});

describe('依赖闸:第二遍读取预算与扫描共用同一份归一化上限（KW5 S5.5-b 修复单 1）', () => {
  const all = srcFiles();
  const ref = all.find((f) => f.rel === 'leakscan/reference.ts');
  const scan = all.find((f) => f.rel === 'leakscan/scan.ts');
  it('reference.ts 经 effectiveLimits 取有效上限,不自己导入缺省值或 tighten', () => {
    const fromScan = bindingsFrom(
      'leakscan/reference.ts',
      ref?.text ?? '<missing>',
      'leakscan/scan.js',
    );
    expect(fromScan).toContain('effectiveLimits');
    expect(fromScan).not.toContain('DEFAULT_SCAN_LIMITS');
    expect(
      bindingsFrom('leakscan/reference.ts', ref?.text ?? '', 'leakscan/words.js'),
    ).not.toContain('tighten');
    expect(exportedValues(scan?.text ?? '<missing>')).toContain('effectiveLimits');
    // scan.ts 自己也经它取有效上限(两遍同源)
    expect(scan?.text).toContain('effectiveLimits(i.limits)');
  });
  it('负:检出器能发现自抄缺省值 / 直接 tighten 的写法', () => {
    expect(
      bindingsFrom(
        'leakscan/reference.ts',
        "import { DEFAULT_SCAN_LIMITS } from './scan.js';",
        'leakscan/scan.js',
      ),
    ).toContain('DEFAULT_SCAN_LIMITS');
    expect(
      bindingsFrom(
        'leakscan/reference.ts',
        "import { tighten } from './words.js';",
        'leakscan/words.js',
      ),
    ).toContain('tighten');
  });
});

/**
 * KW5 S5.5-c2(CONTRACT §19.20):
 * - `markerOnlyVocabulary`(仅标记词表,非生产词表)只许 `leakscan/selftest.ts` 导入;
 * - `cli/` 对 `leakscan/` 的导入只有 `leakscan/runner.ts`(`runSealed` / `verifySealed` / 脱敏映射 / 见证构造);`seal.ts` 仍无 leakscan/ 之外的导入者;
 * - 自测 / 编排器守同一份依赖面(`leakscan/` 不引 adapters / cli / model / budget),且生产调用校验词表来自生产签发。
 */
describe('依赖闸:自测 / 编排器 / CLI(KW5 S5.5-c2)', () => {
  const all = srcFiles();
  const importersOfName = (target: string, name: string): string[] =>
    all
      .filter((f) => {
        const b = bindingsFrom(f.rel, f.text, target);
        return b.includes(name) || b.includes('*');
      })
      .map((f) => f.rel)
      .sort();
  /** `cli/` 下某文件对 `leakscan/` 的全部导入目标。 */
  const leakTargets = (rel: string, code: string): string[] =>
    specsOf(code)
      .filter((s) => s.startsWith('.'))
      .map((s) => targetOf(rel, s))
      .filter((t) => /^leakscan\//.test(t));

  it('markerOnlyVocabulary 只被 leakscan/selftest.ts 取用;words.ts 自己定义;selftest.ts 确实在用(对照)', () => {
    expect(importersOfName('leakscan/words.js', 'markerOnlyVocabulary')).toEqual([
      'leakscan/selftest.ts',
    ]);
    const words = all.find((f) => f.rel === 'leakscan/words.ts');
    expect(exportedValues(words?.text ?? '<missing>')).toContain('markerOnlyVocabulary');
    // 不得被再导出(受限绑定的再导出同样违规)
    for (const f of all)
      expect(
        restrictedReexports(f.rel, f.text, 'leakscan/words.js', ['markerOnlyVocabulary']),
      ).toEqual([]);
  });
  it('负:各种取法都被发现(命名 / 别名 / 命名空间 / 动态 / require);无关名字与其他模块不算', () => {
    const t = 'leakscan/words.js';
    const named = (rel: string, code: string): boolean => {
      const b = bindingsFrom(rel, code, t);
      return b.includes('markerOnlyVocabulary') || b.includes('*');
    };
    for (const code of [
      "import { markerOnlyVocabulary } from './words.js';",
      "import { markerOnlyVocabulary as m } from './words.js';",
      "import * as w from './words.js';",
      "export { markerOnlyVocabulary } from './words.js';",
      "const m = await import('./words.js');",
      "const m = require('./words.js');",
    ])
      expect(named('leakscan/runner.ts', code), code).toBe(true);
    expect(named('leakscan/runner.ts', "import { loadWordSources } from './words.js';")).toBe(
      false,
    );
    expect(named('leakscan/runner.ts', "import { markerOnlyVocabulary } from './types.js';")).toBe(
      false,
    );
  });

  it('cli/ 对 leakscan/ 的导入只有 leakscan/runner.js(host.ts / leak-scan.ts / bin.ts);seal.ts 在 leakscan/ 之外无导入者', () => {
    const cli = all.filter((f) => f.rel.startsWith('cli/'));
    const used = new Set(cli.flatMap((f) => leakTargets(f.rel, f.text)));
    // KW5 A2(§19.26-wa2):外壳自己核验登记根,另允许 registry-root.js;W6:合成批受闸入口(子进程一侧)经 cli/attempt-wire.ts 再核一次——引用者恰这两处
    expect([...used].sort()).toEqual(['leakscan/registry-root.js', 'leakscan/runner.js']);
    expect(
      cli
        .filter((f) => leakTargets(f.rel, f.text).includes('leakscan/registry-root.js'))
        .map((f) => f.rel),
    ).toEqual(['cli/attempt-wire.ts', 'cli/leak-scan.ts']);
    expect(cli.filter((f) => leakTargets(f.rel, f.text).length > 0).map((f) => f.rel)).toEqual(
      expect.arrayContaining(['cli/bin.ts', 'cli/host.ts', 'cli/leak-scan.ts']),
    );
    expect(
      all
        .filter(
          (f) =>
            !f.rel.startsWith('leakscan/') &&
            bindingsFrom(f.rel, f.text, 'leakscan/seal.js').length > 0,
        )
        .map((f) => f.rel),
    ).toEqual([]);
  });
  it('负:cli/ 引 leakscan 的别的模块(seal / words / scan / selftest)被发现;runner 放行', () => {
    for (const m of ['seal', 'words', 'scan', 'selftest', 'sealed-run', 'types'])
      expect(leakTargets('cli/x.ts', `import { a } from '../leakscan/${m}.js';`), m).toEqual([
        `leakscan/${m}.js`,
      ]);
    expect(leakTargets('cli/x.ts', "import { a } from '../leakscan/runner.js';")).toEqual([
      'leakscan/runner.js',
    ]);
    expect(leakTargets('cli/x.ts', "import { a } from '../util/hash.js';")).toEqual([]);
  });

  it('selftest.ts / runner.ts 在场,依赖零违规(不引 adapters / cli / model / budget),不读全局 process / env', () => {
    const files = all.filter((f) => ['leakscan/selftest.ts', 'leakscan/runner.ts'].includes(f.rel));
    expect(files.map((f) => f.rel).sort()).toEqual(['leakscan/runner.ts', 'leakscan/selftest.ts']);
    expect(files.flatMap((f) => violations(f.rel, f.text))).toEqual([]);
    for (const f of files) expect(globalsOf(f.text), f.rel).toEqual([]);
    for (const s of [
      '../adapters/capture-spawn.js',
      '../adapters/capture-probe.js',
      '../cli/leak-scan.js',
      '../model/pipeline.js',
      '../budget/gate.js',
    ])
      for (const rel of ['leakscan/selftest.ts', 'leakscan/runner.ts'])
        expect(violations(rel, `import x from '${s}';`), `${rel} ${s}`).toHaveLength(1);
  });

  it('生产调用校验词表来自生产签发:seal.ts 与 runner.ts 都用 isProductionVocab', () => {
    for (const rel of ['leakscan/seal.ts', 'leakscan/runner.ts'])
      expect(
        bindingsFrom(rel, all.find((f) => f.rel === rel)?.text ?? '', 'leakscan/words.js'),
        rel,
      ).toContain('isProductionVocab');
    // 负:检出器对「不引它」的文件给空
    expect(
      bindingsFrom(
        'leakscan/x.ts',
        "import { loadWordSources } from './words.js';",
        'leakscan/words.js',
      ),
    ).not.toContain('isProductionVocab');
  });
});
