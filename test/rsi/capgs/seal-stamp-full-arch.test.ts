/**
 * CAP-GS B(契约 W0-48 占位号):`seal_stamp_all_producers` 的**全量档**架构闸(AST,扫整个 `src/**`;`b-entry-stamp-arch.test.ts` 的 B2 档只扫两个目录)。
 *
 * 条目事件日只有两个来源:`SealRegion.stampFirst`(生产的命令 / worker 装配全部给 `seal`)与 `unsealedEntryTime`(Q-b 的唯一白名单例外:
 * `rsi auto clear` 缩减入口,无 `.state` 访问权,方向 = 减影响)。本文件把「全产生者」落成五道闸,每道都有虚拟违规源码的反例(检查器不是恒真):
 *  1 装配闸:凡带 `ApplyDeps` / `RollbackDeps` / `StepDeps` 类型标注的对象字面量构造点,顶层必须有 `seal`(含条件展开的透传);
 *    构造点集合精确登记;**无 seal 的例外恰一项:`src/rsi/personal/clear.ts:rd`**,且不得带 `growth`(无增影响端口 ⇒ 增影响事件恒 `unwired` 拒绝);
 *  2 产生者管线文件闸:`src/**` 里出现 `idem_key` / `dim: '` / `unsealedEntryTime` / `stampFirst` 记号的文件集合精确登记;登记文件的时钟调用数逐文件钉死;
 *    条目形对象字面量(同时有 `dim` 与 `at`)只许出现在登记的文件(5 个产生 / 派生文件 + 1 个 schema 定义);
 *  3 汇点调用点:`transition(` / `newRecord(` / `unsealedEntryTime(` 的调用点(按真实本地名解析别名 / 命名空间,引用与再导出也算)精确登记到「文件:函数」;
 *  4 取时来源数据流:汇点调用点的 `now` 标识符,在所在函数内所有赋值右值只能是 `stampFirst(...)` / `region === null ? unsealedEntryTime(...) : stampFirst(...)` /
 *    终态回退 `<记录条目>?.at ?? '<字面量>'`;任何别的右值(含时钟调用、普通标识符别名)= 红;
 *  5 内联字面量:对 `applyEvent` / `startRollback` 等入口不得内联对象字面量作为第一实参(必须经带类型标注的构造点,才进得了闸 1)。
 * 已知残余:无标注的字面量先赋给变量再传入的构造点不在闸 1 内,由 `capgs-wiring.test.ts` 的真装配反向计数兜底。
 */
import * as path from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { readDir, readTextSync } from '../../../src/io/read-fs.js';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import { ROOT } from '../closure-util.js';

// 全树 AST 扫描;验证机高负载时默认 20s 不够,只放宽本文件时限,断言不变(同 d3c-arch)
vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS });

const parse = (file: string, text: string): ts.SourceFile =>
  ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

async function walkTs(dir: string, out: string[] = []): Promise<string[]> {
  for (const e of await readDir(dir)) {
    const p = path.join(dir, e.name);
    if (e.isDirectory) await walkTs(p, out);
    else if (e.isFile && p.endsWith('.ts')) out.push(p);
  }
  return out;
}
const rel = (abs: string): string => path.relative(ROOT, abs).split(path.sep).join('/');

interface Src {
  readonly file: string;
  readonly text: string;
}
async function loadSrc(): Promise<Src[]> {
  const files = await walkTs(path.join(ROOT, 'src'));
  return files.map((f) => ({ file: rel(f), text: readTextSync(f) }));
}

// ---------------------------------------------------------------------------
// AST 小工具
// ---------------------------------------------------------------------------
function unwrap(n: ts.Expression): ts.Expression {
  let cur = n;
  for (;;) {
    if (ts.isParenthesizedExpression(cur)) cur = cur.expression;
    else if (ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur)) cur = cur.expression;
    else if (ts.isNonNullExpression(cur)) cur = cur.expression;
    else return cur;
  }
}
const isFnLike = (n: ts.Node): n is ts.FunctionLikeDeclaration =>
  ts.isFunctionDeclaration(n) ||
  ts.isFunctionExpression(n) ||
  ts.isArrowFunction(n) ||
  ts.isMethodDeclaration(n);

/** 最近的有名字的外层函数名(匿名回调继续向外找);没有 = `<top>` */
function enclosingName(node: ts.Node): string {
  for (let p: ts.Node | undefined = node.parent; p !== undefined; p = p.parent) {
    if ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) && p.name !== undefined) {
      if (ts.isIdentifier(p.name)) return p.name.text;
    }
    if (ts.isFunctionExpression(p) || ts.isArrowFunction(p)) {
      const q = p.parent;
      if (ts.isVariableDeclaration(q) && ts.isIdentifier(q.name)) return q.name.text;
      if (ts.isPropertyAssignment(q) && ts.isIdentifier(q.name)) return q.name.text;
    }
  }
  return '<top>';
}

/** 与 `b-entry-stamp-arch.test.ts` 的 `clockCalls` 同判据:`X.now()` / 裸 `now()` / 无参 `new Date()` */
export function clockLines(file: string, text: string): number[] {
  const sf = parse(file, text);
  const out: number[] = [];
  const line = (n: ts.Node): number => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const e = n.expression;
      if (ts.isPropertyAccessExpression(e) && e.name.text === 'now') out.push(line(n));
      else if (ts.isIdentifier(e) && e.text === 'now') out.push(line(n));
    } else if (
      ts.isNewExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === 'Date' &&
      (n.arguments === undefined || n.arguments.length === 0)
    ) {
      out.push(line(n));
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** 不在名为 `method` 的方法体内的时钟调用行 */
export function clockLinesOutsideMethod(file: string, text: string, method: string): number[] {
  const sf = parse(file, text);
  const ranges: [number, number][] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isMethodDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === method) {
      ranges.push([
        sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
        sf.getLineAndCharacterOfPosition(n.getEnd()).line + 1,
      ]);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return clockLines(file, text).filter((l) => !ranges.some(([a, b]) => l >= a && l <= b));
}

// ---------------------------------------------------------------------------
// 闸 2:产生者管线文件
// ---------------------------------------------------------------------------
export const PIPELINE_MARKER_RE = /idem_key|dim: '|unsealedEntryTime|stampFirst/;
/** 精确登记(28 个):含这些记号的文件 = 条目 / 带键审计 / 取时的相关文件。新增含记号的文件 = 红,必须先登记并说明取时来源 */
export const ENTRY_PIPELINE_FILES: readonly string[] = [
  'src/contracts/rsi-personal.ts',
  'src/contracts/rsi-store.ts',
  'src/rsi/assemble-personal.ts',
  'src/rsi/assemble-write.ts',
  'src/rsi/auto/write/veto.ts',
  'src/rsi/personal/candidate-apply.ts',
  'src/rsi/personal/candidate-ports.ts',
  'src/rsi/personal/candidate-record.ts',
  'src/rsi/personal/candidate-step.ts',
  'src/rsi/personal/creation-audit-settle.ts',
  'src/rsi/personal/creation-audit.ts',
  'src/rsi/personal/effects-recover.ts',
  'src/rsi/personal/entry-stamp.ts',
  'src/rsi/personal/ids.ts',
  'src/rsi/personal/judge-reduce.ts',
  'src/rsi/personal/rollback.ts',
  'src/rsi/personal/terminal-effects.ts',
  'src/rsi/personal/transition-table.ts',
  'src/rsi/personal/transition.ts',
  'src/rsi/store/apply-once.ts',
  'src/rsi/store/audit-appender.ts',
  // CAP-AS(W0-47)审计补扫:只读权威源派生的转移条目行、按键补追加,时间一律沿用派生行原有的 `at`(只读 `utcDay(r.row.at)` 与水位线比较),本文件零时钟调用、不构造条目
  'src/rsi/store/audit-sweep.ts',
  'src/rsi/store/audit-classify.ts',
  'src/rsi/store/compact-plan.ts',
  'src/rsi/store/creation-audit-sink.ts',
  'src/rsi/store/ports.ts',
  'src/rsi/store/reconcile-source.ts',
  'src/rsi/store/seal.ts',
];
/** 登记文件里的时钟调用数(未列 = 0)。candidate-step 的 5 处与 rollback 的 3 处不取条目事件日(旧绊线另钉);entry-stamp 的 1 处是 `unsealedEntryTime` */
export const CLOCK_PINS: Readonly<Record<string, number>> = {
  'src/rsi/personal/candidate-step.ts': 5,
  'src/rsi/personal/rollback.ts': 3,
  'src/rsi/personal/entry-stamp.ts': 1,
};
/** 不钉时钟数的登记文件(只含 `stampFirst` 包装 / 观察行 / 凭据时间,与条目事件日无关)与「只许在 stampFirst 内取时」的文件 */
const CLOCK_EXEMPT: ReadonlySet<string> = new Set([
  'src/rsi/assemble-personal.ts',
  'src/rsi/assemble-write.ts',
  'src/rsi/personal/judge-reduce.ts',
  'src/rsi/store/seal.ts',
]);
/** 条目形对象字面量(同时有 `dim` 与 `at` 属性)允许出现的文件 */
export const ENTRY_SHAPED_ALLOWED: readonly string[] = [
  // schema 定义(`z.strictObject({ dim, at, … })`),不是产生者
  'src/contracts/rsi-personal.ts',
  'src/rsi/personal/candidate-record.ts',
  'src/rsi/personal/creation-audit.ts',
  'src/rsi/personal/terminal-effects.ts',
  'src/rsi/personal/transition-table.ts',
  'src/rsi/personal/transition.ts',
];

export function entryShapedLiteralLines(file: string, text: string): number[] {
  const sf = parse(file, text);
  const out: number[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isObjectLiteralExpression(n)) {
      const names = new Set<string>();
      for (const p of n.properties) {
        if (
          (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) &&
          (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))
        ) {
          names.add(p.name.text);
        }
      }
      if (names.has('dim') && names.has('at')) {
        out.push(sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

// ---------------------------------------------------------------------------
// 闸 3:汇点调用点
// ---------------------------------------------------------------------------
interface Site {
  readonly fn: string;
  readonly line: number;
}
/** 只是属性名 / 成员名(不是对变量的引用)的标识符 */
function isNameOnly(n: ts.Identifier): boolean {
  const p = n.parent;
  return (
    (ts.isPropertyAccessExpression(p) && p.name === n) ||
    (ts.isPropertyAssignment(p) && p.name === n) ||
    (ts.isMethodDeclaration(p) && p.name === n) ||
    (ts.isPropertySignature(p) && p.name === n) ||
    (ts.isBindingElement(p) && p.propertyName === n)
  );
}

/**
 * `target` 是从名为 `<module>.js` 的模块导入的符号:按真实本地名(别名 / 命名空间)找调用点;
 * 非调用的引用(`const t = target`、作参数传递)记为 `<ref>`,再导出记为 `<re-export>`,动态导入记为 `<dynamic-import>`。
 */
export function sinkSites(file: string, text: string, target: string, module: string): Site[] {
  const sf = parse(file, text);
  const modRe = new RegExp(`(^|/)${module}\\.js$`);
  const locals = new Set<string>();
  const namespaces = new Set<string>();
  const out: Site[] = [];
  const line = (n: ts.Node): number => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  for (const st of sf.statements) {
    if (
      ts.isImportDeclaration(st) &&
      ts.isStringLiteral(st.moduleSpecifier) &&
      modRe.test(st.moduleSpecifier.text)
    ) {
      const nb = st.importClause?.namedBindings;
      if (nb !== undefined && ts.isNamedImports(nb)) {
        for (const el of nb.elements) {
          if ((el.propertyName ?? el.name).text === target) locals.add(el.name.text);
        }
      } else if (nb !== undefined && ts.isNamespaceImport(nb)) {
        namespaces.add(nb.name.text);
      }
    }
    if (
      ts.isExportDeclaration(st) &&
      st.moduleSpecifier !== undefined &&
      ts.isStringLiteral(st.moduleSpecifier) &&
      modRe.test(st.moduleSpecifier.text)
    ) {
      const ec = st.exportClause;
      if (ec === undefined) out.push({ fn: '<re-export>', line: line(st) });
      else if (ts.isNamedExports(ec)) {
        for (const el of ec.elements) {
          if ((el.propertyName ?? el.name).text === target) {
            out.push({ fn: '<re-export>', line: line(st) });
          }
        }
      }
    }
  }
  const visit = (n: ts.Node): void => {
    if (
      ts.isCallExpression(n) &&
      n.expression.kind === ts.SyntaxKind.ImportKeyword &&
      n.arguments[0] !== undefined &&
      ts.isStringLiteral(n.arguments[0]) &&
      modRe.test(n.arguments[0].text)
    ) {
      out.push({ fn: '<dynamic-import>', line: line(n) });
    }
    if (
      ts.isIdentifier(n) &&
      locals.has(n.text) &&
      !ts.isImportSpecifier(n.parent) &&
      !isNameOnly(n)
    ) {
      const p = n.parent;
      if (ts.isCallExpression(p) && p.expression === n)
        out.push({ fn: enclosingName(n), line: line(n) });
      else out.push({ fn: '<ref>', line: line(n) });
    }
    if (
      ts.isPropertyAccessExpression(n) &&
      ts.isIdentifier(n.expression) &&
      namespaces.has(n.expression.text) &&
      n.name.text === target
    ) {
      out.push({ fn: enclosingName(n), line: line(n) });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

const SINKS = [
  {
    target: 'transition',
    module: 'transition',
    allowed: ['src/rsi/personal/candidate-apply.ts:applyIn'],
  },
  {
    target: 'newRecord',
    module: 'candidate-record',
    allowed: ['src/rsi/personal/candidate-step.ts:runPersonalStep'],
  },
  {
    target: 'unsealedEntryTime',
    module: 'entry-stamp',
    allowed: ['src/rsi/personal/candidate-apply.ts:applyIn'],
  },
] as const;

// ---------------------------------------------------------------------------
// 闸 4:取时来源数据流
// ---------------------------------------------------------------------------
const squash = (s: string): string => s.replace(/\s+/g, '');
const isStampCall = (e: ts.Expression): boolean => {
  const u = unwrap(e);
  return (
    ts.isCallExpression(u) &&
    ts.isPropertyAccessExpression(u.expression) &&
    u.expression.name.text === 'stampFirst'
  );
};
const isUnsealedCall = (e: ts.Expression): boolean => {
  const u = unwrap(e);
  return (
    ts.isCallExpression(u) &&
    ts.isIdentifier(u.expression) &&
    u.expression.text === 'unsealedEntryTime'
  );
};
function allowedNowRhs(rhs: ts.Expression, sf: ts.SourceFile): boolean {
  const u = unwrap(rhs);
  if (isStampCall(u)) return true;
  if (ts.isConditionalExpression(u)) {
    return (
      squash(u.condition.getText(sf)) === 'region===null' &&
      isUnsealedCall(u.whenTrue) &&
      isStampCall(u.whenFalse)
    );
  }
  if (ts.isBinaryExpression(u) && u.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
    const l = unwrap(u.left);
    return (
      ts.isStringLiteral(unwrap(u.right)) &&
      ts.isPropertyAccessExpression(l) &&
      l.name.text === 'at'
    );
  }
  return false;
}

/**
 * 函数 `fn` 里调用 `callee` 的调用点:`now` 实参(`ctx` = 第 3 实参对象字面量的 `now` 属性;`arg2` = 第 2 实参)必须是标识符,
 * 且该函数内对这个标识符的所有赋值 / 初始化右值都是允许的形状;至少有一处 `stampFirst` 来源。
 */
export function nowSourceProblems(
  file: string,
  text: string,
  o: { fn: string; callee: string; shape: 'ctx' | 'arg2' },
): string[] {
  const sf = parse(file, text);
  const problems: string[] = [];
  let fnNode: ts.FunctionLikeDeclaration | undefined;
  const findFn = (n: ts.Node): void => {
    if (fnNode === undefined && isFnLike(n)) {
      const p = n.parent;
      const name =
        (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name !== undefined
          ? ts.isIdentifier(n.name)
            ? n.name.text
            : ''
          : ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)
            ? p.name.text
            : '';
      if (name === o.fn) fnNode = n;
    }
    ts.forEachChild(n, findFn);
  };
  findFn(sf);
  if (fnNode === undefined) return [`no_function:${o.fn}`];
  const body = fnNode;
  const calls: ts.CallExpression[] = [];
  const findCalls = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === o.callee) {
      calls.push(n);
    }
    ts.forEachChild(n, findCalls);
  };
  findCalls(body);
  if (calls.length === 0) return [`no_call:${o.callee}`];
  for (const c of calls) {
    let nowId: string | null = null;
    if (o.shape === 'arg2') {
      const a = c.arguments[1];
      if (a !== undefined && ts.isIdentifier(a)) nowId = a.text;
    } else {
      const a = c.arguments[2];
      if (a !== undefined && ts.isObjectLiteralExpression(a)) {
        for (const p of a.properties) {
          if (ts.isShorthandPropertyAssignment(p) && p.name.text === 'now') nowId = 'now';
          if (
            ts.isPropertyAssignment(p) &&
            ts.isIdentifier(p.name) &&
            p.name.text === 'now' &&
            ts.isIdentifier(p.initializer)
          ) {
            nowId = p.initializer.text;
          }
        }
      }
    }
    if (nowId === null) {
      problems.push('now_arg_not_identifier');
      continue;
    }
    const rhss: ts.Expression[] = [];
    const collect = (n: ts.Node): void => {
      if (
        ts.isVariableDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        n.name.text === nowId &&
        n.initializer !== undefined
      ) {
        rhss.push(n.initializer);
      }
      if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(n.left) &&
        n.left.text === nowId
      ) {
        rhss.push(n.right);
      }
      ts.forEachChild(n, collect);
    };
    collect(body);
    if (rhss.length === 0) problems.push('now_has_no_source');
    for (const r of rhss) {
      if (!allowedNowRhs(r, sf))
        problems.push(`rhs_not_stamped:${squash(r.getText(sf)).slice(0, 60)}`);
    }
    if (!rhss.some((r) => ts.isIdentifier(r) === false && containsStamp(r))) {
      problems.push('no_stamp_source');
    }
  }
  return problems;
}
function containsStamp(e: ts.Expression): boolean {
  const u = unwrap(e);
  if (isStampCall(u)) return true;
  return ts.isConditionalExpression(u) && isStampCall(u.whenFalse);
}

// ---------------------------------------------------------------------------
// 闸 1:装配构造点
// ---------------------------------------------------------------------------
const DEPS_TYPES: ReadonlySet<string> = new Set(['ApplyDeps', 'RollbackDeps', 'StepDeps']);
function mentionsDepsType(t: ts.TypeNode | undefined): boolean {
  if (t === undefined) return false;
  let hit = false;
  const visit = (n: ts.Node): void => {
    if (ts.isIndexedAccessTypeNode(n)) return; // `StepDeps['audit']` 取的是子端口类型,不是整套 deps
    if (
      ts.isTypeReferenceNode(n) &&
      ts.isIdentifier(n.typeName) &&
      DEPS_TYPES.has(n.typeName.text)
    ) {
      hit = true;
    }
    ts.forEachChild(n, visit);
  };
  visit(t);
  return hit;
}
function topLevelHas(o: ts.ObjectLiteralExpression, key: string): boolean {
  const named = (p: ts.ObjectLiteralElementLike): boolean =>
    (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) &&
    (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) &&
    p.name.text === key;
  for (const p of o.properties) {
    if (named(p)) {
      // `seal: undefined` 不算
      if (
        ts.isPropertyAssignment(p) &&
        ts.isIdentifier(unwrap(p.initializer)) &&
        (unwrap(p.initializer) as ts.Identifier).text === 'undefined'
      ) {
        continue;
      }
      return true;
    }
    if (ts.isSpreadAssignment(p)) {
      const e = unwrap(p.expression);
      if (ts.isConditionalExpression(e)) {
        for (const br of [unwrap(e.whenTrue), unwrap(e.whenFalse)]) {
          if (ts.isObjectLiteralExpression(br) && br.properties.some(named)) return true;
        }
      }
    }
  }
  return false;
}
export interface DepsSite {
  readonly site: string;
  readonly hasSeal: boolean;
  readonly hasGrowth: boolean;
}
export function depsSites(file: string, text: string): DepsSite[] {
  const sf = parse(file, text);
  const out: DepsSite[] = [];
  const add = (name: string, e: ts.Expression | undefined): void => {
    if (e === undefined) return;
    const u = unwrap(e);
    if (!ts.isObjectLiteralExpression(u)) return;
    out.push({
      site: `${file}:${name}`,
      hasSeal: topLevelHas(u, 'seal'),
      hasGrowth: topLevelHas(u, 'growth'),
    });
  };
  const returnsOf = (fn: ts.FunctionLikeDeclaration): ts.Expression[] => {
    if (fn.body === undefined) return [];
    if (!ts.isBlock(fn.body)) return [fn.body];
    const rs: ts.Expression[] = [];
    const walk = (n: ts.Node): void => {
      if (isFnLike(n)) return;
      if (ts.isReturnStatement(n) && n.expression !== undefined) rs.push(n.expression);
      ts.forEachChild(n, walk);
    };
    ts.forEachChild(fn.body, walk);
    return rs;
  };
  const visit = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) {
      // 类型标注写在变量上,或写在初始化表达式上(`{ … } satisfies ApplyDeps` / `{ … } as ApplyDeps`)
      const init = n.initializer;
      const annotated =
        mentionsDepsType(n.type) ||
        (init !== undefined &&
          (ts.isAsExpression(init) || ts.isSatisfiesExpression(init)) &&
          mentionsDepsType(init.type));
      if (annotated) add(n.name.text, init);
    }
    if (isFnLike(n) && mentionsDepsType(n.type)) {
      const p = n.parent;
      const name =
        (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) &&
        n.name !== undefined &&
        ts.isIdentifier(n.name)
          ? n.name.text
          : ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)
            ? p.name.text
            : '<anonymous>';
      for (const r of returnsOf(n)) add(name, r);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

export const EXPECTED_DEPS_SITES: readonly string[] = [
  'src/rsi/assemble-growth.ts:stepDeps',
  'src/rsi/assemble-personal.ts:rd',
  'src/rsi/assemble-write.ts:rollbackDeps',
  'src/rsi/auto/write/veto.ts:ad',
  'src/rsi/personal/clear.ts:rd',
  'src/rsi/personal/rollback.ts:applyDeps',
];
/** Q-b:唯一允许不带 `seal` 的构造点(缩减入口 `rsi auto clear`;只发减影响事件,没有增影响端口) */
export const SEALLESS_EXCEPTIONS: readonly string[] = ['src/rsi/personal/clear.ts:rd'];

// ---------------------------------------------------------------------------
// 闸 5:内联字面量作为入口的第一实参
// ---------------------------------------------------------------------------
const ENTRY_FNS: ReadonlySet<string> = new Set([
  'applyEvent',
  'startRollback',
  'resumeAll',
  'resumeTxn',
  'runPersonalStep',
  'makeStepRunner',
]);
export function inlineDepsProblems(file: string, text: string): string[] {
  const sf = parse(file, text);
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (
      ts.isCallExpression(n) &&
      ts.isIdentifier(n.expression) &&
      ENTRY_FNS.has(n.expression.text) &&
      n.arguments[0] !== undefined &&
      ts.isObjectLiteralExpression(unwrap(n.arguments[0]))
    ) {
      out.push(`${file}:${n.expression.text}`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

// ===========================================================================
// 测试
// ===========================================================================
describe('CAP-GS B 闸 2:产生者管线文件与时钟', () => {
  it("pipeline_files_exactly_registered:含 idem_key / dim: ' / unsealedEntryTime / stampFirst 记号的文件集合 = 登记清单(新增 / 过期条目都红)", async () => {
    const src = await loadSrc();
    expect(src.length).toBeGreaterThan(200);
    const hits = src.filter((s) => PIPELINE_MARKER_RE.test(s.text)).map((s) => s.file);
    expect(hits.sort()).toEqual([...ENTRY_PIPELINE_FILES].sort());
  });

  it('pipeline_clock_calls_pinned:登记文件的时钟调用数逐文件钉死(其余 0;seal.ts 的时钟只在 stampFirst 内)', async () => {
    const src = await loadSrc();
    const got: Record<string, number> = {};
    for (const s of src) {
      if (!ENTRY_PIPELINE_FILES.includes(s.file) || CLOCK_EXEMPT.has(s.file)) continue;
      got[s.file] = clockLines(s.file, s.text).length;
    }
    const want: Record<string, number> = {};
    for (const f of ENTRY_PIPELINE_FILES) {
      if (!CLOCK_EXEMPT.has(f)) want[f] = CLOCK_PINS[f] ?? 0;
    }
    expect(got).toEqual(want);
    const seal = src.find((s) => s.file === 'src/rsi/store/seal.ts');
    expect(seal).toBeDefined();
    expect(clockLines('seal.ts', seal?.text ?? '').length).toBeGreaterThanOrEqual(1);
    expect(clockLinesOutsideMethod('seal.ts', seal?.text ?? '', 'stampFirst')).toEqual([]);
  });

  it('entry_shaped_literals_only_in_registered_files:同时有 dim 与 at 的对象字面量只出现在登记的 6 个文件(其中 1 个是 schema 定义)', async () => {
    const src = await loadSrc();
    const files = src
      .filter((s) => entryShapedLiteralLines(s.file, s.text).length > 0)
      .map((s) => s.file);
    for (const f of files) expect(ENTRY_SHAPED_ALLOWED, f).toContain(f);
    expect(files.length).toBeGreaterThanOrEqual(2); // 自检:检查器确实扫到了字面量
  });

  it('pipeline_checkers_negative:虚拟违规源码被各自的检查器报出;合规写法不报', () => {
    expect(PIPELINE_MARKER_RE.test("const r = { idem_key: 'k' };")).toBe(true);
    expect(PIPELINE_MARKER_RE.test('const t = region.stampFirst(now);')).toBe(true);
    expect(PIPELINE_MARKER_RE.test('const unrelated = 1;')).toBe(false);
    expect(
      clockLines('x.ts', 'const a = d.now(); const b = new Date(); const c = Date.now();').length,
    ).toBe(3);
    expect(
      clockLines('x.ts', 'const a = new Date(x); const b = { now: d.now }; // d.now()'),
    ).toEqual([]);
    const cls = (inStamp: string, inOther: string): string =>
      `class R {\n  stampFirst(n) {\n    return ${inStamp};\n  }\n  other() {\n    return ${inOther};\n  }\n}`;
    expect(clockLinesOutsideMethod('s.ts', cls('Date.now()', '1'), 'stampFirst')).toEqual([]);
    expect(clockLinesOutsideMethod('s.ts', cls('n()', 'Date.now()'), 'stampFirst')).toEqual([6]);
    expect(entryShapedLiteralLines('x.ts', 'const e = { dim, at: now };').length).toBe(1);
    expect(entryShapedLiteralLines('x.ts', 'const e = { "dim": "lifecycle", at: x };').length).toBe(
      1,
    );
    expect(entryShapedLiteralLines('x.ts', 'const e = { dim: 1 }; const f = { at: 1 };')).toEqual(
      [],
    );
  });
});

describe('CAP-GS B 闸 3 / 4:汇点调用点与取时来源', () => {
  it('sink_call_sites_exactly_registered:transition / newRecord / unsealedEntryTime 的调用点(含引用、再导出)精确登记到「文件:函数」', async () => {
    const src = await loadSrc();
    for (const sk of SINKS) {
      const sites = src
        .flatMap((s) =>
          sinkSites(s.file, s.text, sk.target, sk.module).map((x) => `${s.file}:${x.fn}`),
        )
        .sort();
      expect(sites, sk.target).toEqual([...sk.allowed]);
    }
  });

  it('sink_site_checker_negative:别名导入 / 命名空间 / 引用 / 再导出 / 动态导入 / 别的函数里的调用都被报出', () => {
    const imp = "import { unsealedEntryTime as u } from './entry-stamp.js';";
    expect(
      sinkSites(
        'a.ts',
        `${imp} function f() { return u(d.now); }`,
        'unsealedEntryTime',
        'entry-stamp',
      ),
    ).toEqual([{ fn: 'f', line: 1 }]);
    expect(
      sinkSites('a.ts', `${imp} const g = u;`, 'unsealedEntryTime', 'entry-stamp').map((x) => x.fn),
    ).toEqual(['<ref>']);
    expect(
      sinkSites(
        'a.ts',
        "import * as S from './entry-stamp.js'; const h = () => S.unsealedEntryTime(n);",
        'unsealedEntryTime',
        'entry-stamp',
      ).map((x) => x.fn),
    ).toEqual(['h']);
    expect(
      sinkSites(
        'a.ts',
        "export { unsealedEntryTime } from './entry-stamp.js';",
        'unsealedEntryTime',
        'entry-stamp',
      ).map((x) => x.fn),
    ).toEqual(['<re-export>']);
    expect(
      sinkSites(
        'a.ts',
        "export * from './entry-stamp.js';",
        'unsealedEntryTime',
        'entry-stamp',
      ).map((x) => x.fn),
    ).toEqual(['<re-export>']);
    expect(
      sinkSites(
        'a.ts',
        "const m = await import('./entry-stamp.js');",
        'unsealedEntryTime',
        'entry-stamp',
      ).map((x) => x.fn),
    ).toEqual(['<dynamic-import>']);
    expect(
      sinkSites(
        'a.ts',
        "import { other } from './entry-stamp.js'; other();",
        'unsealedEntryTime',
        'entry-stamp',
      ),
    ).toEqual([]);
    expect(
      sinkSites(
        'a.ts',
        "import { transition } from './transition-table.js'; transition(1);",
        'transition',
        'transition',
      ),
    ).toEqual([]);
  });

  it('now_source_real_apply_in:applyIn 传给引擎的 now 只来自 stampFirst / 无封存条件 / 终态条目回退', () => {
    const f = 'src/rsi/personal/candidate-apply.ts';
    expect(
      nowSourceProblems(f, readTextSync(path.join(ROOT, f)), {
        fn: 'applyIn',
        callee: 'transition',
        shape: 'ctx',
      }),
    ).toEqual([]);
  });

  it('now_source_real_create:runPersonalStep 里 newRecord 的 now 只来自 region.stampFirst', () => {
    const f = 'src/rsi/personal/candidate-step.ts';
    expect(
      nowSourceProblems(f, readTextSync(path.join(ROOT, f)), {
        fn: 'runPersonalStep',
        callee: 'newRecord',
        shape: 'arg2',
      }),
    ).toEqual([]);
  });

  it('now_source_checker_negative:时钟直取 / 别名 / 内联实参 / 无来源 / 条件形状不对 / 回退不是 .at ?? 字面量,各被报出', () => {
    const wrap = (body: string, call = 'newRecord(draft, now, x)'): string =>
      `function runPersonalStep(d, region) { let now; ${body} ${call}; }`;
    const o = { fn: 'runPersonalStep', callee: 'newRecord', shape: 'arg2' } as const;
    expect(nowSourceProblems('v.ts', wrap('now = region.stampFirst(d.now);'), o)).toEqual([]);
    expect(nowSourceProblems('v.ts', wrap('now = d.now().toISOString();'), o)).toEqual([
      'rhs_not_stamped:d.now().toISOString()',
      'no_stamp_source',
    ]);
    expect(
      nowSourceProblems('v.ts', wrap('const t = d.now(); now = t;'), o).some((p) =>
        p.startsWith('rhs_not_stamped'),
      ),
    ).toBe(true);
    expect(
      nowSourceProblems(
        'v.ts',
        wrap('now = region.stampFirst(d.now);', 'newRecord(draft, d.now().toISOString(), x)'),
        o,
      ),
    ).toEqual(['now_arg_not_identifier']);
    expect(nowSourceProblems('v.ts', wrap('', 'newRecord(draft, now, x)'), o)).toEqual([
      'now_has_no_source',
      'no_stamp_source',
    ]);
    expect(
      nowSourceProblems('v.ts', wrap('now = region.stampFirst(d.now);', 'other(draft, now, x)'), o),
    ).toEqual(['no_call:newRecord']);
    expect(nowSourceProblems('v.ts', 'function other() {}', o)).toEqual([
      'no_function:runPersonalStep',
    ]);
    const ctx = { fn: 'applyIn', callee: 'transition', shape: 'ctx' } as const;
    const apply = (rhs: string): string =>
      `function applyIn(d, rec, region) { let now; try { now = ${rhs}; } catch (e) {} const res = transition(rec, event, { phase, now }); }`;
    expect(
      nowSourceProblems(
        'v.ts',
        apply('region === null ? unsealedEntryTime(d.now) : region.stampFirst(d.now)'),
        ctx,
      ),
    ).toEqual([]);
    // 条件的真分支 / 条件本身不对:无封存取时只许出现在 `region === null` 的真分支
    expect(
      nowSourceProblems(
        'v.ts',
        apply('region !== null ? unsealedEntryTime(d.now) : region.stampFirst(d.now)'),
        ctx,
      ).length,
    ).toBeGreaterThan(0);
    expect(
      nowSourceProblems('v.ts', apply('unsealedEntryTime(d.now)'), ctx).length,
    ).toBeGreaterThan(0);
    expect(
      nowSourceProblems('v.ts', apply("rec.transitions[0]?.at ?? '1970-01-01T00:00:00.000Z'"), ctx),
    ).toEqual(['no_stamp_source']);
    expect(
      nowSourceProblems('v.ts', apply("rec.transitions[0]?.when ?? '1970'"), ctx).some((p) =>
        p.startsWith('rhs_not_stamped'),
      ),
    ).toBe(true);
  });
});

describe('CAP-GS B 闸 1 / 5:装配构造点必带 seal(Q-b 例外恰一项)', () => {
  it('deps_sites_registered_and_sealed:构造点集合精确登记;无 seal 的只有 clear.ts:rd;它没有 growth 键', async () => {
    const src = await loadSrc();
    const sites = src
      .filter((s) => s.file.startsWith('src/rsi/'))
      .flatMap((s) => depsSites(s.file, s.text));
    expect(sites.map((x) => x.site).sort()).toEqual([...EXPECTED_DEPS_SITES].sort());
    expect(sites.filter((x) => !x.hasSeal).map((x) => x.site)).toEqual([...SEALLESS_EXCEPTIONS]);
    for (const x of sites.filter((s) => SEALLESS_EXCEPTIONS.includes(s.site))) {
      expect(x.hasGrowth, `${x.site} 不得带 growth(无封存路径不能有增影响端口)`).toBe(false);
    }
  });

  it('no_inline_deps_literal_at_entry_calls:src 里没有内联对象字面量作第一实参调用 applyEvent 等入口', async () => {
    const src = await loadSrc();
    expect(src.flatMap((s) => inlineDepsProblems(s.file, s.text))).toEqual([]);
  });

  it('deps_site_checker_negative:漏传 seal / seal 为 undefined / 嵌套的 seal / 返回值漏传 / 例外含 growth,各自被报出;透传 / 交叉类型 / 简写不误报', () => {
    const one = (t: string): DepsSite[] => depsSites('v.ts', t);
    expect(one('const d: RollbackDeps = { store };')).toEqual([
      { site: 'v.ts:d', hasSeal: false, hasGrowth: false },
    ]);
    expect(one('const d: RollbackDeps = { store, seal };')[0]?.hasSeal).toBe(true);
    expect(one('const d: ApplyDeps = { store, seal: undefined };')[0]?.hasSeal).toBe(false);
    expect(one('const d: ApplyDeps = { store, inner: { seal } };')[0]?.hasSeal).toBe(false);
    expect(
      one('const d: ApplyDeps = { store, ...(x.seal !== undefined ? { seal: x.seal } : {}) };')[0]
        ?.hasSeal,
    ).toBe(true);
    expect(one('const d: ApplyDeps = { store, ...x };')[0]?.hasSeal).toBe(false);
    expect(one('const d: StepDeps & { judge: J } = { seal: s, growth: g };')[0]).toEqual({
      site: 'v.ts:d',
      hasSeal: true,
      hasGrowth: true,
    });
    expect(one('const f = (h: H): RollbackDeps => ({ seal });')[0]).toEqual({
      site: 'v.ts:f',
      hasSeal: true,
      hasGrowth: false,
    });
    expect(
      one('const f = (h: H): RollbackDeps => { const x = 1; return { store }; };')[0]?.hasSeal,
    ).toBe(false);
    expect(one('function g(): ApplyDeps { return { store }; }')[0]).toEqual({
      site: 'v.ts:g',
      hasSeal: false,
      hasGrowth: false,
    });
    expect(one('const d: RollbackDeps = { growth: x };')[0]?.hasGrowth).toBe(true);
    // 不是整套 deps 的类型标注 / 参数标注 / 无标注:不算构造点
    expect(one("const a: StepDeps['audit'] = { append };")).toEqual([]);
    expect(one('function f(d: ApplyDeps) { return d; }')).toEqual([]);
    expect(one('const d = { store };')).toEqual([]);
    // 标注写在初始化表达式上(satisfies / as)同样算构造点
    expect(one('const d = { store } satisfies ApplyDeps;')[0]).toEqual({
      site: 'v.ts:d',
      hasSeal: false,
      hasGrowth: false,
    });
    expect(one('const d = { store, seal } as RollbackDeps;')[0]?.hasSeal).toBe(true);
    // 例外集合的校验函数:例外多一项 / 少一项都与登记不等
    const sealless = (xs: DepsSite[]): string[] => xs.filter((x) => !x.hasSeal).map((x) => x.site);
    expect(
      sealless([
        ...one('const d: RollbackDeps = { store };'),
        ...one('const e: ApplyDeps = { store };'),
      ]),
    ).not.toEqual(['v.ts:d']);
    expect(sealless(one('const d: RollbackDeps = { store, seal };'))).not.toEqual(['v.ts:d']);
  });

  it('inline_deps_checker_negative:内联字面量作第一实参被报出;变量传入不报', () => {
    expect(inlineDepsProblems('v.ts', 'applyEvent({ store }, rec, ev);')).toEqual([
      'v.ts:applyEvent',
    ]);
    expect(
      inlineDepsProblems('v.ts', 'await startRollback({ store } as RollbackDeps, req);'),
    ).toEqual(['v.ts:startRollback']);
    expect(inlineDepsProblems('v.ts', 'applyEvent(ad, rec, ev); other({ a: 1 });')).toEqual([]);
  });
});
