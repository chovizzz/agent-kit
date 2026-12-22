/**
 * 依赖闸(§20.10「依赖闸查打包产物的传递依赖」,M-WK-READONLY-PORT):从部署入口 `worker/index.ts` 出发,按打包器的
 * 口径(只跟值导入;`import type` / `export type` 在打包时被擦掉)求传递闭包。闭包须与冻结清单逐项相等,
 * 且不含发布、预算、审批、账本、快照、文件系统、锁、分配、流水线与组合根;包说明符只许 `node:crypto`。
 * 另有静态闸:Worker 源码不用平台缓存接口、不提写原语与环境读取。
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PKG_ROOT, importsOf } from '../helpers/deps.js';

/** 值导入的说明符(先删掉整条 `import type …;` / `export type …;`)。 */
function valueImportsOf(source: string): string[] {
  const noComments = source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1');
  return importsOf(noComments.replace(/\b(?:import|export)\s+type\b[^;]*;/g, ' '));
}

type Closure = { modules: string[]; packages: string[] };

/** 从 `entry` 起求闭包;`read` 给出包内相对路径的源码(负例用虚拟文件表)。 */
function bundleClosure(entry: string, read: (rel: string) => string): Closure {
  const modules = new Set<string>();
  const packages = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const f = queue.pop() as string;
    if (modules.has(f)) continue;
    modules.add(f);
    for (const s of valueImportsOf(read(f))) {
      if (!s.startsWith('.')) packages.add(s);
      else queue.push(posix.normalize(posix.join(posix.dirname(f), s)).replace(/\.js$/, '.ts'));
    }
  }
  return { modules: [...modules].sort(), packages: [...packages].sort() };
}

const DENY =
  /^src\/(budget|approval|alloc|lock|fs|pipeline|cli|adapters|model|leakscan|realcorpus|eval|setup|source|corpus|cache|registry|init|merge|render(?!\/types)|chunk|evidence|candidates|parse|scan)\/|^src\/publish\/(?!(checks|layout|order|release-json|types)\.ts$)|^src\/object\/publish-target\.ts$|^src\/remote\/(orchestrate|pull)\.ts$/;

/** 闭包违规:禁用模块与非 `node:crypto` 的包说明符。 */
function closureViolations(c: Closure): string[] {
  return [
    ...c.modules.filter((m) => DENY.test(m)).map((m) => `module ${m}`),
    ...c.packages.filter((p) => p !== 'node:crypto').map((p) => `package ${p}`),
  ];
}

const readPkg = (rel: string): string => readFileSync(join(PKG_ROOT, rel), 'utf8');

/** 冻结清单:新增传递依赖须在这里显式改动并经评审。 */
const FROZEN = [
  'src/mcp/boundary.ts',
  'src/mcp/ids.ts',
  'src/mcp/limits.ts',
  'src/mcp/server.ts',
  'src/mcp/tools.ts',
  'src/object/port.ts',
  'src/object/release-source.ts',
  'src/object/s3.ts',
  'src/object/sigv4.ts',
  'src/ports/errors.ts',
  'src/publish/checks.ts',
  'src/publish/layout.ts',
  'src/publish/order.ts',
  'src/publish/release-json.ts',
  'src/remote/resolve.ts',
  'src/remote/source-reader.ts',
  'src/util/endpoint.ts',
  'src/util/facts-shape.ts',
  'src/util/hash.ts',
  'src/util/versions.ts',
  'worker/auth.ts',
  'worker/index.ts',
  'worker/log.ts',
  'worker/rpc.ts',
];

describe('依赖闸:Worker 打包闭包', () => {
  it('真实闭包 = 冻结清单,零违规,包说明符只有 node:crypto', () => {
    const c = bundleClosure('worker/index.ts', readPkg);
    expect(c.modules).toEqual(FROZEN);
    expect(c.packages).toEqual(['node:crypto']);
    expect(closureViolations(c)).toEqual([]);
  });

  it('worker/ 下每个文件都在闭包里(没有绕过入口的旁路文件)', () => {
    const files = readdirSync(join(PKG_ROOT, 'worker'))
      .filter((n) => n.endsWith('.ts'))
      .map((n) => `worker/${n}`)
      .sort();
    expect(files).toEqual(FROZEN.filter((m) => m.startsWith('worker/')));
  });

  const virtual = (files: Record<string, string>) => (rel: string) => {
    const t = files[rel];
    if (t === undefined) return '';
    return t;
  };

  it.each([
    [
      '发布实现',
      "import { createPublisher } from '../src/publish/publisher.js';",
      'module src/publish/publisher.ts',
    ],
    [
      '对象发布目标',
      "export { createObjectBackend } from '../src/object/publish-target.js';",
      'module src/object/publish-target.ts',
    ],
    ['预算', "import { x } from '../src/budget/ledger.js';", 'module src/budget/ledger.ts'],
    ['审批', "const m = import('../src/approval/gate.js');", 'module src/approval/gate.ts'],
    [
      'pull(带镜像与锁)',
      "import { remotePull } from '../src/remote/pull.js';",
      'module src/remote/pull.ts',
    ],
    ['文件系统驱动', "import '../src/fs/node-fs.js';", 'module src/fs/node-fs.ts'],
    ['node:fs', "import { readFileSync } from 'node:fs';", 'package node:fs'],
    ['任意包', "import yaml from 'yaml';", 'package yaml'],
    [
      '规范化绕写',
      "import x from './../src/util/../publish/commit.js';",
      'module src/publish/commit.ts',
    ],
  ])('负:入口引%s -> 红', (_n, line, hit) => {
    const c = bundleClosure('worker/index.ts', virtual({ 'worker/index.ts': line }));
    expect(closureViolations(c)).toEqual([hit]);
  });

  it('负:传递一层同样红;类型导入被擦掉不算(与打包器一致),混合导入算值导入', () => {
    const files = {
      'worker/index.ts':
        "import { a } from './x.js';\nimport type { B } from '../src/budget/types.js';",
      'worker/x.ts': "import { c, type D } from '../src/approval/gate.js';",
    };
    const c = bundleClosure('worker/index.ts', virtual(files));
    expect(c.modules).toEqual(['src/approval/gate.ts', 'worker/index.ts', 'worker/x.ts']);
    expect(closureViolations(c)).toEqual(['module src/approval/gate.ts']);
  });

  it('允许:纯校验模块、渲染类型、对象只读源', () => {
    const c = bundleClosure(
      'worker/index.ts',
      virtual({
        'worker/index.ts': [
          "import { a } from '../src/publish/checks.js';",
          "import { b } from '../src/render/types.js';",
          "import { c } from '../src/object/release-source.js';",
          "import { d } from 'node:crypto';",
        ].join('\n'),
      }),
    );
    expect(closureViolations(c)).toEqual([]);
  });
});

describe('静态闸:Worker 源码', () => {
  const code = (rel: string): string =>
    readPkg(rel)
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/(^|[^:])\/\/.*$/gm, '$1');
  const workerFiles = FROZEN.filter((m) => m.startsWith('worker/'));

  it('不用平台缓存接口、不提写原语、不读进程环境', () => {
    for (const f of workerFiles) {
      const c = code(f);
      expect(c, f).not.toMatch(/\bcaches\b|\bcache\.(put|match)\b/);
      expect(c, f).not.toMatch(/\bcreateIfAbsent\b|\breplaceIfMatch\b|\bObjectStore\b/);
      expect(c, f).not.toMatch(/\bprocess\.env\b/);
    }
  });

  it('Authorization 头只在 auth.ts 声明一次,index.ts 经常量取', () => {
    const hits = workerFiles.filter((f) => /'authorization'/.test(code(f)));
    expect(hits).toEqual(['worker/auth.ts']);
    expect(code('worker/index.ts')).toMatch(/headers\.get\(AUTH_HEADER\)/);
  });
});
