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
  for (const c of all(body, (x) => ts.isCallExpression(x)) as ts.CallExpression[]) {
    if (c.expression.getText(sf) !== 'gitMust') continue;
    const opt = c.arguments[3];
    const ok =
      opt !== undefined &&
      ts.isObjectLiteralExpression(opt) &&
      opt.properties.some(
        (p) =>
          ts.isPropertyAssignment(p) &&
          p.name.getText(sf) === 'readOnly' &&
          p.initializer.kind === ts.SyntaxKind.TrueKeyword,
      );
    if (!ok) out.push('gitMust 调用缺 { readOnly: true }');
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
  for (const n of all(
    sf,
    (x) => ts.isPropertyAccessExpression(x) && x.getText(sf) === 'k.auth',
  ) as ts.PropertyAccessExpression[]) {
    const p = n.parent;
    // `k.auth` 只许作为 `.commit` 的接收者,且该调用在某个 `writeAdapter(...)` 实参里;其余(含传给 `recoverTerminalEffects` 当 store)一律不许
    if (!(ts.isPropertyAccessExpression(p) && p.name.text === 'commit')) {
      out.push(`k.auth 不是 .commit 的接收者(会写的读入口不许出现在 S3 装配里):${p.getText(sf)}`);
      continue;
    }
    let a: ts.Node | undefined = p.parent;
    let wrapped = false;
    while (a !== undefined) {
      if (ts.isCallExpression(a) && /writeAdapter$/.test(a.expression.getText(sf))) {
        wrapped = true;
        break;
      }
      a = a.parent;
    }
    if (!wrapped) out.push(`k.auth.commit 出现在 writeAdapter 之外:${p.getText(sf)}`);
  }
  for (const c of all(sf, (x) => ts.isCallExpression(x)) as ts.CallExpression[]) {
    if (c.expression.getText(sf) !== 'openPersonalRepo') continue;
    const o = c.arguments[2];
    const ok =
      o !== undefined &&
      ts.isObjectLiteralExpression(o) &&
      o.properties.some(
        (p) =>
          ts.isPropertyAssignment(p) &&
          p.name.getText(sf) === 'mode' &&
          ts.isStringLiteral(p.initializer) &&
          p.initializer.text === 'bootstrap',
      );
    if (!ok) out.push('openPersonalRepo 只许 { mode: "bootstrap" }(读模式会写)');
  }
  return out;
}

export function gateClassifyProblems(growth: string, read: string): string[] {
  const sf = parse('assemble-growth.ts', growth);
  const names = (
    all(
      sf,
      (x) => ts.isPropertyAccessExpression(x) && x.expression.getText(sf) === 'reads',
    ) as ts.PropertyAccessExpression[]
  ).map((x) => x.name.text);
  const out: string[] = [];
  if (names.includes('classify')) out.push('S3 装配使用了带记忆的 reads.classify');
  if (!names.includes('classifyFresh')) out.push('S3 装配没有用 reads.classifyFresh');
  if (!/const observer = observerOf\(classifyFresh\);/.test(read)) {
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

  it('gate_classification_is_unmemoized(W0-40 第 13 条「不缓存」;第 17 条⑤):闸分类与 replay 观测端口走 classifyFresh', () => {
    expect(
      gateClassifyProblems(read('src/rsi/assemble-growth.ts'), read('src/rsi/assemble-read.ts')),
    ).toEqual([]);
  });
  it('正向对照:S3 装配用 reads.classify / replay 观测端口用记忆分类会被报出', () => {
    expect(
      gateClassifyProblems(
        'const classifyKey = reads.classify;',
        'const observer = observerOf(classify);',
      ),
    ).toEqual([
      'S3 装配使用了带记忆的 reads.classify',
      'S3 装配没有用 reads.classifyFresh',
      'replay 观测端口没有用无记忆分类',
    ]);
  });
});
