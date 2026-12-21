/**
 * V1.5 块 i:惰性闸之二——导入图守卫。
 *  ① `src/rsi/calib/**` 不出现在 assemble*、personal/**、canary/**、worker*、hook-entry.ts、l0/** 的**传递**导入闭包里;
 *  ② 评估日志(R21-25.1)不被决策路径(analysis / personal / canary)读取。
 * 守卫不是空集恒真:真实树上先证明根与闭包非空;再用运行时构造的临时夹具树(同一份读树与审计代码)证明各类违规都能被抓到;
 * calib/ 目录不存在 / 为空时守卫同样成立(块 c 并行在建)。
 * 变异锚点(表由主代理出):`calib_imported_by_worker`、`calib_imported_by_hook_entry`、`journal_read_by_decision_path`。
 */
import * as path from 'node:path';
import ts from 'typescript';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import * as safe from '../../../src/io/safe-fs.js';
import { readText } from '../../../src/io/read-fs.js';
import { REPO_ROOT, makeTempDir } from '../../helpers/tmp.js';
import {
  CALIB_DIR,
  PROD_ROOT_CLASSES,
  auditCalibIsolation,
  buildGraph,
  closureOf,
  journalReaders,
  specifiersOf,
} from './inert-graph.js';
import { loadTree, writeTree } from './inert-fs.js';
import type { IoContext } from '../../../src/io/paths.js';

vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS });

const tmpDirs: Array<{ ctx: IoContext; dir: string }> = [];
afterAll(async () => {
  for (const t of tmpDirs) await safe.remove(t.ctx, t.dir);
});

/** 每类生产根各一个文件,都只依赖 shared.ts;calib 可有可无 */
const CLEAN: Record<string, string> = {
  'src/rsi/shared.ts': 'export const shared = 1;\n',
  'src/rsi/assemble-x.ts': "import { shared } from './shared.js';\nexport const a = shared;\n",
  'src/rsi/personal/p.ts': "import { shared } from '../shared.js';\nexport const p = shared;\n",
  'src/rsi/canary/c.ts': "import { shared } from '../shared.js';\nexport const c = shared;\n",
  'src/rsi/worker-entry.ts': "import { shared } from './shared.js';\nexport const w = shared;\n",
  'src/rsi/hook-entry.ts': "import { shared } from './shared.js';\nexport const h = shared;\n",
  'src/rsi/l0/l.ts': "import { shared } from '../shared.js';\nexport const l = shared;\n",
};
const CALIB_FILE = { 'src/rsi/calib/sim.ts': "export const sim = 'calib';\n" };

async function audit(
  files: Record<string, string>,
): Promise<ReturnType<typeof auditCalibIsolation>> {
  const t = await makeTempDir('inert-imports-');
  tmpDirs.push(t);
  await writeTree(t.ctx, t.dir, files);
  return auditCalibIsolation(await loadTree(t.dir, 'src'));
}

describe('真实树:calib/ 不在生产闭包里(守卫非空集恒真)', () => {
  it('六类生产根都真实存在,闭包大于根集合;calib/ 无泄漏;没有来源不可知的导入', async () => {
    // src 之外只有 adapters/ 会被 src/render/registry.ts 导入,一并读入,闭包才完整(否则这些说明符会落进 unresolved)
    const src = new Map([
      ...(await loadTree(REPO_ROOT, 'src')),
      ...(await loadTree(REPO_ROOT, 'adapters')),
    ]);
    expect(src.size).toBeGreaterThan(300);
    const a = auditCalibIsolation(src);
    for (const cls of PROD_ROOT_CLASSES) {
      expect(a.rootCounts[cls.id] ?? 0, `根类 ${cls.id} 为空 = 守卫失效`).toBeGreaterThan(0);
    }
    const nRoots = Object.values(a.rootCounts).reduce((x, y) => x + y, 0);
    expect(a.closureSize).toBeGreaterThan(nRoots);
    expect(a.unresolved).toEqual([]);
    expect(a.paths).toEqual([]);
    expect(a.leaked).toEqual([]);
    // 闭包确实走过多跳(worker-entry 经动态导入 / hook-entry 经 worker):从 hook-entry 出发至少 5 个文件
    const g = buildGraph(src);
    expect(closureOf(g, ['src/rsi/hook-entry.ts']).size).toBeGreaterThan(5);
  });

  it('评估日志不被决策路径读取(analysis / personal / canary,日志模块自己除外;传递闭包)', async () => {
    const src = new Map([
      ...(await loadTree(REPO_ROOT, 'src')),
      ...(await loadTree(REPO_ROOT, 'adapters')),
    ]);
    const r = journalReaders(src);
    expect(r.scanned).toBeGreaterThan(50);
    expect(r.unresolved).toEqual([]);
    expect(r.offenders).toEqual([]);
  });
});

describe('calib/ 目录不存在 / 为空时守卫同样成立', () => {
  it('没有 calib/:无泄漏,六类根仍在', async () => {
    const a = await audit(CLEAN);
    expect(Object.values(a.rootCounts).every((n) => n === 1)).toBe(true);
    expect(a.leaked).toEqual([]);
    expect(a.unresolved).toEqual([]);
  });

  it('calib/ 存在且只被自己人导入、calib 依赖生产模块:无泄漏(方向相反不算)', async () => {
    const a = await audit({
      ...CLEAN,
      'src/rsi/calib/sim.ts':
        "import { shared } from '../shared.js';\nexport const sim = shared;\n",
      'src/rsi/calib/more.ts': "import { sim } from './sim.js';\nexport const more = sim;\n",
    });
    expect(a.leaked).toEqual([]);
  });

  it('calib/ 被一个不在任何生产闭包里的孤儿文件导入:无泄漏(守卫看闭包,不是 grep)', async () => {
    const a = await audit({
      ...CLEAN,
      ...CALIB_FILE,
      'src/rsi/orphan.ts': "import { sim } from './calib/sim.js';\nexport const o = sim;\n",
    });
    expect(a.leaked).toEqual([]);
  });
});

describe('守卫能抓到违规(运行时构造的临时夹具树)', () => {
  const ROOTS: Array<[string, string]> = [
    ['assemble', 'src/rsi/assemble-x.ts'],
    ['personal', 'src/rsi/personal/p.ts'],
    ['canary', 'src/rsi/canary/c.ts'],
    ['worker', 'src/rsi/worker-entry.ts'],
    ['hook_entry', 'src/rsi/hook-entry.ts'],
    ['l0', 'src/rsi/l0/l.ts'],
  ];
  /** 从 from 文件写到 to 文件的相对说明符(带 .js 后缀) */
  const specTo = (from: string, to: string): string => {
    const r = path.posix.relative(path.posix.dirname(from), to).replace(/\.ts$/, '.js');
    return r.startsWith('.') ? r : `./${r}`;
  };
  const FORMS: Array<[string, (spec: string) => string]> = [
    ['静态 import', (s) => `import { sim } from '${s}';\nexport const x = sim;\n`],
    ['import type', (s) => `import type { sim } from '${s}';\nexport type X = typeof sim;\n`],
    ['export * from', (s) => `export * from '${s}';\n`],
    ['export { } from', (s) => `export { sim } from '${s}';\n`],
    ['字面量动态 import', (s) => `export const load = () => import('${s}');\n`],
  ];

  for (const [cls, rootFile] of ROOTS) {
    const spec = specTo(rootFile, 'src/rsi/calib/sim.ts');
    it(`根类 ${cls}:直接导入 calib/ 被抓到(五种写法)`, async () => {
      for (const [form, mk] of FORMS) {
        const a = await audit({ ...CLEAN, ...CALIB_FILE, [rootFile]: mk(spec) });
        expect(a.leaked, `${cls} / ${form}`).toEqual(['src/rsi/calib/sim.ts']);
        expect(a.paths[0], `${cls} / ${form}`).toBe(`${rootFile} -> src/rsi/calib/sim.ts`);
      }
    });

    it(`根类 ${cls}:经两跳中间模块的传递导入被抓到,路径写明根与跳点`, async () => {
      const a = await audit({
        ...CLEAN,
        ...CALIB_FILE,
        [rootFile]: `import { m1 } from '${specTo(rootFile, 'src/rsi/hop1.ts')}';\nexport const x = m1;\n`,
        'src/rsi/hop1.ts': "import { m2 } from './util/hop2.js';\nexport const m1 = m2;\n",
        'src/rsi/util/hop2.ts': "import { sim } from '../calib/sim.js';\nexport const m2 = sim;\n",
      });
      expect(a.leaked).toEqual(['src/rsi/calib/sim.ts']);
      expect(a.paths[0]).toBe(
        `${rootFile} -> src/rsi/hop1.ts -> src/rsi/util/hop2.ts -> src/rsi/calib/sim.ts`,
      );
    });
  }

  it('非字面量动态导入 / require:来源不可知,记入 unresolved(fail-closed),不静默放过', async () => {
    const dyn = await audit({
      ...CLEAN,
      ...CALIB_FILE,
      'src/rsi/worker-entry.ts': 'export const f = (p: string) => import(p);\n',
    });
    expect(dyn.unresolved).toEqual(['src/rsi/worker-entry.ts: <dynamic>']);
    const unres = await audit({
      ...CLEAN,
      ...CALIB_FILE,
      'src/rsi/worker-entry.ts': "import { z } from './not-there.js';\nexport const w = z;\n",
    });
    expect(unres.unresolved).toEqual(['src/rsi/worker-entry.ts: ./not-there.js']);
  });

  it('一条生产根被改成导入 calib/ 后,另五类根不受牵连(每类各自独立判定)', async () => {
    const a = await audit({
      ...CLEAN,
      ...CALIB_FILE,
      'src/rsi/hook-entry.ts': "import { sim } from './calib/sim.js';\nexport const h = sim;\n",
    });
    expect(a.leaked).toEqual(['src/rsi/calib/sim.ts']);
    expect(a.paths).toHaveLength(1);
    expect(a.paths[0]?.startsWith('src/rsi/hook-entry.ts')).toBe(true);
  });

  it('说明符提取:覆盖 import / export from / import = require / 动态 import / require / import 类型', () => {
    const text = [
      "import a from './a.js';",
      "import type { B } from './b.js';",
      "export * from './c.js';",
      "export { d } from './d.js';",
      "import e = require('./e.js');",
      "const f = import('./f.js');",
      "const g = require('./g.js');",
      "type H = import('./h.js').H;",
      'const i = import(x);',
      'const j = \'import("./not-an-import.js")\';',
    ].join('\n');
    expect(specifiersOf('src/x.ts', text)).toEqual([
      './a.js',
      './b.js',
      './c.js',
      './d.js',
      './e.js',
      './f.js',
      './g.js',
      './h.js',
      null,
    ]);
  });

  it('非相对说明符:#(package imports)/ file: / 绝对路径记入 unresolved;外部包与 node: 内建不进图也不报', () => {
    const files = new Map([
      ['src/rsi/a.ts', "import x from '#internal/calib';\nexport const a = x;\n"],
      [
        'src/rsi/b.ts',
        "const m = import('file:///repo/src/rsi/calib/sim.ts');\nexport const b = m;\n",
      ],
      ['src/rsi/c.ts', "export * from '/abs/calib/sim.js';\n"],
      [
        'src/rsi/d.ts',
        "import z from 'zod';\nimport fs from 'node:fs';\nexport const d = [z, fs];\n",
      ],
    ]);
    expect(buildGraph(files).unresolved).toEqual([
      'src/rsi/a.ts: #internal/calib',
      'src/rsi/b.ts: file:///repo/src/rsi/calib/sim.ts',
      'src/rsi/c.ts: /abs/calib/sim.js',
    ]);
  });

  it('仓库没有 tsconfig paths / baseUrl / package imports(上一条「外部包不进图」的前提)', async () => {
    for (const f of ['tsconfig.json', 'tsconfig.build.json']) {
      const parsed = ts.parseConfigFileTextToJson(f, await readText(`${REPO_ROOT}/${f}`));
      expect(parsed.error, f).toBeUndefined();
      const co =
        (parsed.config as { compilerOptions?: Record<string, unknown> }).compilerOptions ?? {};
      expect(co.paths, `${f} 出现 paths`).toBeUndefined();
      expect(co.baseUrl, `${f} 出现 baseUrl`).toBeUndefined();
    }
    const pkg = JSON.parse(await readText(`${REPO_ROOT}/package.json`)) as Record<string, unknown>;
    expect(pkg.imports, 'package.json 出现 imports').toBeUndefined();
  });

  it('createRequire 与 require 别名:经它们产生的导入看不见,必须记入 unresolved(fail-closed)', async () => {
    const variants: Record<string, string> = {
      createRequire:
        "import { createRequire } from 'node:module';\nconst r = createRequire(import.meta.url);\nexport const x = r('./calib/sim.js');\n",
      namespaceCreateRequire:
        "import * as m from 'node:module';\nexport const x = m.createRequire(import.meta.url)('./calib/sim.js');\n",
      alias: "const r = require;\nexport const x = r('./calib/sim.js');\n",
      resolveProp: "export const x = require.resolve('./calib/sim.js');\n",
      passed: 'export const x = [1].map(require);\n',
      templateKey: "export const x = globalThis[`require`]('./calib/sim.js');\n",
      bindingString: "const { 'createRequire': c } = globalThis;\nexport const x = c;\n",
      bindingRequire: 'const { require: r } = globalThis;\nexport const x = r;\n',
      importString: "import { 'createRequire' as c } from 'node:module';\nexport const x = c;\n",
      exportString: "export { 'createRequire' as c } from 'node:module';\n",
      aliasedProp: "const r = module.require;\nexport const x = r('./calib/sim.js');\n",
      commaCall: "export const x = (0, globalThis.require)('./calib/sim.js');\n",
      moduleRequire: "export const x = module.require('./calib/sim.js');\n",
      globalRequire: "export const x = globalThis['require']('./calib/sim.js');\n",
      subscriptCreate:
        "import * as m from 'node:module';\nexport const x = m['createRequire'](import.meta.url)('./calib/sim.js');\n",
    };
    for (const [name, text] of Object.entries(variants)) {
      const a = await audit({ ...CLEAN, ...CALIB_FILE, 'src/rsi/worker-entry.ts': text });
      expect(a.unresolved.length, name).toBeGreaterThan(0);
    }
    // 直接调用 require('字面量') 与无关的 .require 属性 / 声明名不误报
    const direct = await audit({
      ...CLEAN,
      'src/rsi/worker-entry.ts':
        "import { shared } from './shared.js';\nexport const x = [shared, require('./shared.js'), { require: 1 }];\n",
    });
    expect(direct.unresolved).toEqual([]);
  });

  it('calib 目录常量就是 src/rsi/calib/(守卫与计划口径一致)', () => {
    expect(CALIB_DIR).toBe('src/rsi/calib/');
  });
});

describe('评估日志只许校准报告读(R21-25.1)', () => {
  const BASE: Record<string, string> = {
    'src/rsi/analysis/run.ts': 'export const run = 1;\n',
    'src/rsi/analysis/journal.ts': 'export const record = 1;\n',
    'src/rsi/personal/p.ts': 'export const p = 1;\n',
    'src/rsi/canary/c.ts': 'export const c = 1;\n',
    'src/rsi/calib/report.ts':
      "import { record } from '../analysis/journal.js';\nexport const r = record;\n",
  };
  const readers = async (
    files: Record<string, string>,
  ): Promise<ReturnType<typeof journalReaders>> => {
    const t = await makeTempDir('inert-journal-');
    tmpDirs.push(t);
    await writeTree(t.ctx, t.dir, files);
    return journalReaders(await loadTree(t.dir, 'src'));
  };

  it('合规布局:日志模块自己与 calib 报告读它不算违规;被扫描的决策路径文件数非零', async () => {
    const r = await readers(BASE);
    expect(r.scanned).toBe(3);
    expect(r.offenders).toEqual([]);
  });

  it('经决策目录之外的中间模块两跳到达日志模块 / 在中间模块里读日志文件名,同样被抓到', async () => {
    const lit = ['eval', 'journal.jsonl'].join('-');
    const viaModule = await readers({
      ...BASE,
      'src/rsi/personal/p.ts': "import { h } from '../helper.js';\nexport const p = h;\n",
      'src/rsi/helper.ts':
        "import { record } from './analysis/journal.js';\nexport const h = record;\n",
    });
    expect(viaModule.offenders).toEqual(['src/rsi/personal/p.ts']);
    const viaLiteral = await readers({
      ...BASE,
      'src/rsi/canary/c.ts': "import { h } from '../helper.js';\nexport const c = h;\n",
      'src/rsi/helper.ts': `export const h = '${lit}';\n`,
    });
    expect(viaLiteral.offenders).toEqual(['src/rsi/canary/c.ts']);
    // 无关的中间模块不牵连
    const clean = await readers({
      ...BASE,
      'src/rsi/personal/p.ts': "import { h } from '../helper.js';\nexport const p = h;\n",
      'src/rsi/helper.ts': 'export const h = 1;\n',
    });
    expect(clean.offenders).toEqual([]);
    expect(clean.unresolved).toEqual([]);
  });

  it('日志文件名豁免只限常量定义文件:同在 src/contracts/ 的其他文件提到日志文件名,仍被抓到', async () => {
    const cst = ['RSI_EVAL', 'JOURNAL_FILE'].join('_');
    const viaDefinition = await readers({
      ...BASE,
      'src/contracts/rsi.ts': `export const ${cst} = 'x';\n`,
      'src/rsi/personal/p.ts':
        "import * as c from '../../contracts/rsi.js';\nexport const p = c;\n",
    });
    expect(viaDefinition.offenders).toEqual([]);
    const viaOther = await readers({
      ...BASE,
      'src/contracts/other.ts': `export const ${cst} = 'x';\n`,
      'src/rsi/personal/p.ts':
        "import * as c from '../../contracts/other.js';\nexport const p = c;\n",
    });
    expect(viaOther.offenders).toEqual(['src/rsi/personal/p.ts']);
  });

  it('决策路径文件 import 日志模块 / 引用日志常量 / 写日志文件名字面量,各被抓到', async () => {
    const lit = ['eval', 'journal.jsonl'].join('-');
    const cst = ['RSI_EVAL', 'JOURNAL_FILE'].join('_');
    for (const [file, text] of [
      [
        'src/rsi/analysis/run.ts',
        "import { record } from './journal.js';\nexport const x = record;\n",
      ],
      [
        'src/rsi/personal/p.ts',
        "import { record } from '../analysis/journal.js';\nexport const x = record;\n",
      ],
      ['src/rsi/canary/c.ts', `export const f = '${lit}';\n`],
      [
        'src/rsi/personal/p.ts',
        `import { ${cst} } from '../../contracts/rsi.js';\nexport const x = ${cst};\n`,
      ],
    ] as const) {
      const r = await readers({ ...BASE, [file]: text });
      expect(r.offenders, `${file}: ${text}`).toEqual([file]);
    }
  });
});
