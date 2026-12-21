/**
 * §21.25 R21-25.12:`[V1.5]` 条款追踪用的真实引用提取器。口径与 `r21-clause-coverage.test.ts` 的 `realClauseRefs` 相同
 * (AST 中真实注册的 `it` / `test`:非 skip / todo、回调体含调用、不在 `if (false)`、外层只有会执行的 describe);
 * 该测试文件是 W0 变异表的变异目标(`test/rsi/v1-w0-mutation-table.ts`),不得改动,所以这里另放一份而不是抽取共用。
 * 本文件只被 `r21-v15-clause-coverage.test.ts` 引用,模块本身不注册任何测试。
 */
import * as path from 'node:path';
import ts from 'typescript';
import { readDir } from '../../src/io/read-fs.js';

export async function testFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readDir(dir)) {
    const p = path.join(dir, e.name);
    if (e.isDirectory) out.push(...(await testFiles(p)));
    else if (e.isFile && /\.test\.(ts|mts|js|mjs)$/.test(e.name)) out.push(p);
  }
  return out;
}

const CLAUSE_RE = /R21-\d+\.\d+a?(?![0-9a-z])/g;

const containsCall = (n: ts.Node): boolean => {
  let found = false;
  const visit = (x: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(x) || ts.isNewExpression(x)) found = true;
    else ts.forEachChild(x, visit);
  };
  visit(n);
  return found;
};

/** 祖先里有 `if (false)` / `if (0)` 的 then 分支 */
const inDeadBranch = (n: ts.Node): boolean => {
  for (let p: ts.Node | undefined = n.parent, child: ts.Node = n; p; child = p, p = p.parent) {
    if (ts.isIfStatement(p) && p.thenStatement === child) {
      const c = p.expression;
      if (c.kind === ts.SyntaxKind.FalseKeyword) return true;
      if (ts.isNumericLiteral(c) && c.text === '0') return true;
    }
  }
  return false;
};

const LIVE_SUITE_MODIFIERS = new Set(['concurrent', 'sequential', 'shuffle', 'each', 'for']);

/** `describe(...)` / `describe.each(t)(...)` 这类会执行回调的 suite;`.skip` / `.todo` / `.skipIf` 等一律不算 */
const isLiveSuiteCall = (call: ts.CallExpression): boolean => {
  let e: ts.Expression = call.expression;
  if (ts.isCallExpression(e)) e = e.expression;
  while (ts.isPropertyAccessExpression(e)) {
    if (!LIVE_SUITE_MODIFIERS.has(e.name.text)) return false;
    e = e.expression;
  }
  return ts.isIdentifier(e) && e.text === 'describe';
};

/** 真实注册:外层每一个函数都必须是会执行的 describe 回调(未调用的函数、跳过的 suite、其它回调里的 it 都不算) */
const inRegisteredContext = (n: ts.Node): boolean => {
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
    if (!ts.isFunctionLike(p)) continue;
    const call = p.parent;
    if (!ts.isCallExpression(call) || !call.arguments.some((a) => a === p)) return false;
    if (!isLiveSuiteCall(call)) return false;
  }
  return true;
};

/**
 * AST 提取「真实」的 R21 条款引用。条款号后面不得紧跟数字或字母(`R21-4.4` 不匹配 `R21-4.4a`)。
 */
export function realClauseRefs(src: string): Set<string> {
  const out = new Set<string>();
  const sf = ts.createSourceFile('x.test.ts', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const visit = (n: ts.Node): void => {
    if (
      ts.isCallExpression(n) &&
      ts.isIdentifier(n.expression) &&
      (n.expression.text === 'it' || n.expression.text === 'test')
    ) {
      const [title, cb] = n.arguments;
      if (
        title !== undefined &&
        ts.isStringLiteralLike(title) &&
        cb !== undefined &&
        (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) &&
        containsCall(cb.body) &&
        !inDeadBranch(n) &&
        inRegisteredContext(n)
      ) {
        for (const c of title.text.matchAll(CLAUSE_RE)) out.add(c[0]);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}
