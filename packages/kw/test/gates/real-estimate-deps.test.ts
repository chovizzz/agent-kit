import { posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { importsOf, srcFiles } from '../helpers/deps.js';

/**
 * S5.3b-1:`kw build --estimate`(real)入口的**传递闭包**依赖闸(CONTRACT §19.16)。
 * 类型层「拿不到工厂」不是能力隔离,所以对模块图做运行时 import 的传递闭包检查:
 * 入口 `cli/real-estimate.ts` 出发,闭包里不得出现传输 / 适配器实现 / 组合根 / 完整闸后装配 / 流水线,
 * 也不得出现任何网络、子进程、`node:fs` 驱动、`fetch(`、`process.env` 的使用点。纯 codec(`wire-*.ts`)与上界(`wire-bound.ts`)允许。
 * 类型专用 import(`import type` / `export type … from`)编译后被擦除,不算边。
 */
const BANNED_MODULES =
  /^(adapters\/(http-adapter|http-transport|transport|cli-runner|claude-cli|fake|registry|dispatch|cli-audit)|cli\/(compose|real-gate|eval-judge|status|main|mcp|bin|host)|model\/pipeline|pipeline\/pipeline|fs\/node-fs|fs\/recording-fs)\.ts$/;
const BANNED_BARE =
  /^(node:)?(fs|fs\/promises|net|http|https|http2|dns|dns\/promises|tls|dgram|child_process|worker_threads|cluster|vm)$/;
/** 闭包里允许出现的外部(非相对)模块:白名单,未列出的一律违规(其传递依赖不受检查,不放行)。 */
const ALLOWED_EXTERNAL: ReadonlySet<string> = new Set(['node:crypto']);
/**
 * 能力引用(按标识符出现,而不是调用形态:`const f = fetch`、`const { env } = process` 同样命中)与无法静态解析的加载。
 * 闭包内这些标识符零出现(注释已剥);出现即违规。
 */
const BANNED_USE = [
  /\bfetch\b/,
  /\bprocess\b/,
  /\bglobalThis\b/,
  /\bchild_process\b/,
  /\bXMLHttpRequest\b/,
  /\bWebSocket\b/,
  /\brequire\s*\(/,
  /\bimport\s*\(\s*[^'"\s]/,
  // 带第二参数的动态 import(`import('x', { with: … })`):`importsOf` 只认「字面量后直接闭括号」的形态,会漏记这条边
  /\bimport\s*\(\s*['"][^'"]*['"]\s*,/,
];

/** 块注释换成一个空格(不是空串):`import/* c *\/x from` 删成空串会粘成 `importx from`,这条边就漏了 */
const stripComments = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1');
/** 运行时 import:**先去注释**(否则 `// import type` 行会让类型擦除正则跨行吞掉下一行的真实 import),再擦除类型专用的 import / export-from,再取模块说明符。 */
function runtimeImportsOf(text: string): string[] {
  const noTypes = stripComments(text).replace(
    // 类型专用语句的「子句」只可能含标识符 / 空白 / 逗号 / 花括号 / 星号;含 `=` 的 `export type X = …` 不是 from 语句,不得被吞并
    /\b(?:import|export)\s+type\s+(?!from\b)[\w$\s,{}*]*?\bfrom\s*['"][^'"]+['"]/g,
    '',
  );
  return importsOf(noTypes);
}

type Closure = { modules: string[]; violations: string[] };
/** 纯函数(可对合成模块图驱动):从 `entry` 出发的运行时传递闭包与违规列表。 */
function closureOf(files: ReadonlyMap<string, string>, entry: string): Closure {
  const seen = new Set<string>();
  const violations: string[] = [];
  const stack = [entry];
  while (stack.length > 0) {
    const rel = stack.pop() as string;
    if (seen.has(rel)) continue;
    seen.add(rel);
    const text = files.get(rel);
    if (text === undefined) {
      violations.push(`${rel}: 模块不存在(无法解析)`);
      continue;
    }
    if (BANNED_MODULES.test(rel)) violations.push(`${rel}: 在闭包里`);
    const code = stripComments(text);
    for (const re of BANNED_USE) if (re.test(code)) violations.push(`${rel}: 使用 ${re.source}`);
    for (const spec of runtimeImportsOf(text)) {
      if (!spec.startsWith('.')) {
        if (BANNED_BARE.test(spec) || !ALLOWED_EXTERNAL.has(spec))
          violations.push(`${rel}: import ${spec}`);
        continue;
      }
      stack.push(posix.normalize(posix.join(posix.dirname(rel), spec)).replace(/\.js$/, '.ts'));
    }
  }
  return { modules: [...seen].sort(), violations };
}

const ENTRY = 'cli/real-estimate.ts';
const real = new Map(srcFiles().map((f) => [f.rel, f.text]));

describe('依赖闸:real 估算入口的传递闭包', () => {
  it('扫描不是空转:闭包含估算闸 / 只读 fs / 纯 codec 上界 / 估算器 / 封存层;且零违规', () => {
    const c = closureOf(real, ENTRY);
    for (const m of [
      'cli/real-estimate.ts',
      'realcorpus/estimate-gate.ts',
      'realcorpus/verified-corpus.ts',
      'fs/read-only.ts',
      'adapters/wire-bound.ts',
      'adapters/codecs.ts',
      'pipeline/estimate.ts',
    ])
      expect(c.modules, m).toContain(m);
    expect(c.violations).toEqual([]);
  });
  it('入口自己不 import CliHost 的运行时值、不引用 process / env 对象', () => {
    const t = stripComments(real.get(ENTRY) ?? '');
    expect(runtimeImportsOf(real.get(ENTRY) ?? '').filter((s) => /host\.js$/.test(s))).toEqual([]);
    expect(/\bprocess\b/.test(t)).toBe(false);
  });
});

describe('依赖闸检查器本身(负例:违规样本必须被发现;类型专用 import 不误报)', () => {
  const g = (o: Record<string, string>): Map<string, string> => new Map(Object.entries(o));
  it('经中间模块间接引到传输 / 适配器 / 组合根 -> 发现', () => {
    for (const bad of [
      '../adapters/http-adapter.js',
      '../adapters/http-transport.js',
      '../adapters/registry.js',
      '../cli/compose.js',
      '../model/pipeline.js',
    ]) {
      const m = g({
        'cli/a.ts': "import { x } from '../lib/mid.js';",
        'lib/mid.ts': `import { y } from '${bad}';`,
        [posix.normalize(posix.join('lib', bad)).replace(/\.js$/, '.ts')]: 'export const y = 1;',
      });
      expect(closureOf(m, 'cli/a.ts').violations.length, bad).toBeGreaterThan(0);
    }
  });
  it('node 网络 / 子进程 / fs 内置、fetch(、process.env 的使用点 -> 发现', () => {
    for (const body of [
      "import cp from 'node:child_process';",
      "import n from 'net';",
      "import fs from 'node:fs';",
      'export const f = () => fetch("x");',
      'export const e = process.env.X;',
    ])
      expect(
        closureOf(g({ 'cli/a.ts': body }), 'cli/a.ts').violations.length,
        body,
      ).toBeGreaterThan(0);
  });
  it('正向控制:`import type` 与 `export type … from` 擦除后不算边;注释里的示例不触发;无关内置 node:crypto 放行', () => {
    const m = g({
      'cli/a.ts': [
        "import type { H } from '../adapters/http-adapter.js';",
        "export type { H2 } from '../cli/compose.js';",
        '// 注释里提到 fetch( 与 process.env 不算',
        "import { createHash } from 'node:crypto';",
      ].join('\n'),
    });
    expect(closureOf(m, 'cli/a.ts').violations).toEqual([]);
  });
  it('`// import type` 注释行紧邻真实 import:真实 import 不被类型擦除吞掉(跨行吞并的回归);白名单外的外部包 -> 发现', () => {
    const m = g({
      'cli/a.ts': [
        "// import type { T } from './nothing.js';",
        "import { createHttpModelAdapter } from '../adapters/http-adapter.js';",
      ].join('\n'),
      'adapters/http-adapter.ts': 'export const createHttpModelAdapter = 1;',
    });
    expect(closureOf(m, 'cli/a.ts').violations.length).toBeGreaterThan(0);
    expect(
      closureOf(g({ 'cli/a.ts': "import x from 'left-pad';" }), 'cli/a.ts').violations.length,
    ).toBeGreaterThan(0);
  });
  it('`export type X = …` 不带分号、紧跟真实 import:不被类型擦除跨语句吞并;间接 fetch / process 引用、非字面量动态 import -> 发现', () => {
    const m = g({
      'cli/a.ts': [
        'export type Local = string',
        "import { createHttpModelAdapter } from '../adapters/http-adapter.js'",
      ].join('\n'),
      'adapters/http-adapter.ts': 'export const createHttpModelAdapter = 1;',
    });
    expect(closureOf(m, 'cli/a.ts').violations.length).toBeGreaterThan(0);
    for (const body of [
      'const f = fetch; export const g = f;',
      'const { env } = process; export const e = env;',
      'export const l = (n: string) => import(n);',
      "export const w = () => import('node:fs', {});",
      "export const w2 = () => import('./x.js', { with: { type: 'json' } });",
      "export const r = require('x');",
      'export const t = globalThis;',
    ])
      expect(
        closureOf(g({ 'cli/a.ts': body }), 'cli/a.ts').violations.length,
        body,
      ).toBeGreaterThan(0);
  });
  it("`import type from './x.js'`(默认绑定名恰为 type)是运行时边,不被当作类型导入擦除;真正的 `import type { T }` 仍不计边", () => {
    const m = g({
      'cli/a.ts': "import type from '../adapters/http-adapter.js';",
      'adapters/http-adapter.ts': 'export default 1;',
    });
    expect(closureOf(m, 'cli/a.ts').violations.length).toBeGreaterThan(0);
    const ok = g({ 'cli/a.ts': "import type { T } from '../adapters/http-adapter.js';" });
    expect(closureOf(ok, 'cli/a.ts').violations).toEqual([]);
  });
  it('token 之间夹块注释的真实 import(`import/* c */x from`)仍是运行时边 -> 发现', () => {
    const m = g({
      'cli/a.ts': "import/* c */driver from '../adapters/http-adapter.js';",
      'adapters/http-adapter.ts': 'export default 1;',
    });
    expect(closureOf(m, 'cli/a.ts').modules).toContain('adapters/http-adapter.ts');
    expect(closureOf(m, 'cli/a.ts').violations.length).toBeGreaterThan(0);
  });
  it('无法解析的相对 import(模块缺失)也报违规(fail-closed,不当作空闭包)', () => {
    expect(
      closureOf(g({ 'cli/a.ts': "import { x } from './nope.js';" }), 'cli/a.ts').violations.length,
    ).toBeGreaterThan(0);
  });
});

/**
 * S5.2c-2(CONTRACT §19.25):`kw eval-judge --estimate` 的窄入口 `cli/judge-estimate.ts` 同口径的传递闭包闸。
 * 它复用冻结对集读取(`cli/judge-pairs-load.ts`,不拖入组合根 `cli/eval-judge.ts`)与纯函数上界;闭包里同样不得有传输 / 适配器 / 组合根 / 网络 / env。
 */
describe('依赖闸:eval-judge 估算入口的传递闭包(M-SYNBATCH-JUDGE-EST-CLOSURE)', () => {
  const ENTRY_JUDGE = 'cli/judge-estimate.ts';
  it('扫描不是空转:闭包含对集读取 / 只读 fs / 纯 codec 上界 / 计划构造;且零违规', () => {
    const c = closureOf(real, ENTRY_JUDGE);
    for (const m of [
      'cli/judge-estimate.ts',
      'cli/judge-pairs-load.ts',
      'fs/read-only.ts',
      'adapters/wire-bound.ts',
      'adapters/codecs.ts',
      'realcorpus/synthetic-plan.ts',
      'model/judge.ts',
    ])
      expect(c.modules, m).toContain(m);
    expect(c.modules).not.toContain('cli/eval-judge.ts');
    expect(c.violations).toEqual([]);
  });
  it('入口不 import CliHost 的运行时值、不引用 process / env 对象', () => {
    const t = stripComments(real.get(ENTRY_JUDGE) ?? '');
    expect(
      runtimeImportsOf(real.get(ENTRY_JUDGE) ?? '').filter((s) => /host\.js$/.test(s)),
    ).toEqual([]);
    expect(/\bprocess\b/.test(t)).toBe(false);
    expect(/\benv\b/.test(t.replace(/endpoint_env|api_key_env/g, ''))).toBe(false);
  });
  it('负:若入口改为经组合根 `eval-judge` 取对集,闭包检查器发现违规', () => {
    const g = new Map([
      ['cli/judge-estimate.ts', "import { loadFrozenPairs } from './eval-judge.js';"],
      ['cli/eval-judge.ts', 'export const loadFrozenPairs = 1;'],
    ]);
    expect(closureOf(g, 'cli/judge-estimate.ts').violations.length).toBeGreaterThan(0);
  });
});

/**
 * S5.2b-2(§19.22):`kw eval --estimate`(real)入口 `cli/real-eval-estimate.ts` 的传递闭包同样零违规,
 * 且模块图里**没有**授权 / 预算 / 验收 / 质量 / 完整闸 / 落盘模块(类型层与运行时都拿不到它们)。
 */
describe('依赖闸:real eval 估算入口的传递闭包(M-EVALEST-ZERO-READ)', () => {
  const ENTRY_EVAL = 'cli/real-eval-estimate.ts';
  it('扫描不是空转:闭包含 eval 估算闸 / build 报告核对 / 题集投影 / 估算草案函数;且零违规', () => {
    const c = closureOf(real, ENTRY_EVAL);
    for (const m of [
      'cli/real-estimate.ts',
      'realcorpus/estimate-gate.ts',
      'realcorpus/eval-estimate-gate.ts',
      'realcorpus/build-report-check.ts',
      'realcorpus/run-plan.ts',
      'eval/estimate-input.ts',
      'eval/answer-estimate.ts',
      'eval/answer-prompt.ts',
      'eval/freeze.ts',
      'adapters/wire-bound.ts',
    ])
      expect(c.modules, m).toContain(m);
    expect(c.violations).toEqual([]);
  });
  it('闭包里没有授权 / 验收 / 预算 / 质量 / 完整闸 / 落盘模块(账本不读由 fs 录制用例钉住)', () => {
    const c = closureOf(real, ENTRY_EVAL);
    // MUTATION-ANCHOR: M-EVALEST-ZERO-READ(入口或闸 import 完整闸 / 授权 / 预算 / 账本 / 落盘模块 -> 此处红)
    const banned =
      /^(realcorpus\/(gate|records|bindings|budget|quality|eval-lock)|cli\/(estimate-report-out|eval-run|real-gate|compose))\.ts$/;
    expect(c.modules.filter((m) => banned.test(m))).toEqual([]);
  });
  it('入口自己不 import CliHost 的运行时值、不引用 process / env 对象;不引用落盘模块', () => {
    const text = real.get(ENTRY_EVAL) ?? '';
    expect(runtimeImportsOf(text).filter((s) => /host\.js$|estimate-report-out/.test(s))).toEqual(
      [],
    );
    expect(/\bprocess\b/.test(stripComments(text))).toBe(false);
  });
});

/**
 * S5.2c-1a(§19.24a):`verifyBatchBudget`(`cli/batch-budget-verify.ts`)的传递闭包同口径零违规——重算计划只用只读 fs / 冻结对集 / 纯上界;
 * 不含传输 / 适配器实现 / 组合根 / 网络 / env,也不含主账本实现(额度占用只经注入的端口)。
 */
describe('依赖闸:合成批预算核对的传递闭包(M-BATCHQUOTA-VERIFY-CLOSURE)', () => {
  const ENTRY_BATCH = 'cli/batch-budget-verify.ts';
  it('扫描不是空转:闭包含同源计划构造 / 对集读取 / 记录解析 / 位置校验;且零违规;不含账本实现与真语料闸', () => {
    const c = closureOf(real, ENTRY_BATCH);
    for (const m of [
      'cli/synthetic-plans.ts',
      'cli/judge-pairs-load.ts',
      'realcorpus/synthetic-records.ts',
      'realcorpus/synthetic-paths.ts',
      'realcorpus/locations.ts',
      'adapters/wire-bound.ts',
      'fs/read-only.ts',
    ])
      expect(c.modules, m).toContain(m);
    // MUTATION-ANCHOR: M-BATCHQUOTA-VERIFY-CLOSURE(核对模块引主账本实现 / 真语料闸 / 预算 / 组合根 -> 此处红)
    const banned =
      /^(budget\/(gate|ledger|answer-gate|answer-ledger)|realcorpus\/(gate|budget)|cli\/(eval-judge|compose|real-gate))\.ts$/;
    expect(c.modules.filter((m) => banned.test(m))).toEqual([]);
    expect(c.violations).toEqual([]);
  });
  it('入口不 import CliHost 的运行时值、不引用 process / env 对象', () => {
    const text = real.get(ENTRY_BATCH) ?? '';
    expect(runtimeImportsOf(text).filter((s) => /host\.js$/.test(s))).toEqual([]);
    expect(/\bprocess\b/.test(stripComments(text))).toBe(false);
  });
});
