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
const propNames = (o: ts.ObjectLiteralExpression): string[] =>
  o.properties.map((p) => (p.name !== undefined && ts.isIdentifier(p.name) ? p.name.text : '?'));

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
});

// ---------------------------------------------------------------------------
// step_deps_literal_has_judge / s3_judge_run_not_nested_in_any_write_adapter
// ---------------------------------------------------------------------------
export function stepDepsProblems(file: string, text: string): string[] {
  const sf = parse(file, text);
  const decl = all(sf, ts.isVariableDeclaration).find(
    (d) => ts.isIdentifier(d.name) && d.name.text === 'stepDeps',
  );
  if (decl === undefined) return [`${file}:没有 stepDeps 声明`];
  const out: string[] = [];
  const ty = decl.type?.getText(sf) ?? '';
  if (!/\bjudge\b/.test(ty)) out.push(`${file}:stepDeps 的类型没有把 judge 标为必传`);
  const lit = decl.initializer;
  if (lit === undefined || !ts.isObjectLiteralExpression(lit))
    return [...out, `${file}:stepDeps 不是对象字面量`];
  const j = propOf(lit, 'judge');
  if (j === undefined || !ts.isPropertyAssignment(j)) out.push(`${file}:stepDeps 字面量缺 judge`);
  else if (!/^ra\.ports\.s2\.judge\b/.test(j.initializer.getText(sf)))
    out.push(`${file}:judge 不取判官端口 ra.ports.s2.judge`);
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
  it('正向对照:缺类型约束 / 缺 judge / 取错来源 都被报出', () => {
    const ok =
      'const stepDeps: StepDeps & { readonly judge: J } = { store, judge: ra.ports.s2.judge };';
    expect(stepDepsProblems('v.ts', ok)).toEqual([]);
    for (const b of [
      'const stepDeps: StepDeps = { store, judge: ra.ports.s2.judge };',
      'const stepDeps: StepDeps & { readonly judge: J } = { store };',
      'const stepDeps: StepDeps & { readonly judge: J } = { store, judge: undefined };',
      'const stepDeps: StepDeps & { readonly judge: J } = { store, judge: other.judge };',
    ]) {
      expect(stepDepsProblems('v.ts', b), b).not.toEqual([]);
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
  const as = parse('assemble-growth.ts', assembly);
  const slot = all(as, ts.isPropertyAssignment).find(
    (p) => ts.isIdentifier(p.name) && p.name.text === 'slot',
  );
  if (slot === undefined || slot.initializer.getText(as) !== 'ra.judgeGrowth')
    out.push('assemble-growth:judge 读口的 slot 不取 ra.judgeGrowth');
  return out;
}

describe('g8_reader_uses_checkJudgeGrowth', () => {
  it('G8 读端调 checkJudgeGrowth 恰一次;装配把 ra.judgeGrowth 作槽传入', () => {
    expect(
      g8Problems(read('src/rsi/personal/growth/readers.ts'), read('src/rsi/assemble-growth.ts')),
    ).toEqual([]);
  });
  it('正向对照:不调 / 槽取错 都被报出', () => {
    const okR = 'export const f = (s, r) => checkJudgeGrowth(s, r);';
    const okA = 'const x = { judge: { slot: ra.judgeGrowth } };';
    expect(g8Problems(okR, okA)).toEqual([]);
    expect(g8Problems('export const f = () => true;', okA)).not.toEqual([]);
    expect(g8Problems(okR, 'const x = { judge: { slot: other } };')).not.toEqual([]);
  });
});
