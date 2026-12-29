// 取一份 `.ts` 源码里的模块说明符,解析交给 TypeScript 自己,收集范围与编译器沿源文件走的一致:
// 导入与转出声明(含纯副作用导入、只导类型)、类型位置的 import()、动态 import()。
// packages/kw/scripts/ 下只有本文件可以用 typescript。`pack-gate.mjs` 不静态引本文件,由 `pack-cli.mjs` 注入:
// 发布前置在装依赖之前运行,并静态引到 pack-gate。
import ts from 'typescript';
import { PackGateError } from './pack-gate.mjs';

const refuse = () => new PackGateError('expected:worker_closure');

/**
 * 按出现顺序返回说明符(不去重,不分相对与裸名)。下列情形抛 `PackGateError`,不猜:说明符不是字符串字面量;
 * 出现本函数不收、但编译器会跟的写法(`import x = require(…)`、三斜线文件引用、相对路径的 `declare module`)。
 * @param {string} fileName @param {string} text
 */
export function moduleSpecifiers(fileName, text) {
  const source = ts.createSourceFile(
    fileName,
    text,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TS,
  );
  if (
    source.referencedFiles.length > 0 ||
    source.typeReferenceDirectives.some((r) => r.fileName.startsWith('.'))
  )
    throw refuse();
  /** @type {string[]} */
  const out = [];
  const take = (/** @type {import('typescript').Node | undefined} */ n) => {
    if (n === undefined || !ts.isStringLiteralLike(n)) throw refuse();
    out.push(n.text);
  };
  const visit = (/** @type {import('typescript').Node} */ node) => {
    if (ts.isImportDeclaration(node)) take(node.moduleSpecifier);
    else if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier !== undefined) take(node.moduleSpecifier);
    } else if (ts.isImportTypeNode(node))
      take(ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined);
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)
      take(node.arguments[0]);
    else if (ts.isImportEqualsDeclaration(node)) {
      if (ts.isExternalModuleReference(node.moduleReference)) throw refuse();
    } else if (
      ts.isModuleDeclaration(node) &&
      ts.isStringLiteral(node.name) &&
      node.name.text.startsWith('.')
    )
      throw refuse();
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}
