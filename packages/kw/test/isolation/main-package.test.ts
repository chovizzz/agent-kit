import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, PKG_ROOT, isolationViolationsOf, listTs } from '../helpers/deps.js';

const readJson = (p: string): Record<string, unknown> =>
  JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>;
const root = readJson(join(REPO_ROOT, 'package.json'));
const kw = readJson(join(PKG_ROOT, 'package.json'));

/** CONTRACT §21.1 第 1 条与 §21.13 订正后的发布面字段(逐字;`files` 按所列顺序)。 */
const KW_PUBLISH_FIELDS = {
  name: '@chovizzz/kw',
  bin: { kw: 'bin/kw.mjs' },
  files: [
    'bin/kw.mjs',
    'dist/',
    'dist-worker/',
    'examples/synthetic/',
    'skill/',
    'docs/INSTALL.md',
    'docs/SETUP-gateway.md',
    'docs/SETUP-ssh.md',
    'docs/SETUP-cloudflare.md',
    'README.md',
    'LICENSE',
  ],
  engines: { node: '>=22' },
  publishConfig: { access: 'public', registry: 'https://registry.npmjs.org/' },
  repository: {
    type: 'git',
    url: 'git+https://github.com/chovizzz/agent-kit.git',
    directory: 'packages/kw',
  },
  bundleDependencies: ['yaml'],
} as const;
/** §21.1 第 1 条:安装期 / 发布期生命周期脚本一律不得出现。 */
const KW_LIFECYCLE_SCRIPTS = [
  'preinstall',
  'install',
  'postinstall',
  'prepare',
  'prepack',
  'postpack',
  'prepublish',
  'prepublishOnly',
  'publish',
  'postpublish',
] as const;

/** kw 发布面的精确判定(§21.10);返回不符项,空 = 通过。 */
function kwPublishProblems(p: Record<string, unknown>): string[] {
  const out: string[] = [];
  // MUTATION-ANCHOR(测试侧): M-DIST-PKG-FIELDS
  for (const [k, want] of Object.entries(KW_PUBLISH_FIELDS))
    if (!isDeepStrictEqual(p[k], want)) out.push(`field:${k}`);
  if ('private' in p) out.push('private');
  const deps = p['dependencies'];
  if (
    typeof deps !== 'object' ||
    deps === null ||
    JSON.stringify(Object.keys(deps)) !== '["yaml"]' ||
    !/^\d+\.\d+\.\d+$/.test(String((deps as Record<string, unknown>)['yaml']))
  )
    out.push('dependencies');
  // MUTATION-ANCHOR(测试侧): M-DIST-NO-LIFECYCLE
  const scripts = (p['scripts'] ?? {}) as Record<string, unknown>;
  for (const n of KW_LIFECYCLE_SCRIPTS) if (n in scripts) out.push(`script:${n}`);
  return out;
}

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
  it('主包 bin 仍只有 agent-kit;kw 包的发布面字段与 CONTRACT §21.1 第 1 条逐字相等,无 private 键,无生命周期脚本(§21.10)', () => {
    expect(root['bin']).toEqual({ 'agent-kit': 'dist/cli.js' });
    expect(kwPublishProblems(kw)).toEqual([]);
  });
  it('§21.10 判定不空转:§21.1 第 1 条的各负例都让上一例判红', () => {
    const bad: Array<[string, (p: Record<string, unknown>) => void]> = [
      ['private_true', (p) => void (p['private'] = true)],
      ['private_false', (p) => void (p['private'] = false)],
      ['bin_bypass', (p) => void (p['bin'] = { kw: 'dist/cli/bin.js' })],
      ['files_more', (p) => void (p['files'] = [...(p['files'] as string[]), 'docs/'])],
      [
        'files_less',
        (p) =>
          void (p['files'] = (p['files'] as string[]).filter((f) => f !== 'examples/synthetic/')),
      ],
      ['files_order', (p) => void (p['files'] = [...(p['files'] as string[])].reverse())],
      [
        'files_no_worker',
        (p) => void (p['files'] = (p['files'] as string[]).filter((f) => f !== 'dist-worker/')),
      ],
      [
        'restricted',
        (p) =>
          void (p['publishConfig'] = {
            access: 'restricted',
            registry: 'https://registry.npmjs.org/',
          }),
      ],
      ['yaml_range', (p) => void (p['dependencies'] = { yaml: '^2.9.1' })],
      ['dep_more', (p) => void (p['dependencies'] = { yaml: '2.9.1', other: '1.0.0' })],
      ['engines', (p) => void (p['engines'] = { node: '>=20' })],
      ['repo_dir', (p) => void delete (p['repository'] as Record<string, unknown>)['directory']],
      ['bundle_none', (p) => void delete p['bundleDependencies']],
      ['name', (p) => void (p['name'] = '@chovizzz/agent-kit')],
      ...KW_LIFECYCLE_SCRIPTS.map((n): [string, (p: Record<string, unknown>) => void] => [
        `script_${n}`,
        (p) => void (p['scripts'] = { ...(p['scripts'] as Record<string, string>), [n]: 'true' }),
      ]),
    ];
    for (const [name, edit] of bad) {
      const p = structuredClone(kw);
      edit(p);
      expect(kwPublishProblems(p), name).not.toEqual([]);
    }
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
