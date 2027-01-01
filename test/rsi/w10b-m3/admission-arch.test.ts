/**
 * W0-53 第 4.6 条的两个新架构门(AST):
 *  - `GROWTH_SINKS` 里每个汇点在 `src/` 内至少有一处生产调用(登记了却没人调用 = 接线没做完);
 *  - `makeAdmissionPassMint` 在 `src/` 内恰有一处调用。
 * 「调用」按符号归属认:定义文件内的同名直接调用,或从定义文件**具名导入**之后的直接调用。别的模块里的同名方法 / 函数不算。
 */
import * as path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { readDir, readText } from '../../../src/io/read-fs.js';
import { GROWTH_SINKS } from '../../../src/rsi/canary/growth-sinks.js';
import { ADMISSION_GROWTH_OPS } from '../../../src/rsi/personal/growth/admission-mint.js';
import { D2B_GROWTH_OPS, D3D_GROWTH_OPS } from '../../../src/rsi/personal/growth/claim.js';
import { ROOT } from '../closure-util.js';

type Sources = Readonly<Record<string, string>>;

/** `fn`(定义在 `def`)的直接调用:`<文件>:<所在函数>`,按出现顺序 */
export function callSites(sources: Sources, def: string, fn: string): string[] {
  const out: string[] = [];
  for (const [file, text] of Object.entries(sources)) {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const locals = new Set<string>(file === def ? [fn] : []);
    for (const st of sf.statements) {
      if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
      const spec = st.moduleSpecifier.text;
      if (!spec.startsWith('.')) continue;
      const to = path.posix.join(path.posix.dirname(file), spec).replace(/\.js$/, '.ts');
      const nb = st.importClause?.namedBindings;
      if (to !== def || nb === undefined || !ts.isNamedImports(nb)) continue;
      for (const e of nb.elements) {
        if ((e.propertyName ?? e.name).text === fn) locals.add(e.name.text);
      }
    }
    if (locals.size === 0) continue;
    const visit = (n: ts.Node, owner: string): void => {
      const own =
        (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name !== undefined
          ? n.name.getText(sf)
          : owner;
      if (
        ts.isCallExpression(n) &&
        ts.isIdentifier(n.expression) &&
        locals.has(n.expression.text)
      ) {
        out.push(`${file}:${own}`);
      }
      ts.forEachChild(n, (c) => visit(c, own));
    };
    visit(sf, '<top>');
  }
  return out;
}

async function srcFiles(dir = 'src', out: Record<string, string> = {}): Promise<Sources> {
  for (const e of await readDir(path.join(ROOT, dir))) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory) await srcFiles(rel, out);
    else if (e.isFile && rel.endsWith('.ts')) out[rel] = await readText(path.join(ROOT, rel));
  }
  return out;
}

describe('准入接线的架构门', () => {
  it('growth_sinks_all_have_production_callers:每个登记的汇点至少一处生产调用', async () => {
    const src = await srcFiles();
    expect(GROWTH_SINKS.length).toBeGreaterThan(0);
    for (const s of GROWTH_SINKS) {
      expect(callSites(src, s.file, s.fn).length, s.fn).toBeGreaterThanOrEqual(1);
    }
    expect(callSites(src, 'src/rsi/canary/admission-write.ts', 'stepAdmission')).toEqual([
      'src/rsi/assemble-growth.ts:makeAdmissionSinkPort',
    ]);
  });

  it('admission_mint_exactly_one_call:铸造口恰一处调用,在 makeGrowthStep 里', async () => {
    const src = await srcFiles();
    const def = 'src/rsi/personal/growth/admission-mint.ts';
    expect(callSites(src, def, 'makeAdmissionPassMint')).toEqual([
      'src/rsi/assemble-growth.ts:makeGrowthStep',
    ]);
  });

  it('扫描器自检:别名调用算、定义文件内调用算;同名的别处函数 / 只导入不调用 / 注释与字符串不算', () => {
    const def = 'src/a/def.ts';
    const at = (file: string, text: string) =>
      callSites({ [def]: 'export function f() {}', [file]: text }, def, 'f');
    expect(at('src/b.ts', "import { f as g } from './a/def.js';\nfunction h() { g(); }")).toEqual([
      'src/b.ts:h',
    ]);
    expect(at('src/b.ts', "import { f } from './other.js';\nf();")).toEqual([]);
    expect(at('src/b.ts', "import { f } from './a/def.js';\nexport const x = f;")).toEqual([]);
    expect(
      at('src/b.ts', "import { f } from './a/def.js';\n// f()\nexport const s = 'f()';"),
    ).toEqual([]);
    expect(at('src/b.ts', 'const o = { f() {} };\no.f();')).toEqual([]);
    expect(callSites({ [def]: 'export function f() {}\nfunction k() { f(); }' }, def, 'f')).toEqual(
      [`${def}:k`],
    );
  });

  it('admission_ops_disjoint:准入的 op 集合恰 {admission};候选 / 创建两组都不含它', () => {
    expect([...ADMISSION_GROWTH_OPS]).toEqual(['admission']);
    expect([...D2B_GROWTH_OPS] as string[]).not.toContain('admission');
    expect([...D3D_GROWTH_OPS] as string[]).not.toContain('admission');
  });
});
