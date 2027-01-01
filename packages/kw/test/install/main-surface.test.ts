/**
 * KW7 不改主包发布面与五处冻结机制(CONTRACT §21.3)。
 * - M-DIST-MAIN-UNTOUCHED(门禁脚本部分,7a):`packages/kw/scripts/` 下的文件不提主包发布面与冻结字样;相对 import 不出
 *   `packages/kw/scripts/`,裸说明符只许 `node:` 内置模块(另放行 `lib/pack-imports.mjs` 引 `typescript`);
 * - M-DIST-MAIN-DIFF-EMPTY:分支改动与主包发布面的交集判定(纯函数);真分支 diff 由验证作业跑 `main-diff-check.mjs`。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PKG_ROOT, REPO_ROOT } from '../helpers/deps.js';
import {
  CI_PATH,
  ciFreezeStepBlock,
  mainDiffProblems,
  mainSurfaceHits,
  mainUntouchedViolations,
} from './main-surface.mjs';

const walk = (d: string): string[] =>
  readdirSync(d).flatMap((n) => {
    const p = join(d, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });

describe('M-DIST-MAIN-UNTOUCHED:kw 门禁脚本不引用主包发布面', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-MAIN-UNTOUCHED
  const files = walk(join(PKG_ROOT, 'scripts'));
  it('扫描不是空转:门禁脚本、纯判定与规则文件都在', () => {
    const rel = files.map((f) => relative(PKG_ROOT, f)).sort();
    for (const want of [
      'scripts/pack-check.mjs',
      'scripts/pack-scan-rules.json',
      'scripts/lib/pack-gate.mjs',
      'scripts/lib/pack-cli.mjs',
      'scripts/lib/pack-imports.mjs',
    ])
      expect(rel).toContain(want);
  });
  it('packages/kw/scripts/ 下全部文件零违例', () => {
    for (const f of files) {
      const relDir = relative(REPO_ROOT, join(f, '..'));
      const text = readFileSync(f, 'utf8');
      expect(mainUntouchedViolations(relDir, text, basename(f)), f).toEqual([]);
    }
  });
  it('负例:import 根 scripts/lib、读冻结文件、写根 package.json、裸包说明符各判红', () => {
    const d = 'packages/kw/scripts';
    const v = (t: string): string[] => mainUntouchedViolations(d, t);
    expect(v("import { a } from '../../../scripts/lib/x.mjs';")).toContain(
      'import:../../../scripts/lib/x.mjs',
    );
    expect(v("const f = 'RELEASE_' + 'x'; readFileSync('RELEASE_FREEZE');")).toContain(
      'mention:RELEASE_FREEZE',
    );
    expect(v("writeFileSync('../../../package.json', x);")).toContain('mention:package.json');
    expect(v("import t from 'tar';")).toContain('import:tar');
    expect(v("const m = await import('../../../scripts/check-publish.mjs');")).toEqual([
      'mention:check-publish',
      'import:../../../scripts/check-publish.mjs',
    ]);
    // 包内相对 import 与 node: 内置模块不误伤
    expect(v("import { a } from './lib/pack-gate.mjs';\nimport { b } from 'node:zlib';")).toEqual(
      [],
    );
    expect(
      mainUntouchedViolations('packages/kw/scripts/lib', "import { a } from './pack-gate.mjs';"),
    ).toEqual([]);
  });
  it('typescript 只放行给 pack-imports.mjs,且只放行恰好这一个说明符', () => {
    const d = 'packages/kw/scripts/lib';
    const src = "import ts from 'typescript';";
    expect(mainUntouchedViolations(d, src, 'pack-imports.mjs')).toEqual([]);
    for (const [dir, name] of [
      [d, 'pack-gate.mjs'],
      [d, undefined],
      ['packages/kw/scripts', 'pack-imports.mjs'],
    ] as const)
      expect(mainUntouchedViolations(dir, src, name)).toEqual(['import:typescript']);
    for (const spec of ['tar', 'typescript/lib/typescript.js'])
      expect(mainUntouchedViolations(d, `import x from '${spec}';`, 'pack-imports.mjs')).toEqual([
        `import:${spec}`,
      ]);
  });
});

describe('M-DIST-MAIN-DIFF-EMPTY:分支改动与主包发布面交集为空', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-MAIN-DIFF-EMPTY
  const ci = readFileSync(join(REPO_ROOT, CI_PATH), 'utf8');
  it('主包发布面路径逐条命中;kw 自己的路径不命中', () => {
    const main = [
      'package.json',
      'RELEASE_FREEZE',
      '.github/workflows/release.yml',
      '.github/workflows/dist-tag.yml',
      'scripts/check-publish.mjs',
      'scripts/check-release-tgz.mjs',
      'scripts/tgz-digest.mjs',
      'scripts/release-tag.mjs',
      'scripts/check-freeze-version.mjs',
      'scripts/lib/freeze-gate.mjs',
      'test/build/publish-freeze.test.ts',
      'test/build/release-workflow-order.test.ts',
    ];
    expect(mainSurfaceHits(main)).toEqual(main);
    const kw = [
      'packages/kw/package.json',
      'packages/kw/scripts/lib/pack-gate.mjs',
      'packages/kw/bin/kw.mjs',
      '.github/workflows/kw-release.yml',
      'test/build/other.test.ts',
    ];
    expect(mainSurfaceHits(kw)).toEqual([]);
  });
  it('改 release.yml 一个字符 -> 判红', () => {
    expect(
      mainDiffProblems({ changed: ['packages/kw/a.ts', '.github/workflows/release.yml'] }),
    ).toEqual(['main_surface:.github/workflows/release.yml']);
  });
  it('ci.yml 只新增 job:冻结步骤文本块不变 -> 通过;改该步骤的注释 -> 判红', () => {
    const block = ciFreezeStepBlock(ci);
    expect(block).not.toBeNull();
    expect(block).toContain('node scripts/check-freeze-version.mjs');
    expect(block?.split('\n')[0]?.trim().startsWith('#')).toBe(true);
    const added = `${ci}\n  kw-extra:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo kw\n`;
    expect(mainDiffProblems({ changed: [CI_PATH], ciBase: ci, ciHead: added })).toEqual([]);
    const firstComment = (block ?? '').split('\n')[0] ?? '';
    const touched = ci.replace(firstComment, `${firstComment} `);
    expect(touched).not.toBe(ci);
    expect(mainDiffProblems({ changed: [CI_PATH], ciBase: ci, ciHead: touched })).toEqual([
      'ci_freeze_step:changed',
    ]);
    const removed = ci.replace('Release freeze keeps version at 0.1.0', 'Renamed step');
    expect(mainDiffProblems({ changed: [CI_PATH], ciBase: ci, ciHead: removed })).toEqual([
      'ci_freeze_step:missing',
    ]);
    expect(mainDiffProblems({ changed: [CI_PATH] })).toEqual(['ci_freeze_step:missing']);
  });
});
