/**
 * D1b-1 架构钉子:`openPersonalRepo` 的生产调用方与模式收敛(S1 只用 `complete_only`;包装器写死 `read`;`bootstrap` 模式本期无生产调用方),
 * 守卫与 `refuseBootstrapRecovery` 开关已从 src 删净,放行版授权只在测试目录。
 */
import * as path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { readDir, readText } from '../../../src/io/read-fs.js';
import { ROOT } from '../closure-util.js';

async function srcFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readDir(dir)) {
    const p = path.join(dir, e.name);
    if (e.isDirectory) out.push(...(await srcFiles(p)));
    else if (e.name.endsWith('.ts')) out.push(p);
  }
  return out;
}

/**
 * 源码里每个 `openPersonalRepo(…)` **调用点**(按 AST,不按文本)的 `mode`(第 3 实参对象字面量里的字符串字面量 `mode`;取不到一律 `'?'`),按源码顺序。
 * 任何位置的调用都算:`await openPersonalRepo(…)`、回调里的 `openThenAdvance(() => openPersonalRepo(…))`、`x.openPersonalRepo(…)`;
 * import / 定义 / 注释里的名字不是调用,不计。
 */
export function openCallModes(text: string): string[] {
  const sf = ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const modes: string[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const f = n.expression;
      const name = ts.isIdentifier(f)
        ? f.text
        : ts.isPropertyAccessExpression(f)
          ? f.name.text
          : '';
      if (name === 'openPersonalRepo') {
        const o = n.arguments[2];
        let mode = '?';
        if (o !== undefined && ts.isObjectLiteralExpression(o)) {
          // 逐属性按「后者覆盖前者」求值:后置展开 / 计算键 / 简写 / 方法都可能改写 mode → 一律回到 '?'(静态上不能证明模式);之后再出现的字面量 mode 重新生效
          for (const p of o.properties) {
            if (ts.isSpreadAssignment(p)) {
              mode = '?';
            } else if (ts.isPropertyAssignment(p)) {
              if (ts.isComputedPropertyName(p.name)) {
                mode = '?';
              } else if (
                (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) &&
                p.name.text === 'mode'
              ) {
                mode =
                  ts.isStringLiteral(p.initializer) ||
                  ts.isNoSubstitutionTemplateLiteral(p.initializer)
                    ? p.initializer.text
                    : '?';
              }
            } else if (ts.isComputedPropertyName(p.name)) {
              mode = '?';
            } else if (
              (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) &&
              p.name.text === 'mode'
            ) {
              mode = '?'; // 简写 `{ mode }` / 方法 / 访问器:值不是字面量
            }
          }
        }
        modes.push(mode);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return modes;
}

describe('D1b-1 架构钉子', () => {
  it('openPersonalRepo 的生产调用方与模式:assemble-personal = [complete_only];commit.ts = [read, read, read](D3a 加 commitPersonalRewrite);assemble-growth.ts = [bootstrap](D3d);purge-port.ts = [read](D3a);其余文件无调用', async () => {
    const found: Record<string, string[]> = {};
    for (const f of await srcFiles(path.join(ROOT, 'src'))) {
      const modes = openCallModes(await readText(f));
      if (modes.length > 0) found[path.relative(ROOT, f)] = modes;
    }
    expect(found).toEqual({
      // D3d(W0-40):S3 的 bootstrap 授权入口;调用点收敛由 `stage/c1b-closure` 另钉(只许 assemble-growth.ts)
      'src/rsi/assemble-growth.ts': ['bootstrap'],
      'src/rsi/assemble-personal.ts': ['complete_only'],
      'src/rsi/personal/commit.ts': ['read', 'read', 'read'],
      'src/rsi/personal/purge-port.ts': ['read'],
    });
  });

  it('正向对照:扫描器能报出 bootstrap / 缺 mode 的调用点', () => {
    expect(
      openCallModes(
        "await openPersonalRepo(d, l, { mode: 'bootstrap', auth });\nawait openPersonalRepo(d, l, x);",
      ),
    ).toEqual(['bootstrap', '?']);
  });

  it('正向对照:回调里的调用(openThenAdvance(() => openPersonalRepo(…)))、不带 await 的调用、成员调用都会被扫到;import / 定义 / 注释不计', () => {
    const src = [
      "import { openPersonalRepo } from './commit.js';",
      '// openPersonalRepo(d, l, { mode: "read" })',
      'export async function openPersonalRepo(d, l, o) { return 1; }',
      "const r = await openThenAdvance(() => openPersonalRepo(d, l, { mode: 'bootstrap', auth }), adv);",
      "const p = openPersonalRepo(d, l, { mode: 'read' });",
      "const q = ns.openPersonalRepo(d, l, { mode: 'complete_only' });",
    ].join('\n');
    expect(openCallModes(src)).toEqual(['bootstrap', 'read', 'complete_only']);
  });
  it('后置展开 / 计算键 / 带引号属性名(R5-3):`{ mode: "bootstrap", ...opts }` 与 `[\'mode\']` 覆盖 → ?;`{ ...opts, mode }` 字面量在后 → 生效;带引号的 `\'mode\'` 与裸属性等价', () => {
    expect(
      openCallModes(
        [
          "await openPersonalRepo(d, l, { mode: 'bootstrap', ...opts });",
          "await openPersonalRepo(d, l, { mode: 'bootstrap', ['mode']: x });",
          "await openPersonalRepo(d, l, { ...opts, mode: 'read' });",
          "await openPersonalRepo(d, l, { 'mode': 'bootstrap', auth });",
          "await openPersonalRepo(d, l, { mode: 'bootstrap', mode });",
        ].join('\n'),
      ),
    ).toEqual(['?', '?', 'read', 'bootstrap', '?']);
  });
  it('反向对照:去掉 mode(或 mode 不是字符串字面量、选项不是对象字面量)的调用被扫成 ?', () => {
    expect(
      openCallModes(
        [
          'openThenAdvance(() => openPersonalRepo(d, l, { auth }));',
          'openPersonalRepo(d, l, { mode });',
          'openPersonalRepo(d, l, { mode: m });',
          'openPersonalRepo(d, l);',
        ].join('\n'),
      ),
    ).toEqual(['?', '?', '?', '?']);
  });

  it('守卫与开关已删净:src 里没有 refuseBootstrapRecovery / JournalKind / journalKind;放行版授权不在 src', async () => {
    for (const f of await srcFiles(path.join(ROOT, 'src'))) {
      const t = await readText(f);
      for (const banned of [
        'refuseBootstrapRecovery',
        'JournalKind',
        'journalKind',
        'TEST_BOOTSTRAP_AUTH',
      ]) {
        expect(t.includes(banned), `${path.relative(ROOT, f)}:${banned}`).toBe(false);
      }
    }
  });
});
