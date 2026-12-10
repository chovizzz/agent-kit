/**
 * D3d 追加义务(AST 门;W0-40 第 4、10 条与计划 §4 表)——只读源码,不跑装配:
 *  - `near_wired_both_assembly_points`:`src/rsi/**` 里 `legacyKeyedEffects(` 的调用恰在 `assemble-write.ts`(命令路径)与 `assemble-personal.ts`(worker 路径),
 *    每处都传 `near`,且来自 `makeNearSourceFor(...)`;传给它的对象字面量里**没有** `algo` / `fpKey` / 其它测试缝(生产无缝);
 *  - `marks_store_assembled_with_both_locks`(W0-35 残余 ④):`makeMarksStore` 的 `held` 恰两把具名锁(rsi 锁 `ctx.lock` 与个人锁 `held`〔= `k.locks.personal`〕);
 *  - `step_deps_literal_has_judge`(W9b):S3 的 `StepDeps` 字面量带 `judge`,类型上 `judge` 必传(`StepDeps & { judge: JudgeStepHook }`),值取判官端口 `ra.ports.s2.judge`;
 *  - `s3_judge_run_not_nested_in_any_write_adapter`(W9b):任何 `writeAdapter(...)` 调用的实参里都没有 `runPersonalStep` / `judge`(判官自带一层 `rollback_transition` 包装,不嵌套);
 *  - `g8_reader_uses_checkJudgeGrowth`(W9b):G8 读端 = `growth/readers.ts` 里调 `checkJudgeGrowth(slot, …)`,槽取 `ra.judgeGrowth`。
 * 每条都有正向对照(虚拟违规源码必须被同一检查报出)。
 */
import * as path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { readDir, readTextSync } from '../../../src/io/read-fs.js';
import { ROOT } from '../closure-util.js';

const parse = (file: string, text: string): ts.SourceFile =>
  ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const read = (rel: string): string => readTextSync(path.join(ROOT, rel));

function all<T extends ts.Node>(root: ts.Node, pred: (n: ts.Node) => n is T): T[] {
  const out: T[] = [];
  const visit = (n: ts.Node): void => {
    if (pred(n)) out.push(n);
    ts.forEachChild(n, visit);
  };
  visit(root);
  return out;
}
const isCall = (n: ts.Node): n is ts.CallExpression => ts.isCallExpression(n);
const calleeText = (c: ts.CallExpression, sf: ts.SourceFile): string => c.expression.getText(sf);
const propOf = (
  o: ts.ObjectLiteralExpression,
  name: string,
): ts.ObjectLiteralElementLike | undefined =>
  o.properties.find((p) => p.name !== undefined && ts.isIdentifier(p.name) && p.name.text === name);
/** 属性名:标识符 / 字符串字面量 / 数字字面量取字面值;计算属性名记 `<computed>`(静态不可确定,调用方当违规) */
const propNames = (o: ts.ObjectLiteralExpression): string[] =>
  o.properties.map((p) =>
    p.name !== undefined &&
    (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) || ts.isNumericLiteral(p.name))
      ? p.name.text
      : '<computed>',
  );

// ---------------------------------------------------------------------------
// near_wired_both_assembly_points
// ---------------------------------------------------------------------------
const NEAR_SITES = ['src/rsi/assemble-write.ts', 'src/rsi/assemble-personal.ts'];
/** `makeNearSourceFor` 实参里**不许**出现的测试缝 */
const NEAR_SEAMS = ['algo', 'fpKey'];

/** 返回问题清单:`<文件>:<问题>` */
export function nearWiringProblems(file: string, text: string): string[] {
  const sf = parse(file, text);
  const calls = all(sf, isCall).filter((c) => calleeText(c, sf) === 'legacyKeyedEffects');
  const out: string[] = [];
  for (const c of calls) {
    const arg = c.arguments[0];
    if (arg === undefined || !ts.isObjectLiteralExpression(arg)) {
      out.push(`${file}:legacyKeyedEffects 实参不是对象字面量`);
      continue;
    }
    // 外层:`near` 恰一个且不被展开覆盖(后出现的 `...x` 可能带 near)
    if (arg.properties.some((p) => ts.isSpreadAssignment(p)))
      out.push(`${file}:legacyKeyedEffects 实参含展开(可能覆盖 near)`);
    if (propNames(arg).filter((n) => n === 'near').length !== 1)
      out.push(`${file}:legacyKeyedEffects 的 near 不是恰一个`);
    const near = propOf(arg, 'near');
    if (near === undefined || !ts.isPropertyAssignment(near)) {
      out.push(`${file}:legacyKeyedEffects 缺 near`);
      continue;
    }
    const init = near.initializer;
    if (!ts.isCallExpression(init) || calleeText(init, sf) !== 'makeNearSourceFor') {
      out.push(`${file}:near 不是 makeNearSourceFor(...) 的调用`);
      continue;
    }
    const lit = init.arguments[0];
    if (lit === undefined || !ts.isObjectLiteralExpression(lit)) {
      out.push(`${file}:makeNearSourceFor 实参不是对象字面量`);
      continue;
    }
    for (const n of propNames(lit)) {
      if (NEAR_SEAMS.includes(n)) out.push(`${file}:生产装配传了测试缝 ${n}`);
      if (n === '<computed>') out.push(`${file}:makeNearSourceFor 实参含无法静态确定的键`);
    }
    // 展开(`...x`)可能带进缝:一律不许
    if (lit.properties.some((p) => ts.isSpreadAssignment(p))) out.push(`${file}:实参含展开`);
  }
  return out;
}

describe('near_wired_both_assembly_points', () => {
  it('legacyKeyedEffects 的生产调用点恰为两处,各自恰一次调用;每处 near 来自 makeNearSourceFor 且不带测试缝', async () => {
    const found: string[] = [];
    // 递归扫 src/rsi/** 全部 .ts(含 personal/ auto/ 等子目录),不靠硬编码清单
    const walk = async (dir: string, out: string[] = []): Promise<string[]> => {
      for (const e of await readDir(path.join(ROOT, dir))) {
        const rel = `${dir}/${e.name}`;
        if (e.isDirectory) await walk(rel, out);
        else if (e.isFile && rel.endsWith('.ts')) out.push(rel);
      }
      return out;
    };
    const files = (await walk('src/rsi')).filter((f) => read(f).includes('legacyKeyedEffects'));
    expect(files.length, '递归扫描必须真的看到文件').toBeGreaterThan(0);
    for (const f of files) {
      const sf = parse(f, read(f));
      const n = all(sf, isCall).filter((c) => calleeText(c, sf) === 'legacyKeyedEffects').length;
      for (let i = 0; i < n; i++) found.push(f);
    }
    expect(found.sort()).toEqual([...NEAR_SITES].sort());
    for (const f of NEAR_SITES) expect(nearWiringProblems(f, read(f)), f).toEqual([]);
  });

  it('正向对照:缺 near / 非 makeNearSourceFor / 传 algo 或 fpKey / 展开 都被报出;合规写法不报', () => {
    const ok =
      'const k = legacyKeyedEffects({ sink, store, near: makeNearSourceFor({ io, home, gitDir, gitPath, gitSpawn }) });';
    expect(nearWiringProblems('v.ts', ok)).toEqual([]);
    const bad = [
      'const k = legacyKeyedEffects({ sink, store });',
      'const k = legacyKeyedEffects({ sink, store, near: other });',
      'const k = legacyKeyedEffects({ sink, store, near: makeNearSourceFor({ io, algo }) });',
      'const k = legacyKeyedEffects({ sink, store, near: makeNearSourceFor({ io, fpKey }) });',
      'const k = legacyKeyedEffects({ sink, store, near: makeNearSourceFor({ io, ...extra }) });',
      'const k = legacyKeyedEffects(args);',
      "const k = legacyKeyedEffects({ sink, store, near: makeNearSourceFor({ io, 'algo': a }) });",
      "const k = legacyKeyedEffects({ sink, store, near: makeNearSourceFor({ io, 'fpKey': k }) });",
      'const k = legacyKeyedEffects({ sink, store, near: makeNearSourceFor({ io, [key]: v }) });',
      'const k = legacyKeyedEffects({ sink, store, near: makeNearSourceFor({ io }), ...more });',
      'const k = legacyKeyedEffects({ sink, store, near: makeNearSourceFor({ io }), near: other });',
    ];
    for (const b of bad) expect(nearWiringProblems('v.ts', b), b).not.toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// marks_store_assembled_with_both_locks
// ---------------------------------------------------------------------------
export function marksLockProblems(file: string, text: string): string[] {
  const sf = parse(file, text);
  const calls = all(sf, isCall).filter((c) => calleeText(c, sf) === 'makeMarksStore');
  if (calls.length !== 1) return [`${file}:makeMarksStore 调用数 ${calls.length} ≠ 1`];
  const lit = (calls[0] as ts.CallExpression).arguments[0];
  if (lit === undefined || !ts.isObjectLiteralExpression(lit))
    return [`${file}:实参不是对象字面量`];
  // 与 near 检查同口径(R6-2):后置展开 / 计算键 / 重复键都可能把 `held` 覆盖成单锁,实参本身必须没有这些
  const guard: string[] = [];
  if (lit.properties.some((p) => ts.isSpreadAssignment(p))) {
    guard.push(`${file}:makeMarksStore 实参含展开(可能覆盖 held)`);
  }
  if (propNames(lit).includes('<computed>')) {
    guard.push(`${file}:makeMarksStore 实参含无法静态确定的键(可能覆盖 held)`);
  }
  if (propNames(lit).filter((n) => n === 'held').length > 1) {
    guard.push(`${file}:makeMarksStore 的 held 重复(后者覆盖前者)`);
  }
  if (guard.length > 0) return guard;
  const held = propOf(lit, 'held');
  if (held === undefined || !ts.isPropertyAssignment(held)) return [`${file}:缺 held`];
  if (!ts.isArrayLiteralExpression(held.initializer)) return [`${file}:held 不是数组字面量`];
  const els = held.initializer.elements.map((e) => e.getText(sf));
  return JSON.stringify(els) === JSON.stringify(['ctx.lock', 'held'])
    ? []
    : [`${file}:held 必须恰为 [ctx.lock, held](rsi 锁 + 个人锁),实际 [${els.join(', ')}]`];
}

describe('marks_store_assembled_with_both_locks', () => {
  it('assemble-growth 的 makeMarksStore 带 rsi 锁与个人锁两把;`held` 变量取 k.locks.personal', () => {
    const t = read('src/rsi/assemble-growth.ts');
    expect(marksLockProblems('src/rsi/assemble-growth.ts', t)).toEqual([]);
    const sf = parse('assemble-growth.ts', t);
    const decl = all(sf, ts.isVariableDeclaration).find(
      (d) => ts.isIdentifier(d.name) && d.name.text === 'held',
    );
    expect(decl?.initializer?.getText(sf)).toBe('k.locks.personal');
  });
  it('正向对照:少一把 / 顺序错 / 多一把 / 数组外传入 都被报出', () => {
    const mk = (held: string): string => `const m = makeMarksStore({ fs, held: ${held} });`;
    expect(marksLockProblems('v.ts', mk('[ctx.lock, held]'))).toEqual([]);
    for (const b of [
      '[ctx.lock]',
      '[held]',
      '[held, ctx.lock]',
      '[ctx.lock, held, x]',
      'locks',
      '[]',
    ]) {
      expect(marksLockProblems('v.ts', mk(b)), b).not.toEqual([]);
    }
  });
  it('后置覆盖反例(R6-2):后置展开 / 计算键 / 重复 held / 字符串键的第二个 held 都被报出;单一 held 的合规写法对照不报', () => {
    expect(
      marksLockProblems('v.ts', 'const m = makeMarksStore({ fs, held: [ctx.lock, held] });'),
    ).toEqual([]);
    for (const b of [
      'const m = makeMarksStore({ fs, held: [ctx.lock, held], ...overrides });',
      'const m = makeMarksStore({ fs, held: [ctx.lock, held], [k]: [ctx.lock] });',
      'const m = makeMarksStore({ fs, held: [ctx.lock, held], held: [ctx.lock] });',
      "const m = makeMarksStore({ fs, held: [ctx.lock, held], 'held': [ctx.lock] });",
    ]) {
      expect(marksLockProblems('v.ts', b), b).not.toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------
// step_deps_literal_has_judge / s3_judge_run_not_nested_in_any_write_adapter
// ---------------------------------------------------------------------------
/** 联合 / undefined / any / unknown / null 之类放宽类型:必传属性不许出现 */
function isLooseType(t: ts.TypeNode): boolean {
  if (ts.isUnionTypeNode(t) || ts.isParenthesizedTypeNode(t)) return true;
  return (
    t.kind === ts.SyntaxKind.UndefinedKeyword ||
    t.kind === ts.SyntaxKind.AnyKeyword ||
    t.kind === ts.SyntaxKind.UnknownKeyword ||
    t.kind === ts.SyntaxKind.NeverKeyword ||
    t.kind === ts.SyntaxKind.VoidKeyword ||
    (ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword)
  );
}
const typeRefName = (t: ts.TypeNode): string | undefined =>
  ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName) ? t.typeName.text : undefined;

/** 属性签名 `prop` 恰一个、必选(无 `?`)且类型恰为 `want` 引用(非联合、非 any / undefined) */
function requiredPropProblem(
  members: readonly ts.TypeElement[],
  prop: string,
  want: string,
  where: string,
): string | undefined {
  const m = members.filter(
    (e): e is ts.PropertySignature =>
      ts.isPropertySignature(e) && ts.isIdentifier(e.name) && e.name.text === prop,
  );
  const sig = m[0];
  if (m.length !== 1 || sig === undefined) return `${where}:没有恰一个 ${prop} 属性签名`;
  if (sig.questionToken !== undefined) return `${where}:${prop} 是可选属性(?:)`;
  if (sig.type === undefined) return `${where}:${prop} 没有类型`;
  if (isLooseType(sig.type)) return `${where}:${prop} 类型含联合 / undefined / any`;
  if (typeRefName(sig.type) !== want) return `${where}:${prop} 类型不是 ${want}`;
  return undefined;
}

/** 上游:`S2Ports.judge` 必选(`ra.ports.s2.judge` 因此不可能是 undefined) */
export function s2PortsJudgeProblems(file: string, text: string): string[] {
  const sf = parse(file, text);
  const itf = all(sf, ts.isInterfaceDeclaration).find((d) => d.name.text === 'S2Ports');
  if (itf === undefined) return [`${file}:没有 S2Ports 接口`];
  const p = requiredPropProblem(itf.members, 'judge', 'JudgeReduceSlot', `${file}:S2Ports`);
  return p === undefined ? [] : [p];
}

export function stepDepsProblems(file: string, text: string): string[] {
  const sf = parse(file, text);
  const decls = all(sf, ts.isVariableDeclaration).filter(
    (d) => ts.isIdentifier(d.name) && d.name.text === 'stepDeps',
  );
  const decl = decls[0];
  if (decls.length !== 1 || decl === undefined)
    return [`${file}:stepDeps 声明数 ${decls.length} ≠ 1`];
  const out: string[] = [];
  // 类型:`StepDeps & { readonly judge: JudgeStepHook }`(交叉;含 StepDeps 引用;字面量成员的 judge 必选且类型精确)
  const ty = decl.type;
  if (ty === undefined || !ts.isIntersectionTypeNode(ty)) {
    out.push(`${file}:stepDeps 的类型不是 StepDeps & { judge: JudgeStepHook }(交叉类型)`);
  } else {
    if (!ty.types.some((t) => typeRefName(t) === 'StepDeps'))
      out.push(`${file}:stepDeps 的交叉类型不含 StepDeps`);
    const lits = ty.types.filter(ts.isTypeLiteralNode);
    const first = lits[0];
    if (lits.length !== 1 || first === undefined)
      out.push(`${file}:stepDeps 交叉类型的字面量成员数 ${lits.length} ≠ 1`);
    else {
      const p = requiredPropProblem(first.members, 'judge', 'JudgeStepHook', `${file}:stepDeps`);
      if (p !== undefined) out.push(p);
    }
  }
  const lit = decl.initializer;
  if (lit === undefined || !ts.isObjectLiteralExpression(lit))
    return [...out, `${file}:stepDeps 不是对象字面量`];
  if (lit.properties.some((p) => ts.isSpreadAssignment(p)))
    out.push(`${file}:stepDeps 字面量含展开(可能覆盖 judge)`);
  const js = lit.properties.filter(
    (p) => p.name !== undefined && ts.isIdentifier(p.name) && p.name.text === 'judge',
  );
  const j = js[0];
  if (js.length !== 1 || j === undefined || !ts.isPropertyAssignment(j))
    out.push(`${file}:stepDeps 字面量没有恰一个 judge 属性赋值`);
  else {
    let init: ts.Expression = j.initializer;
    // 允许一层 `as JudgeStepHook`(类型必须恰为 JudgeStepHook,不是 any / 联合)
    if (ts.isAsExpression(init)) {
      if (typeRefName(init.type) !== 'JudgeStepHook')
        out.push(`${file}:judge 的类型断言不是 JudgeStepHook`);
      init = init.expression;
    }
    if (init.getText(sf) !== 'ra.ports.s2.judge')
      out.push(`${file}:judge 不取判官端口 ra.ports.s2.judge`);
  }
  return out;
}

export function judgeNestingProblems(file: string, text: string): string[] {
  const sf = parse(file, text);
  const out: string[] = [];
  for (const c of all(sf, isCall)) {
    if (!/\bwriteAdapter$/.test(calleeText(c, sf))) continue;
    for (const a of c.arguments) {
      for (const id of all(a, ts.isIdentifier)) {
        if (id.text === 'runPersonalStep' || id.text === 'judge')
          out.push(`${file}:writeAdapter 实参里出现 ${id.text}`);
      }
    }
  }
  // `judge:` 属性的初始化表达式不得处在任何 writeAdapter 调用之内
  for (const p of all(sf, ts.isPropertyAssignment)) {
    if (!(ts.isIdentifier(p.name) && p.name.text === 'judge')) continue;
    for (let n: ts.Node | undefined = p.parent; n !== undefined; n = n.parent) {
      if (ts.isCallExpression(n) && /\bwriteAdapter$/.test(calleeText(n, sf)))
        out.push(`${file}:judge 属性嵌在 writeAdapter 内`);
    }
  }
  return out;
}

describe('step_deps_literal_has_judge', () => {
  it('assemble-growth 的 stepDeps:类型必传 judge、字面量带 judge、值取 ra.ports.s2.judge', () => {
    expect(
      stepDepsProblems('src/rsi/assemble-growth.ts', read('src/rsi/assemble-growth.ts')),
    ).toEqual([]);
  });
  it('正向对照:可选 / 联合 / 非交叉 / 缺 judge / 取错来源 / 展开 / any 断言 都被报出', () => {
    const t = 'StepDeps & { readonly judge: JudgeStepHook }';
    const ok = `const stepDeps: ${t} = { store, judge: ra.ports.s2.judge as JudgeStepHook };`;
    expect(stepDepsProblems('v.ts', ok)).toEqual([]);
    for (const b of [
      'const stepDeps: StepDeps = { store, judge: ra.ports.s2.judge };',
      'const stepDeps: StepDeps & { readonly judge?: JudgeStepHook } = { store, judge: ra.ports.s2.judge };',
      'const stepDeps: StepDeps & { readonly judge: JudgeStepHook | undefined } = { store, judge: ra.ports.s2.judge };',
      'const stepDeps: StepDeps & { readonly judge: any } = { store, judge: ra.ports.s2.judge };',
      'const stepDeps: StepDeps & { readonly judge: Other } = { store, judge: ra.ports.s2.judge };',
      'const stepDeps: StepDeps & { readonly other: JudgeStepHook } = { store, judge: ra.ports.s2.judge };',
      'const stepDeps: { readonly judge: JudgeStepHook } = { store, judge: ra.ports.s2.judge };',
      `const stepDeps: ${t} = { store };`,
      `const stepDeps: ${t} = { store, judge: undefined };`,
      `const stepDeps: ${t} = { store, judge: other.judge };`,
      `const stepDeps: ${t} = { store, judge: ra.ports.s2.judge, ...more };`,
      `const stepDeps: ${t} = { store, judge: ra.ports.s2.judge as any };`,
      `const stepDeps: ${t} = { store, judge: ra.ports.s2.judge as JudgeStepHook | undefined };`,
    ]) {
      expect(stepDepsProblems('v.ts', b), b).not.toEqual([]);
    }
  });
  it('上游:S2Ports.judge 必选(真实源码);可选 / 联合 / 缺失变体被报出', () => {
    expect(
      s2PortsJudgeProblems('steps-types.ts', read('src/rsi/personal/steps/steps-types.ts')),
    ).toEqual([]);
    for (const b of [
      'interface S2Ports { readonly judge?: JudgeReduceSlot }',
      'interface S2Ports { readonly judge: JudgeReduceSlot | undefined }',
      'interface S2Ports { readonly other: JudgeReduceSlot }',
    ]) {
      expect(s2PortsJudgeProblems('v.ts', b), b).not.toEqual([]);
    }
  });
});

describe('s3_judge_run_not_nested_in_any_write_adapter', () => {
  it('assemble-growth:没有任何 writeAdapter 实参含 runPersonalStep / judge;judge 属性不在 writeAdapter 之内', () => {
    expect(
      judgeNestingProblems('src/rsi/assemble-growth.ts', read('src/rsi/assemble-growth.ts')),
    ).toEqual([]);
  });
  it('正向对照:整步被包 / 判官被包 / judge 属性嵌在包装里 都被报出', () => {
    for (const b of [
      "const o = await round.writeAdapter('candidate_record', () => runPersonalStep(deps))();",
      "const j = round.writeAdapter('rollback_transition', () => ra.ports.s2.judge.run(x));",
      "const d = round.writeAdapter('candidate_record', () => ({ judge: ra.ports.s2.judge }));",
    ]) {
      expect(judgeNestingProblems('v.ts', b), b).not.toEqual([]);
    }
    expect(
      judgeNestingProblems(
        'v.ts',
        "const s = round.writeAdapter('effects', () => recoverTerminalEffects(d));",
      ),
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// g8_reader_uses_checkJudgeGrowth
// ---------------------------------------------------------------------------
export function g8Problems(readers: string, assembly: string): string[] {
  const out: string[] = [];
  const rs = parse('readers.ts', readers);
  const calls = all(rs, isCall).filter((c) => calleeText(c, rs) === 'checkJudgeGrowth');
  if (calls.length !== 1) out.push(`readers:checkJudgeGrowth 调用数 ${calls.length} ≠ 1`);
  const call = calls[0];
  if (call !== undefined) {
    // 数据流:槽 = `src.judge.slot`;记录 = 同一方法里 `const rec = await src.judge.readRecord(..)`;
    // 调用结果直接是 `judge` 读口的返回值(`return checkJudgeGrowth(..)`,不经改写);其它 return 一律拒绝形状
    if (call.arguments[0]?.getText(rs) !== 'src.judge.slot')
      out.push('readers:checkJudgeGrowth 的槽参数不是 src.judge.slot');
    const ret = call.parent;
    if (!ts.isReturnStatement(ret)) {
      out.push('readers:checkJudgeGrowth 的结果没有被直接 return');
    } else {
      let fn: ts.Node | undefined = ret.parent;
      while (fn !== undefined && !ts.isFunctionLike(fn)) fn = fn.parent;
      if (
        fn === undefined ||
        !ts.isMethodDeclaration(fn) ||
        !ts.isIdentifier(fn.name) ||
        fn.name.text !== 'judge'
      ) {
        out.push('readers:checkJudgeGrowth 不在 GrowthReaders.judge 方法里');
      } else {
        const recArg = call.arguments[1];
        const recDecl = all(fn, ts.isVariableDeclaration).find(
          (d) =>
            ts.isIdentifier(d.name) && recArg !== undefined && d.name.text === recArg.getText(rs),
        );
        // 记录读取:`await src.judge.readRecord(<第 2 形参>.cand.id)`——实参必须是**当前候选**的 id(R6-1:换成别的候选 id 不得通过)
        const init = recDecl?.initializer;
        const reqName = fn.parameters[1]?.name.getText(rs);
        const readCall =
          init !== undefined && ts.isAwaitExpression(init) && ts.isCallExpression(init.expression)
            ? init.expression
            : undefined;
        if (
          readCall === undefined ||
          reqName === undefined ||
          calleeText(readCall, rs) !== 'src.judge.readRecord' ||
          readCall.arguments.length !== 1 ||
          readCall.arguments[0]?.getText(rs) !== `${reqName}.cand.id`
        )
          out.push(
            'readers:checkJudgeGrowth 的记录参数不是 await src.judge.readRecord(<req>.cand.id) 的结果',
          );
        // 其它 return:必须是对象字面量,且**顶层** `ok` 恰为 `false`(不是嵌套在 detail 里、不含展开 / 重复键 / 计算键)
        for (const r of all(fn, ts.isReturnStatement).filter((x) => x !== ret)) {
          const e = r.expression;
          const okProps =
            e !== undefined && ts.isObjectLiteralExpression(e)
              ? e.properties.filter(
                  (q) =>
                    ts.isPropertyAssignment(q) &&
                    (ts.isIdentifier(q.name) || ts.isStringLiteral(q.name)) &&
                    q.name.text === 'ok',
                )
              : [];
          const only = okProps[0];
          if (
            e === undefined ||
            !ts.isObjectLiteralExpression(e) ||
            e.properties.some(
              (q) =>
                ts.isSpreadAssignment(q) ||
                (q.name !== undefined && ts.isComputedPropertyName(q.name)),
            ) ||
            okProps.length !== 1 ||
            only === undefined ||
            !ts.isPropertyAssignment(only) ||
            only.initializer.kind !== ts.SyntaxKind.FalseKeyword
          )
            out.push(`readers:judge 方法有非拒绝的其它 return:${r.getText(rs)}`);
        }
      }
    }
  }
  const as = parse('assemble-growth.ts', assembly);
  const slots = all(as, ts.isPropertyAssignment).filter(
    (p) => ts.isIdentifier(p.name) && p.name.text === 'slot',
  );
  const slot = slots[0];
  if (slots.length !== 1 || slot === undefined)
    out.push(`assemble-growth:slot 赋值数 ${slots.length} ≠ 1`);
  else if (slot.initializer.getText(as) !== 'ra.judgeGrowth')
    out.push('assemble-growth:judge 读口的 slot 不取 ra.judgeGrowth');
  else {
    const owner = slot.parent.parent;
    if (
      !ts.isPropertyAssignment(owner) ||
      !ts.isIdentifier(owner.name) ||
      owner.name.text !== 'judge'
    )
      out.push('assemble-growth:slot 不在 judge 读口来源里');
  }
  return out;
}

describe('g8_reader_uses_checkJudgeGrowth', () => {
  it('G8 读端调 checkJudgeGrowth 恰一次且数据流成立;装配把 ra.judgeGrowth 作槽传入', () => {
    expect(
      g8Problems(read('src/rsi/personal/growth/readers.ts'), read('src/rsi/assemble-growth.ts')),
    ).toEqual([]);
  });
  it('正向对照:不调 / 槽取错 / 记录取错 / 结果被改写 / 其它分支放行 / 位置错 都被报出', () => {
    const okR =
      'const m = { async judge(_r, req) { const rec = await src.judge.readRecord(req.cand.id); if (rec === null) return { ok: false, code: "x" }; return checkJudgeGrowth(src.judge.slot, rec); } };';
    const okA = 'const x = { judge: { slot: ra.judgeGrowth } };';
    expect(g8Problems(okR, okA)).toEqual([]);
    for (const bad of [
      'export const f = () => true;',
      okR.replace('src.judge.slot', 'other.slot'),
      okR.replace('await src.judge.readRecord(req.cand.id)', 'fake'),
      okR.replace(
        'return checkJudgeGrowth(src.judge.slot, rec);',
        'const v = checkJudgeGrowth(src.judge.slot, rec); return { ok: true };',
      ),
      okR.replace('return { ok: false, code: "x" }', 'return { ok: true }'),
      okR.replace('async judge(', 'async other('),
      // R6-1:读取参数换成别的候选 id;`ok: false` 只出现在嵌套对象里 / 顶层 ok 为 true;展开覆盖
      okR.replace('req.cand.id', 'other.id'),
      okR.replace('return { ok: false, code: "x" }', 'return { ok: true, detail: { ok: false } }'),
      okR.replace('return { ok: false, code: "x" }', 'return { ok: false, ...more, code: "x" }'),
      okR.replace('return { ok: false, code: "x" }', 'return { code: "x", detail: { ok: false } }'),
    ]) {
      expect(g8Problems(bad, okA), bad).not.toEqual([]);
    }
    expect(g8Problems(okR, 'const x = { judge: { slot: other } };')).not.toEqual([]);
    expect(g8Problems(okR, 'const x = { other: { slot: ra.judgeGrowth } };')).not.toEqual([]);
  });
});
