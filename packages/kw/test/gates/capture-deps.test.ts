import { posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { importsOf, srcFiles } from '../helpers/deps.js';

/**
 * KW5 S5.5-c1:采集启动助手 / 启动方 / 监视适配器的依赖形状(CONTRACT §19.19):
 * - `adapters/` 不引 `leakscan/`(规则经注入的 `CaptureRootVerifier`,方向是 leakscan -> ports <- adapters);
 * - 助手 / 启动方 / 监视只引各自允许的内置模块与协议文件;`child_process` 只取 `spawn`(与 `ChildProcess` 类型),禁 `shell: true`。
 */
const files = srcFiles();
const byRel = (rel: string): string => files.find((f) => f.rel === rel)?.text ?? '';
const target = (rel: string, s: string): string =>
  posix.normalize(posix.join(posix.dirname(rel), s));

/** 违规:导入 `leakscan/` 下任何模块(相对路径先按导入者目录规范化)。 */
const leakscanImports = (rel: string, code: string): string[] =>
  importsOf(code)
    .filter((s) => s.startsWith('.') && /^leakscan(\/|$)/.test(target(rel, s)))
    .map((s) => `${rel}: ${s}`);

/** 违规:导入集合超出允许集(内置模块按原样,相对路径按规范化后的目标)。 */
const outsideAllowed = (rel: string, code: string, allowed: readonly string[]): string[] =>
  importsOf(code)
    .filter((s) => !allowed.includes(s.startsWith('.') ? target(rel, s) : s))
    .map((s) => `${rel}: ${s}`);

const cpNames = (code: string): string[] => {
  const ms = [...code.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]node:child_process['"]/g)];
  return ms.flatMap((m) =>
    (m[1] ?? '')
      .split(',')
      .map((x) => x.trim().replace(/^type\s+/, ''))
      .filter((x) => x.length > 0),
  );
};

/** child_process 的任何出现(静态 / 默认 / 命名空间 / 动态 / require / 再导出,含无 node: 前缀写法)的次数。 */
const cpMentions = (code: string): number =>
  [
    ...code
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
      .matchAll(/['"`](?:node:)?child_process['"`]/g),
  ].length;
/** 具名 `import { … } from 'node:child_process'` 语句数(cpNames 实际能解析的那一种)。 */
const cpNamedStatements = (code: string): number =>
  [...code.matchAll(/import\s*\{[^}]*\}\s*from\s*['"]node:child_process['"]/g)].length;
/** 计数一致:每一处提到 child_process 的地方都是 cpNames 解析得了的具名导入;否则名字清单有盲区。 */
const cpUnparsed = (code: string): number => cpMentions(code) - cpNamedStatements(code);

describe('依赖闸:采集适配器(KW5 S5.5-c1)', () => {
  it('adapters/ 全部文件都不引 leakscan/;ports/capture.ts 没有任何导入', () => {
    const ad = files.filter((f) => f.rel.startsWith('adapters/'));
    expect(ad.length).toBeGreaterThan(10);
    expect(ad.flatMap((f) => leakscanImports(f.rel, f.text))).toEqual([]);
    expect(importsOf(byRel('ports/capture.ts'))).toEqual([]);
  });
  it('负例:各种写法的 leakscan 导入都被发现;其他目录的导入不算', () => {
    const bad = (code: string): string[] => leakscanImports('adapters/capture-spawn.ts', code);
    expect(bad("import { x } from '../leakscan/types.js';")).toHaveLength(1);
    expect(bad("export * from '../leakscan/scan.js';")).toHaveLength(1);
    expect(bad("const m = await import('../leakscan/seal.js');")).toHaveLength(1);
    expect(bad("import { x } from './../leakscan/types.js';")).toHaveLength(1);
    expect(bad("import { x } from '../ports/capture.js';")).toEqual([]);
    expect(bad("import { x } from '../util/hash.js';")).toEqual([]);
  });

  it('助手 / 启动方 / 监视 / 协议:导入集合恰在允许集内', () => {
    const cases: Array<[string, string[]]> = [
      [
        'adapters/capture-helper.ts',
        ['node:child_process', 'node:fs', 'node:url', 'adapters/capture-protocol.js'],
      ],
      [
        'adapters/capture-spawn.ts',
        [
          'node:child_process',
          'node:crypto',
          'ports/fs.js',
          'ports/capture.js',
          'util/hash.js',
          'adapters/capture-protocol.js',
        ],
      ],
      ['adapters/fs-watch.ts', ['node:fs', 'ports/capture.js']],
      [
        'adapters/capture-probe.ts',
        ['node:fs', 'node:url', 'ports/capture.js', 'adapters/capture-protocol.js'],
      ],
      ['adapters/capture-protocol.ts', ['ports/capture.js']],
    ];
    for (const [rel, allowed] of cases) {
      expect(byRel(rel).length, rel).toBeGreaterThan(0);
      expect(outsideAllowed(rel, byRel(rel), allowed), rel).toEqual([]);
    }
  });
  it('负例:超出允许集(多引一个内置模块 / 引 leakscan / 引 cli)都被发现', () => {
    const allowed = ['node:fs', 'ports/capture.js'];
    expect(
      outsideAllowed('adapters/fs-watch.ts', "import x from 'node:os';", allowed),
    ).toHaveLength(1);
    expect(
      outsideAllowed('adapters/fs-watch.ts', "import x from '../leakscan/types.js';", allowed),
    ).toHaveLength(1);
    expect(
      outsideAllowed('adapters/fs-watch.ts', "import x from '../cli/bin.js';", allowed),
    ).toHaveLength(1);
    expect(outsideAllowed('adapters/fs-watch.ts', "import x from 'node:fs';", allowed)).toEqual([]);
  });

  it('child_process 只取 spawn(与 ChildProcess 类型);两个文件都固定 shell: false,不出现 shell: true', () => {
    for (const rel of ['adapters/capture-helper.ts', 'adapters/capture-spawn.ts']) {
      const code = byRel(rel);
      const names = cpNames(code);
      expect(names.length, rel).toBeGreaterThan(0);
      expect(cpMentions(code), rel).toBeGreaterThan(0);
      expect(cpUnparsed(code), rel).toBe(0);
      expect(
        names.every((n) => n === 'spawn' || n === 'ChildProcess'),
        rel,
      ).toBe(true);
      expect(/shell:\s*true/.test(code), rel).toBe(false);
      expect(/shell:\s*false/.test(code), rel).toBe(true);
    }
  });
  it('负例:cpNames 能发现 exec / fork / spawnSync 等其他名字', () => {
    expect(cpNames("import { spawn, execSync } from 'node:child_process';")).toEqual([
      'spawn',
      'execSync',
    ]);
    expect(cpNames("import { spawn, type ChildProcess } from 'node:child_process';")).toEqual([
      'spawn',
      'ChildProcess',
    ]);
    expect(cpNames("import { fork } from 'node:child_process';")).toEqual(['fork']);
  });

  it('负例:默认 / 命名空间 / 动态 / require / 无前缀 / 再导出写法让计数不一致(红);具名导入一致(绿)', () => {
    const ok = "import { spawn, type ChildProcess } from 'node:child_process';";
    expect(cpUnparsed(ok)).toBe(0);
    expect(cpUnparsed(`/** \`child_process\` 说明 */\n// 'node:child_process'\n${ok}`)).toBe(0);
    for (const code of [
      "import cp from 'node:child_process';",
      "import * as cp from 'node:child_process';",
      "const cp = await import('node:child_process');",
      "const cp = require('node:child_process');",
      "import { spawn } from 'child_process';",
      'const cp = await import(`node:child_process`);',
      "export { spawn } from 'node:child_process';",
      `${ok}\nconst x = await import('node:child_process');`,
      "import type { ChildProcess } from 'node:child_process';",
    ])
      expect(cpUnparsed(code), code).toBeGreaterThan(0);
  });

  it('助手只在自己是进程入口时运行(被 import 时无副作用);读 argv / env 只在这个文件', () => {
    const code = byRel('adapters/capture-helper.ts');
    expect(code).toMatch(/import\.meta\.url\s*===\s*pathToFileURL\(realpathSync\(entry\)\)\.href/);
    expect(code).toMatch(/if \(isEntry\(\)\) void main\(\);/);
  });
});
