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

/** 问题列表;空 = 合规 */
export function recheckProblems(sf: ts.SourceFile, name: string, method: string): string[] {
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
  // ② 全部 writeRsiFileAtomic 调用恰好 6 个实参,第 6 个是 async 函数,函数体 **无条件** await d.recheck.<method>(pass, …) 并用 isRecheckReceipt 核对回执
  let calls = 0;
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && n.expression.getText(sf) === 'writeRsiFileAtomic') {
      calls++;
      const g = n.arguments[5];
      if (n.arguments.length !== 6 || g === undefined) {
        out.push(`${name}:writeRsiFileAtomic 未传第 6 个实参(提交前复核回调)`);
      } else if (!ts.isArrowFunction(g) && !ts.isFunctionExpression(g)) {
        out.push(`${name}:第 6 个实参不是函数表达式`);
      } else {
        const stmts = ts.isBlock(g.body) ? g.body.statements : [];
        const first = stmts[0];
        const m = new RegExp(
          `^const\\s+(\\w+)\\s*=\\s*await\\s+d\\.recheck\\.${method}\\(\\s*pass\\b`,
        ).exec(first?.getText(sf) ?? '');
        const ticket = g.parameters[0]?.name.getText(sf);
        if (m === null || ticket === undefined || g.parameters.length !== 1) {
          out.push(
            `${name}:复核回调须单形参(票据),且第一条语句是无条件 const x = await d.recheck.${method}(pass, …)`,
          );
        } else {
          // 紧随其后:第二条语句 = if (!isRecheckReceipt(x, pass, 票据)) throw …;回调恰这两条语句
          const second2 = stmts[1];
          const scope = method === 'grant' ? 'grantScope(cand)' : 'ADMISSION_SCOPE';
          const want = `!isRecheckReceipt(${m[1]},pass,${ticket},${scope})`;
          if (
            stmts.length !== 2 ||
            second2 === undefined ||
            !ts.isIfStatement(second2) ||
            second2.expression.getText(sf).replace(/\s+/g, '') !== want ||
            !startsWithThrow(second2.thenStatement)
          ) {
            out.push(
              `${name}:回执核对不是紧随复核调用的 if (!isRecheckReceipt(回执, pass, 票据)) throw …(回调恰两条语句)`,
            );
          }
          if (
            !new RegExp(`d\\.recheck\\.${method}\\([^)]*\\b${ticket}\\b`).test(
              first?.getText(sf) ?? '',
            )
          ) {
            out.push(`${name}:复核调用没有把本次票据传给端口`);
          }
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(fn);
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
      expect(recheckProblems(sf, s.fn, METHOD[s.fn] ?? '?')).toEqual([]);
    });
  }

  it('正向对照:不传第 6 实参 / undefined / 非函数 / 回调不经端口 / 空拒绝分支 / if(false) 跳过 / 不核回执 / 回执核对分支为空 / 缺端口核对 → 都被报出', () => {
    const mk = (body: string): ts.SourceFile =>
      parse(
        'x.ts',
        `export async function f(d: D, g: G, pass: P) {\n if (!hasSinkPass(pass)) return 1;\n await d.locks.rsi.assertHeld();\n await d.locks.personal.assertHeld();\n ${body}\n}`,
      );
    const cb =
      'async (t) => { const receipt = await d.recheck.grant(pass, c, t); if (!isRecheckReceipt(receipt, pass, t, grantScope(cand))) throw new E(); }';
    const okBody = `if (!recheckWired(d.recheck, 'grant')) { return 2; } await writeRsiFileAtomic(d.io, d.dir, 'n', 't', [], ${cb});`;
    expect(recheckProblems(mk(okBody), 'f', 'grant')).toEqual([]);
    const cases: [string, string][] = [
      ['5 实参', okBody.replace(`, ${cb}`, '')],
      ['undefined', okBody.replace(cb, 'undefined')],
      ['非函数', okBody.replace(cb, 'guard')],
      ['不经端口', okBody.replace('await d.recheck.grant(pass, c, t)', 'await Promise.resolve()')],
      ['空拒绝分支', okBody.replace('{ return 2; }', '{}')],
      [
        'if(false) 跳过',
        okBody.replace(
          'const receipt = await d.recheck.grant(pass, c, t);',
          'if (false) await d.recheck.grant(pass, c, t); const receipt = undefined;',
        ),
      ],
      [
        '不核回执',
        okBody.replace(
          'if (!isRecheckReceipt(receipt, pass, t, grantScope(cand))) throw new E();',
          '',
        ),
      ],
      [
        '回执核对分支为空',
        okBody.replace(
          'if (!isRecheckReceipt(receipt, pass, t, grantScope(cand))) throw new E();',
          'if (!isRecheckReceipt(receipt, pass, t, grantScope(cand))) {}',
        ),
      ],
      [
        'if(false && 拒绝条件)',
        okBody.replace(
          "if (!recheckWired(d.recheck, 'grant'))",
          "if (false && !recheckWired(d.recheck, 'grant'))",
        ),
      ],
      [
        '复核后先 return 再核回执',
        okBody.replace(
          'if (!isRecheckReceipt(receipt, pass, t, grantScope(cand))) throw new E();',
          'return; if (!isRecheckReceipt(receipt, pass, t, grantScope(cand))) throw new E();',
        ),
      ],
      [
        '核回执不带票据',
        okBody.replace(
          'isRecheckReceipt(receipt, pass, t, grantScope(cand))',
          'isRecheckReceipt(receipt, pass, t)',
        ),
      ],
      ['核回执作用域不是汇点自己的候选', okBody.replace('grantScope(cand)', 'grantScope(other)')],
      [
        '不把票据传给端口',
        okBody.replace('d.recheck.grant(pass, c, t)', 'd.recheck.grant(pass, c)'),
      ],
      ['缺端口核对', okBody.replace("if (!recheckWired(d.recheck, 'grant')) { return 2; } ", '')],
      ['核对在 await 之后', `await x(); ${okBody}`],
    ];
    for (const [name, body] of cases) {
      expect(recheckProblems(mk(body), 'f', 'grant').length, name).toBeGreaterThan(0);
    }
  });
});
