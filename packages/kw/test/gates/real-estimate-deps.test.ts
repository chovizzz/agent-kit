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
const BANNED_USE = [
  /\bfetch\s*\(/,
  /\bprocess\.(env|argv)\b/,
  /\bchild_process\b/,
  /\bXMLHttpRequest\b/,
];

const stripComments = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
/** 运行时 import:先擦除整条类型专用的 import / export-from,再取模块说明符。 */
function runtimeImportsOf(text: string): string[] {
  const noTypes = text.replace(/\b(?:import|export)\s+type\b[^;]*?from\s*['"][^'"]+['"]/g, '');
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
        if (BANNED_BARE.test(spec)) violations.push(`${rel}: import ${spec}`);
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
  it('无法解析的相对 import(模块缺失)也报违规(fail-closed,不当作空闭包)', () => {
    expect(
      closureOf(g({ 'cli/a.ts': "import { x } from './nope.js';" }), 'cli/a.ts').violations.length,
    ).toBeGreaterThan(0);
  });
});
