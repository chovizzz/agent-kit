/**
 * KW7 7a 打包门禁(CONTRACT §21.1 第 2–4 条):tgz 条目白名单、条目类型与入口权限、内置 yaml、包内文本扫描、摘要绑定。
 * tgz 由测试自己构造(`helpers/tar-gz.ts`),规则取仓库里真实的 `scripts/pack-scan-rules.json`。
 * 真 `npm pack` 产物的检查在验证作业里跑(`scripts/pack-check.mjs`),不在本文件。
 */
import { readFileSync } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { runPackCheck } from '../../scripts/lib/pack-cli.mjs';
import {
  REQUIRED_RULE_IDS,
  checkPack,
  expectedSets,
  parseScanRules,
  sha256Hex,
  workerProgram,
} from '../../scripts/lib/pack-gate.mjs';
import { moduleSpecifiers } from '../../scripts/lib/pack-imports.mjs';
import type { ExpectedSets } from '../../scripts/lib/pack-gate.mjs';
import { PKG_ROOT, listTs } from '../helpers/deps.js';
import { makeTgz, paxRecord } from '../helpers/tar-gz.js';
import type { TarSpec } from '../helpers/tar-gz.js';
import { WORKER_CLOSURE } from '../worker/closure.js';

/** 门禁问题串 `scan:<规则>:<条目>`(用函数拼:字面串里规则名紧跟冒号会被仓库脱敏扫描当成赋值)。 */
const scanHit = (rule: string, entry: string): string => ['scan', rule, entry].join(':');
const RULES_PATH = join(PKG_ROOT, 'scripts', 'pack-scan-rules.json');
const RULES_TEXT = readFileSync(RULES_PATH, 'utf8');
const RULES = parseScanRules(RULES_TEXT);

const EXPECTED: ExpectedSets = {
  dist: new Set(['dist/cli/bin.js', 'dist/util/versions.js']),
  worker: new Set(['dist-worker/worker/index.js', 'dist-worker/src/util/versions.js']),
  synthetic: new Set(['examples/synthetic/.kw-fixture', 'examples/synthetic/alpha.md']),
  skill: new Set(['skill/kw/SKILL.md']),
};

const manifest = (o: Record<string, unknown> = {}): string =>
  JSON.stringify({
    name: '@chovizzz/kw',
    version: '0.0.0',
    bin: { kw: 'bin/kw.mjs' },
    dependencies: { yaml: '2.9.1' },
    bundleDependencies: ['yaml'],
    ...o,
  });

/** 合法包的条目(去掉 `package/` 前缀的路径 -> 规格)。 */
function goodEntries(): Map<string, Omit<TarSpec, 'path'>> {
  const m = new Map<string, Omit<TarSpec, 'path'>>();
  m.set('package.json', { data: manifest() });
  m.set('README.md', { data: '# kw\n' });
  m.set('LICENSE', { data: 'MIT License\n' });
  m.set('bin/kw.mjs', { data: '#!/usr/bin/env node\n', mode: 0o755 });
  m.set('docs/INSTALL.md', { data: '# install\n' });
  m.set('docs/SETUP-gateway.md', { data: '# gateway\n' });
  m.set('docs/SETUP-ssh.md', { data: '# ssh\n' });
  m.set('docs/SETUP-cloudflare.md', { data: '# cloudflare\n' });
  for (const p of [...EXPECTED.dist, ...EXPECTED.worker, ...EXPECTED.synthetic, ...EXPECTED.skill])
    m.set(p, { data: `// ${p}\n` });
  m.set('node_modules/yaml/package.json', {
    data: JSON.stringify({ name: 'yaml', version: '2.9.1', main: './dist/index.js' }),
  });
  m.set('node_modules/yaml/dist/index.js', { data: 'export {};\n' });
  return m;
}

const tgzOf = (m: Map<string, Omit<TarSpec, 'path'>>, extra: TarSpec[] = []): Buffer =>
  makeTgz([...[...m].map(([p, s]) => ({ path: `package/${p}`, ...s })), ...extra]);

const check = (tgz: Buffer, sha?: string): ReturnType<typeof checkPack> =>
  checkPack({
    tgz,
    expectedSha256: sha === undefined ? sha256Hex(tgz) : sha,
    expected: EXPECTED,
    rules: RULES,
  });

/** 对合法包做一处改动后判定,返回问题清单(改动必须让判定变红)。 */
function problemsAfter(
  edit: (m: Map<string, Omit<TarSpec, 'path'>>) => TarSpec[] | void,
): string[] {
  const m = goodEntries();
  const extra = edit(m) ?? [];
  const r = check(tgzOf(m, extra));
  expect(r.ok).toBe(false);
  return r.problems;
}

// 合成样本在运行时拼接,仓库文本里不出现完整形状
const SYN_PRIVATE_PATH = ['', 'Users', 'someone', 'proj', 'x.md'].join('/');
const SYN_TOKEN = ['AK', 'IA'].join('') + 'Q'.repeat(16);
const SYN_EMAIL = ['someone', 'example.org'].join('@');

describe('正例', () => {
  it('合法包通过:条目恰为白名单,入口 0755,内置 yaml 版本相符,扫描零命中', () => {
    const tgz = tgzOf(goodEntries());
    const r = check(tgz);
    expect(r.problems).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.sha256).toBe(sha256Hex(tgz));
    expect(r.entries).toBe(goodEntries().size);
  });
  it('pax 扩展头给出的长路径按 pax 取', () => {
    const m = goodEntries();
    const spec = m.get('dist/util/versions.js');
    m.delete('dist/util/versions.js');
    const tgz = tgzOf(m, [
      { path: 'PaxHeader', type: 'x', data: paxRecord('path', 'package/dist/util/versions.js') },
      { path: 'package/placeholder', ...spec },
    ]);
    expect(check(tgz).problems).toEqual([]);
  });
});

describe('M-DIST-PACK-WHITELIST:条目集合恰等于白名单', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-PACK-WHITELIST
  it('塞 test/x.ts -> extra', () => {
    expect(problemsAfter((m) => void m.set('test/x.ts', { data: 'x' }))).toContain(
      'extra:test/x.ts',
    );
  });
  it('dist/ 里多一个 .map -> extra', () => {
    expect(problemsAfter((m) => void m.set('dist/cli/bin.js.map', { data: '{}' }))).toContain(
      'extra:dist/cli/bin.js.map',
    );
  });
  it('examples/synthetic/ 缺 .kw-fixture -> missing', () => {
    expect(problemsAfter((m) => void m.delete('examples/synthetic/.kw-fixture'))).toContain(
      'missing:examples/synthetic/.kw-fixture',
    );
  });
  it('放一个 .env -> extra', () => {
    expect(problemsAfter((m) => void m.set('.env', { data: 'A=1' }))).toContain('extra:.env');
  });
  it('少一个用户文档 / 多一个内部文档 -> missing / extra', () => {
    expect(problemsAfter((m) => void m.delete('docs/INSTALL.md'))).toContain(
      'missing:docs/INSTALL.md',
    );
    expect(problemsAfter((m) => void m.set('docs/CONTRACT.md', { data: '#' }))).toContain(
      'extra:docs/CONTRACT.md',
    );
  });
  it('dist 少一个映射产物 -> missing', () => {
    expect(problemsAfter((m) => void m.delete('dist/util/versions.js'))).toContain(
      'missing:dist/util/versions.js',
    );
  });
  it('不在 package/ 下、含 .. 段、重复条目 -> 拒', () => {
    expect(problemsAfter(() => [{ path: 'other/x.js', data: 'x' }])).toContain('path:other/x.js');
    expect(problemsAfter(() => [{ path: 'package/dist/../x.js', data: 'x' }])).toContain(
      'path:package/dist/../x.js',
    );
    expect(problemsAfter(() => [{ path: 'package/README.md', data: 'again' }])).toContain(
      'duplicate:README.md',
    );
  });
});

describe('M-DIST-PACK-WORKER:部署包是必需项,且只能是构建写出的那些文件', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-PACK-WORKER
  it('整个 dist-worker/ 缺失(没跑 build:worker)-> 逐个 missing,判红', () => {
    const p = problemsAfter((m) => {
      for (const f of EXPECTED.worker) m.delete(f);
    });
    expect(p.sort()).toEqual([...EXPECTED.worker].map((f) => `missing:${f}`).sort());
  });
  it('只缺入口或只缺一个依赖模块 -> missing', () => {
    for (const f of EXPECTED.worker)
      expect(problemsAfter((m) => void m.delete(f))).toEqual([`missing:${f}`]);
  });
  it('dist-worker/ 里多一个推导之外的文件(含另一份源码映射、.map、.d.ts)-> extra', () => {
    for (const f of [
      'dist-worker/src/cli/bin.js',
      'dist-worker/worker/index.js.map',
      'dist-worker/worker/index.d.ts',
      'dist-worker/.env',
    ])
      expect(problemsAfter((m) => void m.set(f, { data: 'x\n' }))).toEqual([`extra:${f}`]);
  });
  it('缺 SETUP-cloudflare.md -> missing', () => {
    expect(problemsAfter((m) => void m.delete('docs/SETUP-cloudflare.md'))).toEqual([
      'missing:docs/SETUP-cloudflare.md',
    ]);
  });
  it('部署包里的文本照样扫描', () => {
    expect(
      problemsAfter(
        (m) => void m.set('dist-worker/worker/index.js', { data: `const k = '${SYN_TOKEN}';\n` }),
      ),
    ).toEqual([scanHit('credential_token', 'dist-worker/worker/index.js')]);
  });
});

describe('M-DIST-PACK-WORKER-CLOSURE:期望的部署包 = tsc 按 tsconfig.worker.json 写出的模块', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-PACK-WORKER-CLOSURE
  const rel = (p: string): string => relative(PKG_ROOT, p).split(sep).join('/');
  const tracked = [...listTs(join(PKG_ROOT, 'src')), ...listTs(join(PKG_ROOT, 'worker'))].map(rel);
  const read = (f: string): string => readFileSync(join(PKG_ROOT, f), 'utf8');

  it('与 typescript 编译器取到的源文件集合逐项相等,且含打包闭包的全部模块', () => {
    const parsed = ts.getParsedCommandLineOfConfigFile(
      join(PKG_ROOT, 'tsconfig.worker.json'),
      {},
      { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => void 0 },
    );
    expect(parsed).toBeDefined();
    const program = ts.createProgram(parsed!.fileNames, parsed!.options);
    const emitted = program
      .getSourceFiles()
      .filter((s) => !s.isDeclarationFile)
      .map((s) => rel(s.fileName))
      .sort();
    const derived = [...workerProgram(tracked, read, moduleSpecifiers)].sort();
    expect(derived).toEqual(emitted);
    for (const m of WORKER_CLOSURE) expect(derived, m).toContain(m);
  });
  it('指向未跟踪文件、越出 src/ 与 worker/、不带 .js 的相对导入 -> 抛(不猜)', () => {
    const of = (files: Record<string, string>): (() => Set<string>) => {
      return () => workerProgram(Object.keys(files), (f) => files[f] as string, moduleSpecifiers);
    };
    const entry = 'worker/index.ts';
    expect(of({ [entry]: "import './gone.js';\n" })).toThrow('expected:worker_closure');
    expect(of({ [entry]: "import '../test/x.js';\n", 'test/x.ts': '' })).toThrow(
      'expected:worker_closure',
    );
    expect(of({ [entry]: "import './a';\n", 'worker/a.ts': '' })).toThrow(
      'expected:worker_closure',
    );
    expect(of({ 'worker/a.ts': '' })).toThrow('expected:worker_closure');
    expect([...of({ [entry]: "import type { A } from './a.js';\n", 'worker/a.ts': '' })()]).toEqual(
      [entry, 'worker/a.ts'],
    );
  });

  const closureOf = (source: string): string[] => {
    const files: Record<string, string> = {
      'worker/index.ts': source,
      'worker/a.ts': '',
      'worker/b.ts': '',
      'worker/c.ts': '',
      'worker/d.ts': '',
    };
    const read = (f: string): string => files[f] as string;
    return [...workerProgram(Object.keys(files), read, moduleSpecifiers)].sort();
  };

  it('字符串、模板字符串、注释、JSDoc 里的 import 文本不算导入', () => {
    const source = [
      `const s = "import './ghost.js'";`,
      "const t = `export * from './ghost.js'; ${s} import('./ghost.js')`;",
      "/* import './ghost.js'; */",
      "export const u = 1; // import './ghost.js'",
      "/** @type {import('./ghost.js').T} */",
      'export const v = t;',
    ].join('\n');
    expect(closureOf(source)).toEqual(['worker/index.ts']);
  });
  it.each([
    ["import './a.js';", 'a'],
    ["export * from './a.js';", 'a'],
    ["export type { T } from './a.js';", 'a'],
    ["export type T = import('./a.js').T;", 'a'],
    ["export type T = Array<typeof import('./a.js')>;", 'a'],
    ["export const f = () => import('./a.js');", 'a'],
    ['export const f = () => import(`./a.js`);', 'a'],
    ["const s = '/*';\nimport './a.js';\nconst e = '*/';", 'a'],
  ])('算导入:%s', (source, name) => {
    expect(closureOf(source)).toEqual(['worker/index.ts', `worker/${name}.ts`].sort());
  });
  it.each([
    'export const f = (x: string) => import(x);',
    "export const f = (x: string) => import('./' + x);",
    'export const f = (x: string) => import(`./${x}.js`);',
    'export type T<S extends string> = import(S);',
    "import a = require('./a.js');",
    '/// <reference path="./a.ts" />',
    "export {};\ndeclare module './a.js' {}",
  ])('说明符不是字面量,或是不收的写法 -> 抛:%s', (source) => {
    expect(() => closureOf(source)).toThrow('expected:worker_closure');
  });
  it('没有注入解析函数 -> 抛,不退回别的取法', () => {
    const none = undefined as unknown as typeof moduleSpecifiers;
    expect(() => workerProgram(tracked, read, none)).toThrow('expected:no_import_parser');
    expect(() =>
      expectedSets({
        tracked,
        buildConfig: JSON.parse(read('tsconfig.build.json')) as unknown,
        workerConfig: JSON.parse(read('tsconfig.worker.json')) as unknown,
        readSource: read,
        parseImports: none,
      }),
    ).toThrow('expected:no_import_parser');
  });
});

describe('装依赖之前运行的脚本,静态导入链到不了 typescript', () => {
  /** 从入口沿相对导入走一遍,返回走到的文件与遇到的裸说明符。 */
  const reach = (entry: string): { files: Set<string>; bare: Set<string> } => {
    const files = new Set<string>();
    const bare = new Set<string>();
    const queue = [entry];
    while (queue.length > 0) {
      const f = queue.pop() as string;
      if (files.has(f)) continue;
      files.add(f);
      for (const spec of moduleSpecifiers(f, readFileSync(join(PKG_ROOT, f), 'utf8')))
        if (spec.startsWith('.')) queue.push(posix.join(posix.dirname(f), spec));
        else bare.add(spec);
    }
    return { files, bare };
  };

  it.each(['scripts/check-kw-publish.mjs', 'scripts/lib/publish-gate.mjs'])(
    '%s:引到 pack-gate,裸说明符只有 node: 内置模块',
    (entry) => {
      const r = reach(entry);
      expect(r.files).toContain('scripts/lib/pack-gate.mjs');
      expect(r.files).not.toContain('scripts/lib/pack-imports.mjs');
      expect([...r.bare].filter((s) => !s.startsWith('node:'))).toEqual([]);
    },
  );
  it('对照:同一走法从 pack-check.mjs 出发能到 typescript', () => {
    expect(reach('scripts/pack-check.mjs').bare).toContain('typescript');
  });
});

describe('M-DIST-PACK-ENTRY-KIND:条目全为常规文件,入口 0755', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-PACK-ENTRY-KIND
  it('指向包外的符号链接 -> kind', () => {
    const p = problemsAfter((m) => {
      m.set('dist/cli/bin.js', { type: '2', linkname: '../../../outside.js' });
    });
    expect(p).toContain('kind:dist/cli/bin.js');
  });
  it('硬链接 / 目录条目 -> kind', () => {
    expect(
      problemsAfter((m) => void m.set('skill/kw/SKILL.md', { type: '1', linkname: 'README.md' })),
    ).toContain('kind:skill/kw/SKILL.md');
    expect(problemsAfter(() => [{ path: 'package/dist', type: '5', mode: 0o755 }])).toContain(
      'kind:dist',
    );
  });
  it('内置 yaml 里内容相同的两个文件,第二个写成指向第一个的硬链接(Linux 上 pnpm 硬链接布局打出的形状)-> 仍判 kind', () => {
    // 规则不按「目标在包内、内容相同」放行:任何链接条目都拒,安装端须把文件逐个复制(见两处工作流)
    const body = 'export {};\n';
    for (const linkname of [
      'package/node_modules/yaml/dist/schema/core/float.d.ts',
      'node_modules/yaml/dist/schema/core/float.d.ts',
    ]) {
      const p = problemsAfter((m) => {
        m.set('node_modules/yaml/dist/schema/core/float.d.ts', { data: body });
        m.set('node_modules/yaml/dist/schema/yaml-1.1/float.d.ts', { type: '1', linkname });
      });
      expect(p).toEqual(['kind:node_modules/yaml/dist/schema/yaml-1.1/float.d.ts']);
    }
    // 同样两个文件都写成常规条目 -> 通过(比对不是空转)
    const m = goodEntries();
    m.set('node_modules/yaml/dist/schema/core/float.d.ts', { data: body });
    m.set('node_modules/yaml/dist/schema/yaml-1.1/float.d.ts', { data: body });
    expect(check(tgzOf(m)).problems).toEqual([]);
  });
  it('入口 mode 为 0644 -> mode', () => {
    expect(
      problemsAfter(
        (m) => void m.set('bin/kw.mjs', { data: '#!/usr/bin/env node\n', mode: 0o644 }),
      ),
    ).toContain('mode:bin/kw.mjs');
  });
  it('setuid / setgid 位 -> mode', () => {
    expect(
      problemsAfter((m) => void m.set('README.md', { data: '# kw\n', mode: 0o4644 })),
    ).toContain('mode:README.md');
    expect(problemsAfter((m) => void m.set('LICENSE', { data: 'MIT\n', mode: 0o2644 }))).toContain(
      'mode:LICENSE',
    );
  });
  it('头校验和不符 / 未知 pax 键 / 全局 pax 头 -> tar 拒', () => {
    const m = goodEntries();
    expect(check(tgzOf(m, [{ path: 'package/z', data: 'z', badChecksum: true }])).problems).toEqual(
      ['tar:checksum'],
    );
    expect(
      check(tgzOf(m, [{ path: 'P', type: 'x', data: paxRecord('SCHILY.xattr.a', 'b') }])).problems,
    ).toEqual(['tar:pax_key:SCHILY.xattr.a']);
    expect(
      check(tgzOf(m, [{ path: 'G', type: 'g', data: paxRecord('path', 'x') }])).problems,
    ).toEqual(['tar:unsupported_header:g']);
  });
});

describe('M-DIST-PACK-BUNDLED:内置 yaml 是实体文件且版本相符,别无他包', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-PACK-BUNDLED
  it('node_modules/ 里多一个包 -> extra', () => {
    expect(
      problemsAfter((m) => void m.set('node_modules/other/index.js', { data: 'x' })),
    ).toContain('extra:node_modules/other/index.js');
    expect(
      problemsAfter(
        (m) => void m.set('node_modules/yaml/node_modules/dep/package.json', { data: '{}' }),
      ),
    ).toContain('extra:node_modules/yaml/node_modules/dep/package.json');
  });
  it('内置版本与 dependencies 不符 -> bundled:version', () => {
    expect(
      problemsAfter(
        (m) =>
          void m.set('node_modules/yaml/package.json', {
            data: JSON.stringify({ name: 'yaml', version: '2.9.0', main: './dist/index.js' }),
          }),
      ),
    ).toContain('bundled:version');
  });
  it('dependencies 带范围符 / 多一个生产依赖 -> bundled:dependencies', () => {
    expect(
      problemsAfter(
        (m) => void m.set('package.json', { data: manifest({ dependencies: { yaml: '^2.9.1' } }) }),
      ),
    ).toContain('bundled:dependencies');
    expect(
      problemsAfter(
        (m) =>
          void m.set('package.json', {
            data: manifest({ dependencies: { yaml: '2.9.1', left: '1.0.0' } }),
          }),
      ),
    ).toContain('bundled:dependencies');
  });
  it('内置 yaml 缺失 / 入口文件缺失 -> bundled:missing / bundled:main', () => {
    expect(problemsAfter((m) => void m.delete('node_modules/yaml/package.json'))).toContain(
      'bundled:missing',
    );
    expect(problemsAfter((m) => void m.delete('node_modules/yaml/dist/index.js'))).toContain(
      'bundled:main',
    );
  });
  it('tgz 里的包名是主包 -> manifest:name(M-DIST-PUBLISH-NAME)', () => {
    // MUTATION-ANCHOR(测试侧): M-DIST-PUBLISH-NAME
    expect(
      problemsAfter(
        (m) => void m.set('package.json', { data: manifest({ name: '@chovizzz/agent-kit' }) }),
      ),
    ).toContain('manifest:name');
  });
});

describe('M-DIST-PACK-SCAN:包内文本零私有信息,规则缺失即拒', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-PACK-SCAN
  it('合成私有路径前缀 -> scan:private_path', () => {
    expect(
      problemsAfter((m) => void m.set('README.md', { data: `see ${SYN_PRIVATE_PATH}\n` })),
    ).toContain('scan:private_path:README.md');
  });
  it('含 NUL 的条目照样扫描(不按二进制跳过)', () => {
    expect(
      problemsAfter(
        (m) => void m.set('examples/synthetic/alpha.md', { data: `\0\0${SYN_TOKEN}\n` }),
      ),
    ).toContain(scanHit('credential_token', 'examples/synthetic/alpha.md'));
  });
  it('合成凭据形状 -> scan:credential_token', () => {
    expect(
      problemsAfter((m) => void m.set('dist/cli/bin.js', { data: `const k = '${SYN_TOKEN}';\n` })),
    ).toContain(scanHit('credential_token', 'dist/cli/bin.js'));
  });
  it('邮箱、内部主机名、私有 IPv4、PEM 私钥头、长字母数字混排串各判红', () => {
    const cases: Array<[string, string]> = [
      [SYN_EMAIL, 'email'],
      [['build', 'corp'].join('.'), 'internal_host'],
      [['10', '1', '2', '3'].join('.'), 'private_ipv4'],
      [['-----BEGIN', 'RSA', 'PRIVATE', 'KEY-----'].join(' '), 'credential_pem'],
      ['a1'.repeat(15), 'long_mixed_run'],
      ['f0'.repeat(31) + 'f', 'long_mixed_run'],
    ];
    for (const [text, rule] of cases)
      expect(
        problemsAfter((m) => void m.set('docs/INSTALL.md', { data: `x ${text} y\n` })),
        rule,
      ).toContain(`scan:${rule}:docs/INSTALL.md`);
  });
  it('不误伤:40 / 64 位小写十六进制摘要、三段版本号、无凭据形状的正文', () => {
    const m = goodEntries();
    m.set('examples/synthetic/alpha.md', {
      data: `${'ab12'.repeat(16)}\n${'cd34'.repeat(10)}\nversion 10.1.8\nstorage.local.root\n`,
    });
    expect(check(tgzOf(m)).problems).toEqual([]);
  });
  it('放行项只在规则、路径前缀、命中串摘要三者都相符时生效', () => {
    const doc = JSON.parse(RULES_TEXT) as { allow: unknown[] };
    doc.allow = [
      {
        rule: 'email',
        path_prefix: 'node_modules/yaml/',
        sha256_prefix16: sha256Hex(Buffer.from(SYN_EMAIL)).slice(0, 16),
      },
    ];
    const rules = parseScanRules(JSON.stringify(doc));
    const ok = (path: string, text: string): string[] => {
      const m = goodEntries();
      m.set(path, { data: text });
      const tgz = tgzOf(m);
      return checkPack({ tgz, expectedSha256: sha256Hex(tgz), expected: EXPECTED, rules }).problems;
    };
    expect(ok('node_modules/yaml/LICENSE', `by ${SYN_EMAIL}\n`)).toEqual([]);
    expect(ok('README.md', `by ${SYN_EMAIL}\n`)).toEqual(['scan:email:README.md']);
    expect(ok('node_modules/yaml/LICENSE', `by other-${SYN_EMAIL}\n`)).toEqual([
      'scan:email:node_modules/yaml/LICENSE',
    ]);
  });
  it('内置 yaml 词法器的字符集字面量按路径 + 命中串放行;同路径别的长混排串、别的路径同一串仍报', () => {
    // 运行时拼出,源码里不出现长混排字面量
    const span = (from: string, n: number): string =>
      Array.from({ length: n }, (_, i) => String.fromCharCode(from.charCodeAt(0) + i)).join('');
    const charset = span('0', 10) + span('A', 26) + span('a', 26);
    const other = span('a', 26) + span('0', 10);
    const at = (path: string, text: string): string[] => {
      const m = goodEntries();
      m.set(path, { data: `const s = '${text}';\n` });
      return check(tgzOf(m)).problems;
    };
    for (const rel of ['dist/parse/lexer.js', 'browser/dist/parse/lexer.js']) {
      const path = `node_modules/yaml/${rel}`;
      expect(at(path, charset), path).toEqual([]);
      expect(at(path, other), path).toEqual([`scan:long_mixed_run:${path}`]);
    }
    const elsewhere = 'node_modules/yaml/dist/parse/parser.js';
    expect(at(elsewhere, charset)).toEqual([`scan:long_mixed_run:${elsewhere}`]);
  });
  it('规则文件形状不符、正则编译失败、缺必需规则 -> 解析即抛', () => {
    expect(() => parseScanRules('not json')).toThrow('rules:json');
    expect(() => parseScanRules(JSON.stringify({ version: 1, rules: [] }))).toThrow('rules:shape');
    const doc = JSON.parse(RULES_TEXT) as { rules: Array<Record<string, unknown>> };
    for (const id of REQUIRED_RULE_IDS) {
      const d = { ...doc, rules: doc.rules.filter((r) => r['id'] !== id) };
      expect(() => parseScanRules(JSON.stringify(d)), id).toThrow(`rules:missing:${id}`);
    }
    const bad = {
      ...doc,
      rules: doc.rules.map((r) => (r['id'] === 'email' ? { ...r, pattern: '(' } : r)),
    };
    expect(() => parseScanRules(JSON.stringify(bad))).toThrow('rules:regex:email');
  });
});

describe('M-DIST-TGZ-DIGEST:检查过的 tgz 就是被发布的 tgz', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-TGZ-DIGEST
  it('门禁后替换 tgz(摘要不符)-> digest:mismatch;摘要为空 / 未给 / 不合形状 -> digest:missing', () => {
    const a = tgzOf(goodEntries());
    const m = goodEntries();
    m.set('README.md', { data: '# replaced\n' });
    const b = tgzOf(m);
    expect(check(b, sha256Hex(a)).problems).toEqual(['digest:mismatch']);
    expect(check(a, '').problems).toEqual(['digest:missing']);
    expect(check(a, sha256Hex(a).toUpperCase()).problems).toEqual(['digest:missing']);
    expect(
      checkPack({ tgz: a, expectedSha256: undefined, expected: EXPECTED, rules: RULES }).problems,
    ).toEqual(['digest:missing']);
  });
});

describe('期望集合与命令外壳', () => {
  const BUILD = { compilerOptions: { rootDir: 'src', outDir: 'dist' }, include: ['src/**/*.ts'] };
  const WORKER = {
    compilerOptions: { rootDir: '.', outDir: 'dist-worker' },
    files: ['worker/index.ts'],
    include: [],
  };
  const SOURCES: Record<string, string> = {
    'worker/index.ts': "import { V } from '../src/util/versions.js';\n",
    'src/util/versions.ts': 'export const V = 1;\n',
  };
  const readSource = (f: string): string => SOURCES[f] as string;
  const sets = (tracked: string[], buildConfig: unknown, workerConfig: unknown = WORKER) =>
    expectedSets({
      tracked,
      buildConfig,
      workerConfig,
      readSource,
      parseImports: moduleSpecifiers,
    });
  const TRACKED = [
    'worker/index.ts',
    'src/cli/bin.ts',
    'src/util/versions.ts',
    'src/types.d.ts',
    'examples/synthetic/.kw-fixture',
    'examples/synthetic/alpha.md',
    'skill/kw/SKILL.md',
  ];

  it('src 下 .ts(去掉 .d.ts)一一映射到 dist/*.js;构建配置不是 src -> dist 时拒', () => {
    const e = sets(TRACKED, BUILD);
    expect([...e.dist].sort()).toEqual(['dist/cli/bin.js', 'dist/util/versions.js']);
    expect([...e.worker].sort()).toEqual([...EXPECTED.worker].sort());
    expect([...e.synthetic].sort()).toEqual([...EXPECTED.synthetic].sort());
    expect([...e.skill]).toEqual(['skill/kw/SKILL.md']);
    expect(() =>
      sets(TRACKED, { ...BUILD, compilerOptions: { rootDir: 'src', outDir: 'lib' } }),
    ).toThrow('expected:build_config');
    expect(() => sets(TRACKED, { ...BUILD, include: ['src/**/*'] })).toThrow(
      'expected:build_config',
    );
    for (const bad of [
      { ...WORKER, compilerOptions: { rootDir: '.', outDir: 'dist' } },
      { ...WORKER, files: ['worker/index.ts', 'worker/log.ts'] },
      { ...WORKER, include: ['src/**/*.ts'] },
      null,
    ])
      expect(() => sets(TRACKED, BUILD, bad)).toThrow('expected:worker_config');
  });

  it('真实构建配置与真实规则文件可解析(规则含全部必需编号)', () => {
    const cfg = JSON.parse(readFileSync(join(PKG_ROOT, 'tsconfig.build.json'), 'utf8')) as unknown;
    const wcfg = JSON.parse(
      readFileSync(join(PKG_ROOT, 'tsconfig.worker.json'), 'utf8'),
    ) as unknown;
    expect(() => sets(TRACKED, cfg, wcfg)).not.toThrow();
    expect(RULES.rules.map((r) => r.id).sort()).toEqual([...REQUIRED_RULE_IDS].sort());
  });

  type Run = { code: number; out: string[]; err: string[] };
  const shell = (argv: string[], files: Record<string, Uint8Array>): Run => {
    const out: string[] = [];
    const err: string[] = [];
    const code = runPackCheck(argv, {
      pkgRoot: '/pkg',
      rulesPath: '/pkg/scripts/pack-scan-rules.json',
      readFile: (p) => {
        const src = SOURCES[p.slice('/pkg/'.length)];
        if (src !== undefined) return Buffer.from(src);
        const b = files[p];
        if (b === undefined) throw new Error(`ENOENT ${p}`);
        return b;
      },
      lsFiles: () => TRACKED,
      out: (l) => void out.push(l),
      err: (l) => void err.push(l),
    });
    return { code, out, err };
  };
  const good = tgzOf(goodEntries());
  const files = (): Record<string, Uint8Array> => ({
    '/pkg/scripts/pack-scan-rules.json': Buffer.from(RULES_TEXT),
    '/pkg/tsconfig.build.json': Buffer.from(JSON.stringify(BUILD)),
    '/pkg/tsconfig.worker.json': Buffer.from(JSON.stringify(WORKER)),
    '/t/kw.tgz': good,
  });

  it('通过:退出码 0,stdout 恰一行 PASS 带摘要', () => {
    const r = shell(['--tgz', '/t/kw.tgz', '--sha256', sha256Hex(good)], files());
    expect(r).toEqual({
      code: 0,
      out: [`pack-check: PASS sha256=${sha256Hex(good)} entries=${goodEntries().size}`],
      err: [],
    });
  });
  it('删掉规则文件 -> 拒(退出码 1,不打印 PASS)', () => {
    const f = files();
    delete f['/pkg/scripts/pack-scan-rules.json'];
    const r = shell(['--tgz', '/t/kw.tgz', '--sha256', sha256Hex(good)], f);
    expect(r.code).toBe(1);
    expect(r.out).toEqual([]);
    expect(r.err).toContain('  rules:unreadable');
  });
  it('摘要参数为空或缺失 -> 拒;未知参数 -> 退出码 2', () => {
    for (const argv of [
      ['--tgz', '/t/kw.tgz', '--sha256', ''],
      ['--tgz', '/t/kw.tgz'],
    ]) {
      const r = shell(argv, files());
      expect(r.code, argv.join(' ')).toBe(1);
      expect(r.out).toEqual([]);
      expect(r.err).toContain('  digest:missing');
    }
    expect(
      shell(['--tgz', '/t/kw.tgz', '--sha256', sha256Hex(good), '--force', 'x'], files()).code,
    ).toBe(2);
    expect(shell(['--tgz', '/t/kw.tgz', '--tgz', '/t/kw.tgz'], files()).code).toBe(2);
  });
  it('Worker 配置读不到 -> 拒,不当作没有部署包', () => {
    const f = files();
    delete f['/pkg/tsconfig.worker.json'];
    const r = shell(['--tgz', '/t/kw.tgz', '--sha256', sha256Hex(good)], f);
    expect(r.code).toBe(1);
    expect(r.out).toEqual([]);
    expect(r.err).toContain('  expected:unreadable');
  });
  it('tgz 读不到 -> 拒', () => {
    const r = shell(['--tgz', '/t/none.tgz', '--sha256', sha256Hex(good)], files());
    expect(r.code).toBe(1);
    expect(r.err).toContain('  tgz:unreadable');
  });
});
