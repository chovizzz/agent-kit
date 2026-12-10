import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, PKG_ROOT, isolationViolationsOf, listTs } from '../helpers/deps.js';

const readJson = (p: string): Record<string, unknown> =>
  JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>;
const root = readJson(join(REPO_ROOT, 'package.json'));
const kw = readJson(join(PKG_ROOT, 'package.json'));

describe('主包不受影响:kw 是独立工作区包,不进主包发布面', () => {
  it('主包 `files` 白名单不含 packages/ 或 kw;不声明 workspaces;无运行时依赖(打包闸要求 dependencies 为空)', () => {
    const files = root['files'] as string[];
    expect([...files].sort()).toEqual([
      'LICENSE',
      'README.md',
      'dist/',
      'integrity.json',
      'payload/',
    ]);
    expect(files.some((f) => /packages|kw/.test(f))).toBe(false);
    expect(root['workspaces']).toBeUndefined();
    expect(root['dependencies'] ?? {}).toEqual({});
    expect(JSON.stringify(root)).not.toMatch(/@chovizzz\/kw/);
  });
  it('主包 bin 仍只有 agent-kit;kw 包不声明 bin / publishConfig,且 private', () => {
    expect(root['bin']).toEqual({ 'agent-kit': 'dist/cli.js' });
    expect(kw['private']).toBe(true);
    expect(kw['bin']).toBeUndefined();
    expect(kw['publishConfig']).toBeUndefined();
    expect(kw['name']).toBe('@chovizzz/kw');
  });
  it('工作区只登记 packages/*,根 tsconfig.build.json 的 include 不覆盖 packages(主包 tsc 产物不含 kw)', () => {
    expect(readFileSync(join(REPO_ROOT, 'pnpm-workspace.yaml'), 'utf8').trim()).toBe(
      "packages:\n  - 'packages/*'",
    );
    const tb = readJson(join(REPO_ROOT, 'tsconfig.build.json'));
    const inc = (tb['include'] as string[]).join('|');
    expect(inc).toBe('cli.ts|src/**/*.ts|adapters/**/*.ts');
    expect(inc).not.toMatch(/packages/);
    const t = readJson(join(REPO_ROOT, 'tsconfig.json'));
    expect((t['include'] as string[]).some((p) => p.startsWith('packages'))).toBe(false);
  });
  it('根 vitest 的 include 只收 test/**,不会把 kw 的用例吞进主包套件(也不会把主包的拖进 kw)', () => {
    const rootCfg = readFileSync(join(REPO_ROOT, 'vitest.config.ts'), 'utf8');
    expect(rootCfg).toMatch(/include: \['test\/\*\*\/\*\.test\.ts'\]/);
    expect(existsSync(join(REPO_ROOT, 'packages/kw/test'))).toBe(true);
  });
  it('主包源码(src/ adapters/ cli.ts)不 import kw;kw 源码不 import 主包(单向隔离)', () => {
    const mainDirs = ['src', 'adapters']
      .map((d) => join(REPO_ROOT, d))
      .filter((d) => existsSync(d));
    const mainFiles = [...mainDirs.flatMap((d) => listTs(d)), join(REPO_ROOT, 'cli.ts')].filter(
      (f) => existsSync(f),
    );
    expect(mainFiles.length).toBeGreaterThan(10);
    for (const f of mainFiles) {
      const t = readFileSync(f, 'utf8');
      expect(/packages\/kw|@chovizzz\/kw/.test(t), f).toBe(false);
    }
    for (const f of listTs(join(PKG_ROOT, 'src'))) {
      expect(isolationViolationsOf(f, readFileSync(f, 'utf8')), f).toEqual([]);
    }
  });
  it('隔离判定不空转:越界相对 import / agent-kit 字样 / 指向主包 adapters 的相对路径都判红;kw 自己的 src/adapters 不误伤', () => {
    const f = join(PKG_ROOT, 'src', 'cli', 'x.ts');
    expect(isolationViolationsOf(f, "import { a } from '../../../../src/index.js';")).toHaveLength(
      1,
    );
    expect(isolationViolationsOf(f, "import { a } from '../../../../adapters/x.js';")).toHaveLength(
      1,
    );
    expect(isolationViolationsOf(f, "export * from '../../../cli.js';")).toHaveLength(1);
    expect(isolationViolationsOf(f, "const x = 'agent-kit';")).toHaveLength(1);
    expect(isolationViolationsOf(f, "import { a } from '../adapters/fake.js';")).toEqual([]);
    expect(
      isolationViolationsOf(f, "// agent-kit only in a comment\nimport { a } from './b.js';"),
    ).toEqual([]);
  });
  it('隔离判定覆盖动态 import / 副作用 import / require / 多行 export-from(KW1h 评审小项):指向 src 之外(含 test/**)一律判红', () => {
    const f = join(PKG_ROOT, 'src', 'cli', 'x.ts');
    const out = [
      "const m = await import('../../test/helpers/real-process.js');",
      "import '../../test/setup/offline.js';",
      "const r = require('../../../cli.js');",
      "export {\n  a,\n  b,\n} from '../../../../src/index.js';",
      "const lazy = () => import( '../../../adapters/x.js' );",
    ];
    for (const t of out) expect(isolationViolationsOf(f, t), t).toHaveLength(1);
    // 注释里的示例与 src 内的相对 import 不误伤
    expect(
      isolationViolationsOf(f, "// import('../../test/x.js')\nawait import('./y.js');"),
    ).toEqual([]);
  });
  it('kw 的生产依赖只有 yaml(版本钉死);fast-check 是 devDependency', () => {
    expect(Object.keys((kw['dependencies'] ?? {}) as object)).toEqual(['yaml']);
    expect(Object.keys((kw['devDependencies'] ?? {}) as object)).toContain('fast-check');
    const all = {
      ...(kw['dependencies'] as object),
      ...(kw['devDependencies'] as object),
    } as Record<string, string>;
    for (const [n, v] of Object.entries(all)) expect(v, n).toMatch(/^\d+\.\d+\.\d+$/);
  });
  it('发布冻结闸不被改动:RELEASE_FREEZE 机制仍由根脚本负责(scripts/check-publish.mjs 存在且含 --freeze-only)', () => {
    expect(readFileSync(join(REPO_ROOT, 'scripts/check-publish.mjs'), 'utf8')).toContain(
      '--freeze-only',
    );
    expect((root['scripts'] as Record<string, string>)['prepublishOnly']).toBe(
      'node scripts/check-publish.mjs --freeze-only',
    );
  });
});
