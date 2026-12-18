import { describe, expect, it } from 'vitest';
import { importsOf, srcFiles, violationsOf } from '../helpers/deps.js';

/** KW3:mcp/ 是纯协议与校验逻辑,零运行时依赖;只可相对引用 mcp / ports / util / render/types / publish/types。 */
const STDIO_RE = /\bprocess\.(stdin|stdout)\b/;
/** 启动助手是独立进程的组合根(stdin = 控制管道,stdout = 报告行);放行恰好这两个路径,不用通配。 */
const STDIO_ROOTS: ReadonlySet<string> = new Set(['cli/bin.ts', 'adapters/capture-helper.ts']);
const stdioStrays = (files: ReadonlyArray<{ rel: string; text: string }>): string[] =>
  files.filter((f) => STDIO_RE.test(f.text) && !STDIO_ROOTS.has(f.rel)).map((f) => f.rel);
const bad = (rel: string, code: string): string[] => violationsOf(rel, importsOf(code));

describe('依赖闸:mcp/', () => {
  it('src/mcp/ 真实文件零违规,且扫描不是空转(文件存在、确有 import)', () => {
    const files = srcFiles().filter((f) => f.rel.startsWith('mcp/'));
    expect(files.map((f) => f.rel).sort()).toEqual([
      'mcp/boundary.ts',
      'mcp/ids.ts',
      'mcp/limits.ts',
      'mcp/server.ts',
      'mcp/stdio.ts',
      'mcp/tools.ts',
    ]);
    expect(files.some((f) => importsOf(f.text).length > 0)).toBe(true);
    expect(files.flatMap((f) => violationsOf(f.rel, importsOf(f.text)))).toEqual([]);
  });

  it('允许:mcp 自身、ports、util、render/types、publish/types', () => {
    for (const s of [
      './ids.js',
      '../ports/errors.js',
      '../util/hash.js',
      '../render/types.js',
      '../publish/types.js',
    ])
      expect(bad('mcp/tools.ts', `import x from '${s}';`), s).toEqual([]);
  });

  it('负:node: 内置模块与任何包说明符一律红', () => {
    for (const s of [
      'node:fs',
      'node:http',
      'node:readline',
      'node:process',
      'node:crypto',
      'yaml',
      'fast-check',
    ])
      expect(bad('mcp/server.ts', `import x from '${s}';`).length, s).toBeGreaterThan(0);
  });

  it('负:引 fs / adapters / budget / approval / config / cli / pipeline / publish 实现 / 渲染实现仍红', () => {
    for (const s of [
      '../fs/node-fs.js',
      '../adapters/http-adapter.js',
      '../budget/gate.js',
      '../approval/gate.js',
      '../config/validate.js',
      '../cli/compose.js',
      '../pipeline/pipeline.js',
      '../publish/reader.js',
      '../publish/layout.js',
      '../render/renderer.js',
      '../evidence/verifier.js',
    ])
      expect(bad('mcp/tools.ts', `import x from '${s}';`), s).toHaveLength(1);
  });

  it('负:相对说明符先按导入者目录规范化再判(绕写同样红)', () => {
    for (const s of [
      './../fs/node-fs.js',
      '../mcp/../fs/node-fs.js',
      '../ports/../adapters/fake.js',
      '../util/../publish/reader.js',
    ])
      expect(bad('mcp/tools.ts', `import x from '${s}';`), s).toHaveLength(1);
    expect(bad('mcp/tools.ts', "import x from '../mcp/../util/hash.js';")).toEqual([]);
  });

  it('process.stdin / process.stdout 只出现在两个组合根:cli/bin.ts 与独立进程入口 adapters/capture-helper.ts(精确匹配)', () => {
    const hits = srcFiles()
      .filter((f) => STDIO_RE.test(f.text))
      .map((f) => f.rel)
      .sort();
    expect(hits).toEqual([...STDIO_ROOTS].sort());
    expect(stdioStrays(srcFiles())).toEqual([]);
  });

  it('负:其他 adapters 文件(含同目录相邻名 / 后缀名)用 process.stdin / stdout 仍红;放行只对精确路径', () => {
    const f = (rel: string, text: string) => ({ rel, text });
    const use = 'process.stdout.write(x);';
    for (const rel of [
      'adapters/capture-spawn.ts',
      'adapters/capture-helper.js',
      'adapters/capture-helper.ts.bak',
      'adapters/x/capture-helper.ts',
      'capture-helper.ts',
      'adapters/cli-runner.ts',
      'cli/bin2.ts',
    ])
      expect(stdioStrays([f(rel, use)]), rel).toEqual([rel]);
    expect(stdioStrays([f('adapters/capture-helper.ts', 'process.stdin.on(1);' + use)])).toEqual(
      [],
    );
    expect(stdioStrays([f('cli/bin.ts', use)])).toEqual([]);
  });
});
