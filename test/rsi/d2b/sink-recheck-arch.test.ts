/**
 * D2 S1-b 架构门(AST):增影响汇点(`pass_param` 形态)的 `writeRsiFileAtomic` 调用**必须传入第 6 个实参(提交前复核回调)**,且回调确实经复核端口;
 * 第四条语句(门与两把锁断言之后、任何数据读写之前)是复核端口形状核对。`writeRsiFileAtomic` 的 `beforeRename` 形参保持可选(只减影响写者不需要),所以「汇点不传」只能由本门拦住。
 * 每个检查都有正向对照(虚拟违规源码必须被同一检查报出)。
 */
import * as path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { readTextSync } from '../../../src/io/read-fs.js';
import { GROWTH_SINKS } from '../../../src/rsi/canary/growth-sinks.js';
import { ROOT } from '../closure-util.js';

const parse = (file: string, text: string): ts.SourceFile =>
  ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

function findFn(sf: ts.SourceFile, name: string): ts.FunctionDeclaration | undefined {
  let found: ts.FunctionDeclaration | undefined;
  const visit = (n: ts.Node): void => {
    if (found === undefined && ts.isFunctionDeclaration(n) && n.name?.text === name && n.body) {
      found = n;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

/** 语句(或块的第一条语句)是 return / throw */
const startsWithReturn = (st: ts.Statement): boolean =>
  ts.isReturnStatement(st) ||
  (ts.isBlock(st) && st.statements[0] !== undefined && ts.isReturnStatement(st.statements[0]));
const startsWithThrow = (st: ts.Statement): boolean =>
  ts.isThrowStatement(st) ||
  (ts.isBlock(st) && st.statements[0] !== undefined && ts.isThrowStatement(st.statements[0]));

/** 所在的**顶层函数声明**名(嵌套在它里面的箭头函数也算它);不在任何顶层函数里 = `<top>` */
function topFnOf(n: ts.Node): string {
  for (let p: ts.Node = n; !ts.isSourceFile(p); p = p.parent) {
    if (ts.isSourceFile(p.parent) && ts.isFunctionDeclaration(p)) return p.name?.text ?? '<top>';
  }
  return '<top>';
}

/** 登记的只减影响写者(W0-53 第 4.2 条):文件 → 函数;不在表里的直写照旧报出,表里的另由 {@link reducingProblems} 核对写法 */
const REDUCING: Readonly<Record<string, readonly string[]>> = {
  'src/rsi/canary/admission-write.ts': ['revokeAdmission'],
};
const REVOKE_PLAN = 'constplan=planAdmission({...inputs,autoLoopEffective:false,current});';
const REVOKE_GUARD = "!plan.changes.every((c)=>c.to==='failed')";
/**
 * 只减影响写者的写法核对:恰一处写、恰 5 个实参;写之前的**顶层**语句里先有强制 `autoLoopEffective: false` 的判定,
 * 再有 `if (!plan.changes.every((c) => c.to === 'failed')) throw …`。
 */
export function reducingProblems(sf: ts.SourceFile, name: string): string[] {
  const fn = findFn(sf, name);
  if (fn?.body === undefined) return [`${name}:函数不存在`];
  const st = fn.body.statements;
  const out: string[] = [];
  const flat = (n: ts.Node): string => n.getText(sf).replace(/\s+/g, '');
  const at = st.findIndex((s) => flat(s).includes('writeRsiFileAtomic'));
  const w = st[at];
  const call =
    w !== undefined && ts.isExpressionStatement(w) && ts.isAwaitExpression(w.expression)
      ? w.expression.expression
      : undefined;
  if (
    flat(fn.body).split('writeRsiFileAtomic').length !== 2 ||
    call === undefined ||
    !ts.isCallExpression(call) ||
    call.expression.getText(sf) !== 'writeRsiFileAtomic' ||
    call.arguments.length !== 5
  ) {
    out.push(`${name}:不是恰一处顶层的 5 实参写`);
  }
  const plan = st.findIndex((s) => flat(s) === REVOKE_PLAN);
  const guard = st.findIndex(
    (s) =>
      ts.isIfStatement(s) &&
      flat(s.expression) === REVOKE_GUARD &&
      startsWithThrow(s.thenStatement),
  );
  if (plan < 0) out.push(`${name}:判定没有强制 autoLoopEffective: false`);
  if (guard < 0 || guard < plan || guard > at) {
    out.push(`${name}:写之前没有「全部变更 to === 'failed'」的断言`);
  }
  return out;
}

/** 问题列表;空 = 合规 */
export function recheckProblems(
  sf: ts.SourceFile,
  name: string,
  method: string,
  reducing: readonly string[] = [],
): string[] {
  const fn = findFn(sf, name);
  if (fn?.body === undefined) return [`${name}:函数不存在`];
  const out: string[] = [];
  // ① 第四条语句(hasSinkPass 门、两把锁断言之后,任何数据读写之前)= `if (!recheckWired(d.recheck, '<method>')) { …return… }`;拒绝分支必须真的 return(空分支 = 没有拒绝)
  const second = fn.body.statements[3];
  const text = second?.getText(sf) ?? '';
  if (
    second === undefined ||
    !ts.isIfStatement(second) ||
    second.expression.getText(sf).replace(/\s+/g, '') !== `!recheckWired(d.recheck,'${method}')` ||
    !startsWithReturn(second.thenStatement)
  ) {
    out.push(
      `${name}:第四条语句不是 recheckWired(d.recheck, '${method}') 的拒绝分支(须含 return)(${text.slice(0, 40)})`,
    );
  }
  // ② 以**导入符号**为基准:`writeRsiFileAtomic` 的每一处引用都必须是「受检函数内、恰好 6 个实参、第 6 个是复核回调」的直接调用;
  //    别名(const w = writeRsiFileAtomic)/ 作参数传递 / .call / 命名空间导入 / 受检函数外的调用 = 问题(否则合规直调之外还能留一条无复核的写路径)
  const locals = new Set<string>();
  let importDecls = 0;
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    if (!/(^|\/)atomic-write\.js$/.test(st.moduleSpecifier.text)) continue;
    const nb = st.importClause?.namedBindings;
    if (nb === undefined) continue;
    if (ts.isNamespaceImport(nb)) {
      out.push(`${name}:命名空间导入 atomic-write(无法逐符号核对写出口)`);
    } else {
      for (const el of nb.elements) {
        if ((el.propertyName ?? el.name).text === 'writeRsiFileAtomic') {
          locals.add(el.name.text);
          importDecls++;
        }
      }
    }
  }
  if (importDecls === 0) out.push(`${name}:没有导入 writeRsiFileAtomic`);
  let calls = 0;
  const checkCall = (n: ts.CallExpression): void => {
    calls++;
    const g = n.arguments[5];
    if (n.arguments.length !== 6 || g === undefined) {
      out.push(`${name}:writeRsiFileAtomic 未传第 6 个实参(提交前复核回调)`);
      return;
    }
    if (!ts.isArrowFunction(g) && !ts.isFunctionExpression(g)) {
      out.push(`${name}:第 6 个实参不是函数表达式`);
      return;
    }
    const stmts = ts.isBlock(g.body) ? g.body.statements : [];
    const first = stmts[0];
    // 第一条语句:const <回执> = await d.recheck.<method>(pass, [候选,] <票据>) —— 结构化核对实参(第 1 个是 pass,最后一个恰是回调形参)
    const ticket = g.parameters[0]?.name.getText(sf);
    let receiptName: string | undefined;
    let callOk = false;
    if (
      first !== undefined &&
      ts.isVariableStatement(first) &&
      first.declarationList.declarations.length === 1
    ) {
      const decl = first.declarationList.declarations[0];
      const init = decl?.initializer;
      if (
        decl !== undefined &&
        ts.isIdentifier(decl.name) &&
        init !== undefined &&
        ts.isAwaitExpression(init)
      ) {
        const c = init.expression;
        if (
          ts.isCallExpression(c) &&
          c.expression.getText(sf).replace(/\s+/g, '') === `d.recheck.${method}`
        ) {
          receiptName = decl.name.text;
          const want = method === 'grant' ? 3 : 2;
          const args = c.arguments;
          if (
            args.length === want &&
            args[0]?.getText(sf) === 'pass' &&
            ticket !== undefined &&
            args[want - 1]?.getText(sf) === ticket &&
            (method !== 'grant' || args[1]?.getText(sf) === 'cand')
          ) {
            callOk = true;
          }
        }
      }
    }
    if (receiptName === undefined || ticket === undefined || g.parameters.length !== 1) {
      out.push(
        `${name}:复核回调须单形参(票据),且第一条语句是无条件 const x = await d.recheck.${method}(pass, …)`,
      );
      return;
    }
    if (method === 'grant' && (ticket === 'scope' || receiptName === 'scope')) {
      out.push(`${name}:回调形参 / 回执名遮蔽了写前固定的 scope`);
    }
    if (!callOk)
      out.push(`${name}:复核调用的实参不是 (pass, ${method === 'grant' ? 'cand, ' : ''}本次票据)`);
    // 第二条语句 = if (!isRecheckReceipt(回执, pass, 票据, 作用域)) throw …;回调恰这两条语句
    const second2 = stmts[1];
    const scope = method === 'grant' ? 'scope' : 'ADMISSION_SCOPE';
    const want = `!isRecheckReceipt(${receiptName},pass,${ticket},${scope})`;
    if (
      stmts.length !== 2 ||
      second2 === undefined ||
      !ts.isIfStatement(second2) ||
      second2.expression.getText(sf).replace(/\s+/g, '') !== want ||
      !startsWithThrow(second2.thenStatement)
    ) {
      out.push(
        `${name}:回执核对不是紧随复核调用的 if (!isRecheckReceipt(回执, pass, 票据, 作用域)) throw …(回调恰两条语句)`,
      );
    }
    // grant 的预期作用域须在写调用**之前**由汇点自己的候选固定(`const scope = grantScope(…)`;不能在端口返回后才由可能被端口改写的对象算出)
    if (method === 'grant') {
      const decl = fn.body === undefined ? undefined : findScopeDecl(fn.body);
      if (decl === undefined || decl.getEnd() > n.getStart(sf)) {
        out.push(`${name}:grant 的预期作用域不是写调用之前固定的 const scope = grantScope(…)`);
      }
    }
  };
  /** 受检函数**顶层**语句里的 `const scope = grantScope(…)`(不接受 let / 嵌套块里的声明:嵌套声明支配不了写调用,let 可被重赋值) */
  const findScopeDecl = (body: ts.Block): ts.VariableStatement | undefined =>
    body.statements.find(
      (st): st is ts.VariableStatement =>
        ts.isVariableStatement(st) &&
        (st.declarationList.flags & ts.NodeFlags.Const) !== 0 &&
        st.declarationList.declarations.some(
          (d) =>
            d.name.getText(sf) === 'scope' &&
            d.initializer !== undefined &&
            ts.isCallExpression(d.initializer) &&
            d.initializer.expression.getText(sf) === 'grantScope',
        ),
    );
  const insideFn = (n: ts.Node): boolean => {
    for (let p: ts.Node | undefined = n; p !== undefined; p = p.parent) if (p === fn) return true;
    return false;
  };
  const visitAll = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n)) return;
    if (ts.isIdentifier(n) && locals.has(n.text)) {
      const par = n.parent;
      if (!ts.isCallExpression(par) || par.expression !== n) {
        out.push(
          `${name}:writeRsiFileAtomic 被引用但不是直接调用(别名 / 传参 / .call):${par.getText(sf).slice(0, 40)}`,
        );
      } else if (!insideFn(n)) {
        if (!reducing.includes(topFnOf(n))) {
          out.push(`${name}:受检函数之外直接调用 writeRsiFileAtomic(无复核回调的写路径)`);
        }
      } else {
        checkCall(par);
      }
    }
    ts.forEachChild(n, visitAll);
  };
  visitAll(sf);
  if (calls === 0) out.push(`${name}:没有 writeRsiFileAtomic 调用`);
  return out;
}

const METHOD: Record<string, string> = { grantCanary: 'grant', stepAdmission: 'admission' };

describe('D2b 汇点提交前复核:AST 门', () => {
  const passParam = GROWTH_SINKS.filter((s) => s.mode === 'pass_param');

  it('登记的 pass_param 汇点恰为 grantCanary / stepAdmission(新增汇点必须同步登记本门的复核方法)', () => {
    expect(passParam.map((s) => s.fn).sort()).toEqual(['grantCanary', 'stepAdmission']);
  });

  for (const s of passParam) {
    it(`${s.fn}:第四条语句核对复核端口;writeRsiFileAtomic 强制传入经 d.recheck 的第 6 实参`, () => {
      const sf = parse(s.file, readTextSync(path.join(ROOT, s.file)));
      expect(recheckProblems(sf, s.fn, METHOD[s.fn] ?? '?', REDUCING[s.file] ?? [])).toEqual([]);
    });
  }

  it('revokeAdmission(只减影响、不带复核):恰一处写,写前强制循环不有效并断言全部变更为 failed;登记表只有它', () => {
    const file = 'src/rsi/canary/admission-write.ts';
    const outside = 'stepAdmission:受检函数之外直接调用 writeRsiFileAtomic(无复核回调的写路径)';
    expect(REDUCING).toEqual({ [file]: ['revokeAdmission'] });
    const text = readTextSync(path.join(ROOT, file));
    expect(reducingProblems(parse(file, text), 'revokeAdmission')).toEqual([]);
    // 不登记时同一文件会被复核门报出(放行只因登记,不是门变松)
    expect(recheckProblems(parse(file, text), 'stepAdmission', 'admission')).toEqual([outside]);
    // 第三个函数直写:登记了 revokeAdmission 也照样报出
    const third = `${text}\nexport async function sneak(d: D) { await writeRsiFileAtomic(d.io, d.rsiDir, 'n', 't', []); }\n`;
    expect(
      recheckProblems(parse(file, third), 'stepAdmission', 'admission', REDUCING[file]),
    ).toEqual([outside]);
    // 负例:去掉断言 / 断言改松 / 没有写 / 两处写 / 不强制循环不有效
    const mut = (from: string, to: string): string[] => {
      expect(text.split(from).length - 1, from).toBe(1);
      return reducingProblems(parse(file, text.replace(from, to)), 'revokeAdmission');
    };
    const guard =
      "  if (!plan.changes.every((c) => c.to === 'failed')) throw new RsiFailClosedError('internal');\n";
    const write =
      '  await writeRsiFileAtomic(d.io, d.rsiDir, CANARY_FILES.admission, text, held);\n';
    expect(mut(guard, '')).toHaveLength(1);
    expect(mut("c.to === 'failed'", "c.to !== 'admitted'")).toHaveLength(1);
    expect(mut(write, '')).not.toEqual([]);
    expect(mut(write, write + write)).not.toEqual([]);
    expect(mut(' autoLoopEffective: false,', '')).not.toEqual([]);
  });

  it('正向对照:不传第 6 实参 / undefined / 非函数 / 回调不经端口 / 空拒绝分支 / if(false) 跳过 / 不核回执 / 回执核对分支为空 / 缺端口核对 / 别名写与合规直调并存 等 → 都被报出', () => {
    const IMPORT = "import { writeRsiFileAtomic } from './atomic-write.js';\n";
    const mk = (body: string, imp = IMPORT, extra = ''): ts.SourceFile =>
      parse(
        'x.ts',
        `${imp}export async function f(d: D, g: G, pass: P) {\n if (!hasSinkPass(pass)) return 1;\n await d.locks.rsi.assertHeld();\n await d.locks.personal.assertHeld();\n ${body}\n}\n${extra}`,
      );
    const cb =
      'async (t) => { const receipt = await d.recheck.grant(pass, cand, t); if (!isRecheckReceipt(receipt, pass, t, scope)) throw new E(); }';
    const CHECK = 'if (!isRecheckReceipt(receipt, pass, t, scope)) throw new E();';
    const okBody = `if (!recheckWired(d.recheck, 'grant')) { return 2; } const scope = grantScope(c0); const cand = Object.freeze(c0); await writeRsiFileAtomic(d.io, d.dir, 'n', 't', [], ${cb});`;
    expect(recheckProblems(mk(okBody), 'f', 'grant')).toEqual([]);
    // 导入别名:按本地名核对,直调仍合规
    expect(
      recheckProblems(
        mk(
          okBody.replace('writeRsiFileAtomic(', 'w('),
          "import { writeRsiFileAtomic as w } from './atomic-write.js';\n",
        ),
        'f',
        'grant',
      ),
    ).toEqual([]);
    const cases: [string, string][] = [
      ['5 实参', okBody.replace(`, ${cb}`, '')],
      ['undefined', okBody.replace(cb, 'undefined')],
      ['非函数', okBody.replace(cb, 'guard')],
      [
        '不经端口',
        okBody.replace('await d.recheck.grant(pass, cand, t)', 'await Promise.resolve()'),
      ],
      ['空拒绝分支', okBody.replace('{ return 2; }', '{}')],
      [
        'if(false) 跳过',
        okBody.replace(
          'const receipt = await d.recheck.grant(pass, cand, t);',
          'if (false) await d.recheck.grant(pass, cand, t); const receipt = undefined;',
        ),
      ],
      ['不核回执', okBody.replace(CHECK, '')],
      ['回执核对分支为空', okBody.replace('throw new E();', '{}')],
      [
        'if(false && 拒绝条件)',
        okBody.replace(
          "if (!recheckWired(d.recheck, 'grant'))",
          "if (false && !recheckWired(d.recheck, 'grant'))",
        ),
      ],
      ['复核后先 return 再核回执', okBody.replace(CHECK, `return; ${CHECK}`)],
      [
        '核回执不带票据',
        okBody.replace(
          'isRecheckReceipt(receipt, pass, t, scope)',
          'isRecheckReceipt(receipt, pass, t)',
        ),
      ],
      [
        '核回执作用域在回调里由可变候选现算',
        okBody.replace(
          'isRecheckReceipt(receipt, pass, t, scope)',
          'isRecheckReceipt(receipt, pass, t, grantScope(cand))',
        ),
      ],
      [
        '预期作用域在写调用之后才声明',
        `${okBody.replace('const scope = grantScope(c0); ', '')} const scope = grantScope(c0);`,
      ],
      ['scope 是 let(调用期间可被重赋值)', okBody.replace('const scope =', 'let scope =')],
      [
        'scope 声明在嵌套块里',
        okBody.replace('const scope = grantScope(c0);', 'if (g) { const scope = grantScope(c0); }'),
      ],
      ['回调形参遮蔽 scope', okBody.replace(/\bt\b/g, 'scope')],
      [
        '不把票据传给端口',
        okBody.replace('d.recheck.grant(pass, cand, t)', 'd.recheck.grant(pass, cand)'),
      ],
      [
        '票据放错位置',
        okBody.replace('d.recheck.grant(pass, cand, t)', 'd.recheck.grant(pass, t, cand)'),
      ],
      ['缺端口核对', okBody.replace("if (!recheckWired(d.recheck, 'grant')) { return 2; } ", '')],
      ['核对在 await 之后', `await x(); ${okBody}`],
      [
        '合规直调与无复核别名写并存',
        `${okBody} const w = writeRsiFileAtomic; await w(d.io, d.dir, 'n', 't', []);`,
      ],
      ['写函数作参数传递', `${okBody} await run(writeRsiFileAtomic);`],
      ['.call 调用', `${okBody} await writeRsiFileAtomic.call(null, d.io, d.dir, 'n', 't', []);`],
      [
        '合规直调与第二处 5 实参直调并存',
        `${okBody} await writeRsiFileAtomic(d.io, d.dir, 'n', 't', []);`,
      ],
    ];
    for (const [name, body] of cases) {
      expect(recheckProblems(mk(body), 'f', 'grant').length, name).toBeGreaterThan(0);
    }
    // 受检函数之外的直调(同文件另一函数写、无复核)
    expect(
      recheckProblems(
        mk(
          okBody,
          IMPORT,
          "export async function g(d: D) { await writeRsiFileAtomic(d.io, d.dir, 'n', 't', []); }",
        ),
        'f',
        'grant',
      ).length,
      '受检函数外直调',
    ).toBeGreaterThan(0);
    // 命名空间导入 / 无导入
    expect(
      recheckProblems(mk(okBody, "import * as aw from './atomic-write.js';\n"), 'f', 'grant')
        .length,
      '命名空间导入',
    ).toBeGreaterThan(0);
    expect(recheckProblems(mk(okBody, ''), 'f', 'grant').length, '无导入').toBeGreaterThan(0);
  });
});
