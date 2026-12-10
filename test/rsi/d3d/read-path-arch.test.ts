/**
 * D3d 高 2(W0-40 第 17 条)架构门:**读路径零写**。只读源码,不跑装配(行为证明见 `test/rsi/personal/pure-read.test.ts`:整个世界快照前后相等):
 *  - `readPersonalFilesPure`(commit.ts)的函数体不引用任何写 / 恢复 / 收紧 / 建目录符号,且每个 `gitMust` 调用都带 `readOnly: true`;
 *  - `personalRepoPureReader`(candidate-repo.ts)不引用 `commitPersonal` / `readPersonalFiles` / `openPersonalRepo`(它没有写出口);
 *  - S3 装配(`assemble-growth.ts`)里:`k.auth`(会写的 `personalRepoStore`)只许作为 `.commit`(叶子写端口)的接收者且在 `writeAdapter(...)` 实参里;其余(含传给 `recoverTerminalEffects` 当 store)不许;
 *    `openPersonalRepo` 只有 `{ mode: 'bootstrap' }` 一处;不引用 `readPersonalFiles` / `personalRepoStore`。
 * 每条都有正向对照(虚拟违规源码必须被同一检查报出)。
 */
import * as path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { readTextSync } from '../../../src/io/read-fs.js';
import { ROOT } from '../closure-util.js';

const parse = (file: string, text: string): ts.SourceFile =>
  ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const read = (rel: string): string => readTextSync(path.join(ROOT, rel));

function all(root: ts.Node, pred: (n: ts.Node) => boolean): ts.Node[] {
  const out: ts.Node[] = [];
  const visit = (n: ts.Node): void => {
    if (pred(n)) out.push(n);
    ts.forEachChild(n, visit);
  };
  visit(root);
  return out;
}

export interface RootUse {
  readonly key: string;
  /** 代表 `root.key` 的节点:属性访问 / 下标访问 / 解构元素 */
  readonly node: ts.Node;
}

const isWrapper = (n: ts.Node): boolean =>
  ts.isParenthesizedExpression(n) ||
  ts.isNonNullExpression(n) ||
  ts.isAsExpression(n) ||
  ts.isSatisfiesExpression(n) ||
  ts.isTypeAssertionExpression(n);

/** 标识符是声明 / 属性名 / 类型位置(不是对变量的取值) */
function isNonValueIdentifier(id: ts.Identifier): boolean {
  const p = id.parent;
  return (
    (ts.isPropertyAccessExpression(p) && p.name === id) ||
    (ts.isPropertyAssignment(p) && p.name === id) ||
    (ts.isVariableDeclaration(p) && p.name === id) ||
    (ts.isBindingElement(p) && (p.name === id || p.propertyName === id)) ||
    (ts.isParameter(p) && p.name === id) ||
    ((ts.isPropertySignature(p) ||
      ts.isMethodSignature(p) ||
      ts.isMethodDeclaration(p) ||
      ts.isPropertyDeclaration(p) ||
      ts.isFunctionDeclaration(p)) &&
      p.name === id) ||
    ts.isTypeReferenceNode(p) ||
    ts.isQualifiedName(p) ||
    ts.isImportSpecifier(p) ||
    ts.isExportSpecifier(p)
  );
}

/**
 * 按 AST 收集 `root`(及其别名 `const a = root`、括号 / as / 非空断言包裹)的成员使用:
 *  - 点访问 `root.x`、字面量键下标 `root['x']`、解构 `const { x } = root`(含改名、字面量计算键)都计入 `uses`;
 *  - 计算键(非字面量)的下标、数组解构、rest(`...r`)、整体外泄(传参 / 展开 / 放进对象或数组 / 赋值 / 返回)计入 `leaks`——这些写法都能绕过按成员名的检查。
 * 作用域 = 调用方给的子树(同名参数在别处不受影响)。
 */
export function rootUses(
  sf: ts.SourceFile,
  scope: ts.Node,
  root: string,
): { uses: RootUse[]; leaks: string[] } {
  const aliases = new Set([root]);
  let uses: RootUse[] = [];
  let leaks: string[] = [];
  for (let changed = true; changed;) {
    changed = false;
    uses = [];
    leaks = [];
    for (const id of all(
      scope,
      (x) => ts.isIdentifier(x) && aliases.has(x.text),
    ) as ts.Identifier[]) {
      if (isNonValueIdentifier(id)) continue;
      let cur: ts.Node = id;
      while (isWrapper(cur.parent)) cur = cur.parent;
      const par = cur.parent;
      if (ts.isPropertyAccessExpression(par) && par.expression === cur) {
        uses.push({ key: par.name.text, node: par });
      } else if (ts.isElementAccessExpression(par) && par.expression === cur) {
        const a = par.argumentExpression;
        if (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a)) {
          uses.push({ key: a.text, node: par });
        } else {
          leaks.push(`${root} 的计算属性访问(键不是字面量):${par.getText(sf)}`);
        }
      } else if (ts.isVariableDeclaration(par) && par.initializer === cur) {
        if (ts.isIdentifier(par.name)) {
          if (!aliases.has(par.name.text)) {
            aliases.add(par.name.text);
            changed = true;
          }
        } else if (ts.isObjectBindingPattern(par.name)) {
          for (const el of par.name.elements) {
            if (el.dotDotDotToken !== undefined) {
              leaks.push(`${root} 被 rest 解构(整体外泄):${par.getText(sf)}`);
              continue;
            }
            const pn = el.propertyName;
            if (pn !== undefined && ts.isComputedPropertyName(pn)) {
              const e = pn.expression;
              if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) {
                uses.push({ key: e.text, node: el });
              } else leaks.push(`${root} 的解构计算键(不是字面量):${par.getText(sf)}`);
            } else {
              const nm = pn ?? el.name;
              uses.push({
                key: ts.isIdentifier(nm) || ts.isStringLiteral(nm) ? nm.text : '?',
                node: el,
              });
            }
          }
        } else {
          leaks.push(`${root} 被数组解构:${par.getText(sf)}`);
        }
      } else {
        leaks.push(`${root} 整体外泄(传参 / 展开 / 赋值 / 放进字面量):${par.getText(sf)}`);
      }
    }
  }
  return { uses, leaks };
}

const WRITE_SYMBOLS: ReadonlySet<string> = new Set([
  'openPersonalRepo',
  'makeCtx',
  'ensureEmptyDir',
  'tightenGitDir',
  'tightenRepoGitDir',
  'writeHead',
  'writeJournal',
  'removeJournal',
  'settleHalfMovedJournal',
  'recoverCommitJournal',
  'recoverBootstrap',
  'bootstrapRepo',
  'writePhase',
  'syncWorktree',
  'recordHeadAndFinish',
  'moveJournalToTombstone',
  'restoreJournalFromTombstone',
  'removeVerifiedTombstone',
  'rewritePersonalHead',
  'commitPersonal',
  'mkdirp',
  'writeFile',
  'remove',
  'rename',
  'unlink',
]);

/** 去掉括号 / 非空断言 / as / 类型断言 / satisfies 包裹:`(gitMust)(…)`、`(round as X).writeAdapter` 与裸写法同判 */
function unwrap(e: ts.Expression): ts.Expression {
  let cur = e;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isTypeAssertionExpression(cur) ||
    ts.isSatisfiesExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

/** 调用目标的规范文本:去包裹后,成员访问的接收者也去包裹(`(round as any).writeAdapter` → `round.writeAdapter`) */
function calleeKey(e: ts.Expression, sf: ts.SourceFile): string {
  const c = unwrap(e);
  return ts.isPropertyAccessExpression(c)
    ? `${calleeKey(c.expression, sf)}.${c.name.text}`
    : c.getText(sf);
}

/** 选项对象里的属性名(标识符 / 字符串字面量);计算键 → null(静态上不能证明不是它) */
function keyName(p: ts.ObjectLiteralElementLike): string | null | undefined {
  if (ts.isSpreadAssignment(p)) return undefined;
  if (ts.isComputedPropertyName(p.name)) return null;
  return ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : undefined;
}

/** 对象字面量里 `key` 的最终取值能否静态证明 = `want`:无展开、无计算键、恰一个同名属性且为 want */
function literalPropIs(o: ts.Expression | undefined, key: string, want: ts.SyntaxKind): boolean {
  if (o === undefined || !ts.isObjectLiteralExpression(o)) return false;
  if (o.properties.some((p) => ts.isSpreadAssignment(p) || keyName(p) === null)) return false;
  const hits = o.properties.filter((p) => keyName(p) === key);
  const only = hits[0];
  return (
    hits.length === 1 &&
    only !== undefined &&
    ts.isPropertyAssignment(only) &&
    only.initializer.kind === want
  );
}

function fnBody(sf: ts.SourceFile, name: string): ts.Node | null {
  const fn = all(
    sf,
    (n) => ts.isFunctionDeclaration(n) && n.name?.text === name && n.body !== undefined,
  )[0] as ts.FunctionDeclaration | undefined;
  return fn?.body ?? null;
}

export function pureReadProblems(file: string, text: string): string[] {
  const sf = parse(file, text);
  const body = fnBody(sf, 'readPersonalFilesPure');
  if (body === null) return ['readPersonalFilesPure 不存在'];
  const out: string[] = [];
  for (const n of all(body, (x) => ts.isIdentifier(x))) {
    const t = (n as ts.Identifier).text;
    if (WRITE_SYMBOLS.has(t)) out.push(`纯读入口引用了写 / 恢复符号 ${t}`);
  }
  // `gitMust` 只许作为被直接调用的目标(去括号 / as 之后);别名、传参、放进对象都无法证明实参里有 readOnly
  const callees = new Set<ts.Node>();
  for (const c of all(body, (x) => ts.isCallExpression(x)) as ts.CallExpression[]) {
    const callee = unwrap(c.expression);
    if (callee.getText(sf) !== 'gitMust') continue;
    callees.add(callee);
    // 实参 `{ readOnly: true }` 必须静态可证:无后置展开 / 计算键 / 重复键(调用**实际收到**的值,不是源码里出现过这个词)
    if (!literalPropIs(c.arguments[3], 'readOnly', ts.SyntaxKind.TrueKeyword)) {
      out.push('gitMust 调用缺 { readOnly: true }');
    }
  }
  for (const i of all(body, (x) => ts.isIdentifier(x)) as ts.Identifier[]) {
    if (i.text === 'gitMust' && !callees.has(i))
      out.push('gitMust 被别名 / 外传(不是直接调用目标)');
  }
  return out;
}

export function pureReaderFactoryProblems(file: string, text: string): string[] {
  const sf = parse(file, text);
  const body = fnBody(sf, 'personalRepoPureReader');
  if (body === null) return ['personalRepoPureReader 不存在'];
  const bad = new Set([
    'commitPersonal',
    'readPersonalFiles',
    'openPersonalRepo',
    'personalRepoStore',
  ]);
  return (all(body, (x) => ts.isIdentifier(x)) as ts.Identifier[])
    .filter((i) => bad.has(i.text))
    .map((i) => `纯读读口引用了 ${i.text}`);
}

export function growthAssemblyReadProblems(file: string, text: string): string[] {
  const sf = parse(file, text);
  const out: string[] = [];
  for (const i of all(sf, (x) => ts.isIdentifier(x)) as ts.Identifier[]) {
    if (i.text === 'readPersonalFiles' || i.text === 'personalRepoStore') {
      // import 声明里的名字也算(装配层不该引入会写的读入口)
      out.push(`S3 装配引用了 ${i.text}`);
    }
  }
  // 按 AST 找 `k`(及其别名)上的 `auth` 访问:点访问 / 字面量键的下标访问 / 解构都算;计算键、rest、整体外泄(传参、展开、赋值给对象 / 数组)直接报
  const kUses = rootUses(sf, fnBody(sf, 'makeGrowthStep') ?? sf, 'k');
  out.push(...kUses.leaks);
  for (const u of kUses.uses.filter((x) => x.key === 'auth')) {
    const p = u.node.parent;
    // `k.auth` 只许作为 `.commit` 的接收者,且该调用在某个 `writeAdapter(...)` 实参里;其余(含传给 `recoverTerminalEffects` 当 store、解构出来、起别名)一律不许
    const isCommitRecv =
      (ts.isPropertyAccessExpression(p) && p.expression === u.node && p.name.text === 'commit') ||
      (ts.isElementAccessExpression(p) &&
        p.expression === u.node &&
        (ts.isStringLiteral(p.argumentExpression) ||
          ts.isNoSubstitutionTemplateLiteral(p.argumentExpression)) &&
        p.argumentExpression.text === 'commit');
    if (!isCommitRecv) {
      out.push(`k.auth 不是 .commit 的接收者(会写的读入口不许出现在 S3 装配里):${p.getText(sf)}`);
      continue;
    }
    // 必须在某个 `writeAdapter(...)` 调用的**回调体内**(该调用的某个实参本身就是函数表达式,commit 在函数体里延迟执行);
    // 写在实参表达式里(如逗号表达式)会在包装器看到之前就执行,不算包装
    let child: ts.Node = p;
    let a: ts.Node | undefined = p.parent;
    let inFn = false;
    let wrapped = false;
    while (a !== undefined) {
      if (ts.isArrowFunction(a) || ts.isFunctionExpression(a)) inFn = true;
      // 包装器必须是 `round.writeAdapter(...)` 本身(去括号 / as 后);`otherWriteAdapter(...)`、别名都不算
      if (ts.isCallExpression(a) && calleeKey(a.expression, sf) === 'round.writeAdapter') {
        wrapped =
          inFn &&
          a.arguments.some(
            (arg) => arg === child && (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)),
          );
        break;
      }
      child = a;
      a = a.parent;
    }
    if (!wrapped) out.push(`k.auth.commit 出现在 writeAdapter 之外:${p.getText(sf)}`);
  }
  const opens = (all(sf, (x) => ts.isCallExpression(x)) as ts.CallExpression[]).filter(
    (c) => unwrap(c.expression).getText(sf) === 'openPersonalRepo',
  );
  // `openPersonalRepo` 只许作为被直接调用的目标(import 说明符除外):别名(`const open = openPersonalRepo`)、传参、对象成员都会让调用点统计失效
  const openCallees = new Set<ts.Node>(opens.map((c) => unwrap(c.expression)));
  for (const i of all(sf, (x) => ts.isIdentifier(x)) as ts.Identifier[]) {
    if (i.text !== 'openPersonalRepo' || openCallees.has(i)) continue;
    if (ts.isImportSpecifier(i.parent)) continue;
    out.push('openPersonalRepo 被别名 / 外传(不是直接调用目标)');
  }
  if (opens.length > 1)
    out.push(`openPersonalRepo 调用点只许一处(文件头约定),实际 ${opens.length} 处`);
  for (const c of opens) {
    const o = c.arguments[2];
    const modeLit =
      o !== undefined &&
      ts.isObjectLiteralExpression(o) &&
      o.properties.some(
        (p) =>
          ts.isPropertyAssignment(p) &&
          keyName(p) === 'mode' &&
          ts.isStringLiteral(p.initializer) &&
          p.initializer.text === 'bootstrap',
      );
    if (!modeLit) out.push('openPersonalRepo 只许 { mode: "bootstrap" }(读模式会写)');
    // 展开(`...opts`)可能覆盖 mode,无法静态排除 → 报红
    else if (o.properties.some((p) => ts.isSpreadAssignment(p))) {
      out.push('openPersonalRepo 的选项对象含展开(可能覆盖 mode),不许');
    }
    // 计算键 / 重复 mode(后者覆盖前者)同样无法静态证明
    else if (
      o.properties.some((p) => keyName(p) === null) ||
      o.properties.filter((p) => keyName(p) === 'mode').length !== 1
    ) {
      out.push('openPersonalRepo 的选项对象含计算键或重复 mode(可能覆盖),不许');
    }
  }
  return out;
}

export function gateClassifyProblems(growth: string, read: string): string[] {
  const sf = parse('assemble-growth.ts', growth);
  const r = rootUses(sf, fnBody(sf, 'makeGrowthStep') ?? sf, 'reads');
  const names = r.uses.map((x) => x.key);
  const out: string[] = [...r.leaks];
  if (names.includes('classify')) out.push('S3 装配使用了带记忆的 reads.classify');
  if (!names.includes('classifyFresh')) out.push('S3 装配没有用 reads.classifyFresh');
  // 形状钉子(次要;行为证明见 classify-fresh.test.ts 的 replay_observer_unmemoized_across_calls 与 shadow-observe-snapshot.test.ts)
  if (!/const observer = observerOf\(\(\) => classifierFor\(d\.io, d\.cfg\)\);/.test(read)) {
    out.push('replay 观测端口没有用无记忆分类');
  }
  return out;
}

describe('读路径零写(架构门)', () => {
  it('readPersonalFilesPure_has_no_write_symbols', () => {
    expect(pureReadProblems('commit.ts', read('src/rsi/personal/commit.ts'))).toEqual([]);
  });
  it('正向对照:纯读入口里调了 tightenGitDir / makeCtx / 不带 readOnly 的 gitMust 会被报出', () => {
    const bad = `export async function readPersonalFilesPure(deps) {
      const c = await makeCtx(deps);
      await tightenGitDir(c);
      return gitMust(git, 'cat-file', ['cat-file']);
    }`;
    expect(pureReadProblems('x.ts', bad)).toEqual([
      '纯读入口引用了写 / 恢复符号 makeCtx',
      '纯读入口引用了写 / 恢复符号 tightenGitDir',
      'gitMust 调用缺 { readOnly: true }',
    ]);
  });

  it('personalRepoPureReader_has_no_write_exit', () => {
    expect(
      pureReaderFactoryProblems('candidate-repo.ts', read('src/rsi/personal/candidate-repo.ts')),
    ).toEqual([]);
  });
  it('正向对照:纯读读口引用 readPersonalFiles / commitPersonal 会被报出', () => {
    const bad = `export function personalRepoPureReader(d, l) { return { readAll: () => readPersonalFiles(d, l, []), c: commitPersonal }; }`;
    expect(pureReaderFactoryProblems('x.ts', bad)).toEqual([
      '纯读读口引用了 readPersonalFiles',
      '纯读读口引用了 commitPersonal',
    ]);
  });

  it('s3_assembly_reads_only_via_pure_reader', () => {
    expect(
      growthAssemblyReadProblems('assemble-growth.ts', read('src/rsi/assemble-growth.ts')),
    ).toEqual([]);
  });
  it('writeAdapter 门认的 `round` 是 makeGrowthStep 步函数形参里解构出的实际回合(不是同名局部变量)', () => {
    const sf = parse('assemble-growth.ts', read('src/rsi/assemble-growth.ts'));
    const body = fnBody(sf, 'makeGrowthStep');
    expect(body).not.toBeNull();
    const fromParam = all(
      body as ts.Node,
      (n) =>
        ts.isBindingElement(n) &&
        ts.isIdentifier(n.name) &&
        n.name.text === 'round' &&
        ts.isObjectBindingPattern(n.parent) &&
        ts.isParameter(n.parent.parent),
    );
    expect(fromParam).toHaveLength(1);
    const others = all(
      body as ts.Node,
      (n) => ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === 'round',
    );
    expect(others, '没有同名局部变量遮蔽').toHaveLength(0);
  });
  it('正向对照:S3 装配里 k.auth.readAll() / openPersonalRepo 读模式 / personalRepoStore 会被报出;写端口包装内的 k.auth 与 .commit 放行', () => {
    const bad = `const a = await k.auth.readAll();
      const b = await openPersonalRepo(d, l, { mode: 'read' });
      const s = personalRepoStore(d, l);`;
    const out = growthAssemblyReadProblems('x.ts', bad);
    expect(out).toContain('S3 装配引用了 personalRepoStore');
    expect(out.some((p) => p.startsWith('k.auth 不是 .commit 的接收者'))).toBe(true);
    expect(out).toContain('openPersonalRepo 只许 { mode: "bootstrap" }(读模式会写)');
    const ok = `const c = round.writeAdapter('candidate_record', (s) => k.auth.commit(s));
      await openPersonalRepo(d, l, { mode: 'bootstrap', auth });`;
    const unwrapped = `const c = (s) => k.auth.commit(s);`;
    expect(growthAssemblyReadProblems('x.ts', unwrapped)).toEqual([
      'k.auth.commit 出现在 writeAdapter 之外:k.auth.commit',
    ]);
    const asStore = `const l = round.writeAdapter('effects', () => recoverTerminalEffects({ store: k.auth }));`;
    expect(growthAssemblyReadProblems('x.ts', asStore)).toEqual([
      'k.auth 不是 .commit 的接收者(会写的读入口不许出现在 S3 装配里):store: k.auth',
    ]);
    expect(growthAssemblyReadProblems('x.ts', ok)).toEqual([]);
  });

  describe('绕过写法反例(每种都必须让门变红;按 AST,不按字面)', () => {
    const wrap = (body: string): string =>
      `export function makeGrowthStep(d) { return async (ctx) => { const k = await ra.kit(); ${body} }; }`;
    const problemsOf = (body: string): string[] => growthAssemblyReadProblems('x.ts', wrap(body));
    it.each([
      [
        '解构:const { auth } = k',
        'const { auth } = k; await auth.readAll();',
        'k.auth 不是 .commit 的接收者',
      ],
      [
        '解构改名:const { auth: a } = k',
        'const { auth: a } = k; await a.readAll();',
        'k.auth 不是 .commit 的接收者',
      ],
      [
        '解构计算字面量键:const { ["auth"]: a } = k',
        "const { ['auth']: a } = k; await a.readAll();",
        'k.auth 不是 .commit 的接收者',
      ],
      [
        '别名:const kk = k; kk.auth.readAll()',
        'const kk = k; await kk.auth.readAll();',
        'k.auth 不是 .commit 的接收者',
      ],
      [
        '别名链 + 括号 / as:const kk = (k as any)',
        'const kk = (k as any); const k3 = kk; await k3.auth.readAll();',
        'k.auth 不是 .commit 的接收者',
      ],
      [
        '字面量下标:k["auth"].readAll()',
        "await k['auth'].readAll();",
        'k.auth 不是 .commit 的接收者',
      ],
      [
        '下标 commit 也要在 writeAdapter 里:k["auth"]["commit"]',
        "const c = (s) => k['auth']['commit'](s);",
        'k.auth.commit 出现在 writeAdapter 之外',
      ],
      ['计算键下标:k[name]', "const n = 'au' + 'th'; await k[n].readAll();", 'k 的计算属性访问'],
      ['拼接键下标:k["a"+"uth"]', "await k['a' + 'uth'].readAll();", 'k 的计算属性访问'],
      ['解构计算键:const { [n]: a } = k', 'const { [n]: a } = k;', 'k 的解构计算键'],
      [
        'rest 解构:const { ...r } = k',
        'const { ...r } = k; await r.auth.readAll();',
        'k 被 rest 解构',
      ],
      ['数组解构:const [a] = k', 'const [a] = k;', 'k 被数组解构'],
      ['整体传参:use(k)', 'use(k);', 'k 整体外泄'],
      ['展开:{ ...k }', 'const o = { ...k }; await o.auth.readAll();', 'k 整体外泄'],
      ['放进对象字面量:{ k }', 'const o = { k }; await o.k.auth.readAll();', 'k 整体外泄'],
      ['赋值:holder.k = k', 'holder.k = k;', 'k 整体外泄'],
    ])('%s', (_name, body, expected) => {
      const out = problemsOf(body);
      expect(
        out.some((p) => p.includes(expected)),
        JSON.stringify(out),
      ).toBe(true);
    });

    it('writeAdapter 门:commit 在实参表达式里提前执行(不在回调体内)→ 红;回调体内 → 放行', () => {
      const early =
        "const c = round.writeAdapter('candidate_record', (k.auth.commit(spec), async () => undefined));";
      expect(problemsOf(early).some((x) => x.includes('出现在 writeAdapter 之外'))).toBe(true);
      const inBody = "const c = round.writeAdapter('candidate_record', (s) => k.auth.commit(s));";
      expect(problemsOf(inBody)).toEqual([]);
      // 回调被别的函数转包(writeAdapter 的实参是 wrap(...) 调用而不是函数本身):延迟执行与否无法静态确定 → 红
      const wrapped =
        "const c = round.writeAdapter('candidate_record', wrap((s) => k.auth.commit(s)));";
      expect(problemsOf(wrapped).some((x) => x.includes('出现在 writeAdapter 之外'))).toBe(true);
    });
    it('openPersonalRepo 门:选项含展开 / 第二个调用点 → 红', () => {
      const spread = "await openPersonalRepo(d, l, { mode: 'bootstrap', ...opts });";
      expect(problemsOf(spread).some((x) => x.includes('含展开'))).toBe(true);
      const two =
        "await openPersonalRepo(d, l, { mode: 'bootstrap', auth }); await openPersonalRepo(d, l, { mode: 'bootstrap', auth });";
      expect(problemsOf(two).some((x) => x.includes('只许一处'))).toBe(true);
      expect(problemsOf("await openPersonalRepo(d, l, { mode: 'bootstrap', auth });")).toEqual([]);
    });
    it('绑定实际调用(R7-2):包装器换成 otherWriteAdapter / 别名 writeAdapter → 红;openPersonalRepo 别名 / 传参 → 红(即使仍保留原 bootstrap 调用);括号 / as 包裹的真调用仍放行', () => {
      const other = "const c = otherWriteAdapter('candidate_record', (s) => k.auth.commit(s));";
      expect(problemsOf(other).some((x) => x.includes('出现在 writeAdapter 之外'))).toBe(true);
      const alias =
        "const w = round.writeAdapter; const c = w('candidate_record', (s) => k.auth.commit(s));";
      expect(problemsOf(alias).some((x) => x.includes('出现在 writeAdapter 之外'))).toBe(true);
      const openAlias =
        "const open = openPersonalRepo; await open(d, l, { mode: 'read' }); await openPersonalRepo(d, l, { mode: 'bootstrap', auth });";
      expect(problemsOf(openAlias).some((x) => x.includes('被别名 / 外传'))).toBe(true);
      const openArg =
        "await run(openPersonalRepo, d, l, { mode: 'read' }); await openPersonalRepo(d, l, { mode: 'bootstrap', auth });";
      expect(problemsOf(openArg).some((x) => x.includes('被别名 / 外传'))).toBe(true);
      const paren = "await (openPersonalRepo)(d, l, { mode: 'bootstrap', auth });";
      expect(problemsOf(paren)).toEqual([]);
      const parenWrap =
        "const c = (round as any).writeAdapter('candidate_record', (s) => k.auth.commit(s));";
      expect(problemsOf(parenWrap)).toEqual([]);
      // 重复 mode(后者覆盖):不许
      const dup = "await openPersonalRepo(d, l, { mode: 'bootstrap', mode: 'read', auth });";
      expect(problemsOf(dup).length).toBeGreaterThan(0);
    });
    it('纯读门绑定实际收到的值(R7-1):后置展开覆盖 readOnly / 计算键 / 重复键 / 括号包裹的调用目标 / gitMust 别名 → 红;合规写法放行', () => {
      const mk = (call: string): string =>
        `export async function readPersonalFilesPure(deps) { ${call} }`;
      const ok = mk("return gitMust(git, 'cat-file', ['cat-file'], { readOnly: true });");
      expect(pureReadProblems('x.ts', ok)).toEqual([]);
      for (const bad of [
        "return gitMust(git, 'cat-file', ['cat-file'], { readOnly: true, ...opts });",
        "return gitMust(git, 'cat-file', ['cat-file'], { readOnly: true, [k]: false });",
        "return gitMust(git, 'cat-file', ['cat-file'], { readOnly: true, readOnly: false });",
        "return (gitMust)(git, 'cat-file', ['cat-file']);",
        "return (gitMust as any)(git, 'cat-file', ['cat-file'], { readOnly: false });",
        "const g = gitMust; return g(git, 'cat-file', ['cat-file']);",
      ]) {
        expect(pureReadProblems('x.ts', mk(bad)), bad).not.toEqual([]);
      }
      // 括号包裹但带合规选项:放行(不是一刀切拒绝括号)
      expect(
        pureReadProblems('x.ts', mk("return (gitMust)(git, 'c', ['c'], { readOnly: true });")),
      ).toEqual([]);
    });
    it('放行对照:读 k 的其它成员(点 / 解构)、auth 只作 writeAdapter 内 .commit 的接收者(点 / 下标)', () => {
      expect(
        problemsOf(
          `const { pure, repoDeps } = k; const x = k.locks; await pure.readAll(); use(repoDeps, x);
          const a = round.writeAdapter('candidate_record', (s) => k.auth.commit(s));
          const b = round.writeAdapter('candidate_record', (s) => k['auth']['commit'](s));`,
        ),
      ).toEqual([]);
    });
    it('作用域:makeGrowthStep 之外同名的 k 不受影响', () => {
      const src = `function other(k) { return k.auth.readAll(); }\nexport function makeGrowthStep(d) { return async () => { const k = 1; return k.pure; }; }`;
      expect(growthAssemblyReadProblems('x.ts', src)).toEqual([]);
    });

    it('reads.classify 的绕过写法同样被门拦下:解构 / 别名 / 字面量下标 / 计算键', () => {
      const wrapR = (body: string): string =>
        `export function makeGrowthStep(d) { return async () => { const reads = assemble(); ${body} }; }`;
      const read = 'const observer = observerOf(() => classifierFor(d.io, d.cfg));';
      const ok = gateClassifyProblems(wrapR('const f = reads.classifyFresh;'), read);
      expect(ok).toEqual([]);
      for (const body of [
        'const f = reads.classifyFresh; const { classify } = reads;',
        'const f = reads.classifyFresh; const r2 = reads; const c = r2.classify;',
        "const f = reads.classifyFresh; const c = reads['classify'];",
        'const f = reads.classifyFresh; const c = reads[name];',
        'const f = reads.classifyFresh; use(reads);',
      ]) {
        expect(gateClassifyProblems(wrapR(body), read), body).not.toEqual([]);
      }
    });
  });

  it('gate_classification_is_unmemoized(W0-40 第 13 条「不缓存」;第 17 条⑤):闸分类与 replay 观测端口走 classifyFresh', () => {
    expect(
      gateClassifyProblems(read('src/rsi/assemble-growth.ts'), read('src/rsi/assemble-read.ts')),
    ).toEqual([]);
  });
  it('正向对照:S3 装配用 reads.classify / replay 观测端口用记忆分类会被报出', () => {
    expect(
      gateClassifyProblems(
        'const classifyKey = reads.classify;',
        'const observer = observerOf(async () => classify);',
      ),
    ).toEqual([
      'S3 装配使用了带记忆的 reads.classify',
      'S3 装配没有用 reads.classifyFresh',
      'replay 观测端口没有用无记忆分类',
    ]);
  });
});
