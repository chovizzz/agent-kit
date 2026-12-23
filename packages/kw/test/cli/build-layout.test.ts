import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import ts from 'typescript';
import { afterAll, describe, expect, it } from 'vitest';
import { NodeFs } from '../../src/fs/node-fs.js';
import { findToolRepoRoot } from '../../src/paths/guard.js';
import { PKG_ROOT, REPO_ROOT } from '../helpers/deps.js';
import { tmpRoot } from '../helpers/real-process.js';

/**
 * CONTRACT §19.26-wa1:`kw` 可运行构建(`pnpm --filter @chovizzz/kw run build` -> `packages/kw/dist`)的产物布局。
 * 构建只是把 `src` 逐文件转成 ESM JS(说明符本就是 `.js`),**不改运行语义**;这里钉住 `cli/bin.ts` 靠相对布局算路径的那几处:
 * `pkgRoot` = 入口上两级;`capture-helper` / `capture-probe` 在入口旁的 `adapters/`;夹具根 `examples/synthetic`;产物不含 test。
 * 本用例用与 `build` 脚本同一份 `tsconfig.build.json` 把产物发到临时目录(不写包内 `dist`)。
 */
const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const pkg = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8')) as {
  bin?: Record<string, string>;
  scripts?: Record<string, string>;
};
const files = (d: string): string[] =>
  readdirSync(d).flatMap((n) => {
    const p = join(d, n);
    return statSync(p).isDirectory() ? files(p) : [p];
  });

const ENTRY = 'dist/cli/bin.js';

describe('kw 可运行构建', () => {
  it('package.json:bin 恰为发布入口 bin/kw.mjs(版本闸后动态加载 dist/cli/bin.js,CONTRACT §21.5;发布面见 test/isolation);build 脚本用 tsconfig.build.json', () => {
    expect(pkg.bin).toEqual({ kw: 'bin/kw.mjs' });
    expect(pkg.scripts?.['build']).toBe('rm -rf dist && tsc -p tsconfig.build.json');
  });

  it('入口相对布局:pkgRoot = 包根,夹具根存在,工具仓库根解析到本仓库(不因产物位置漂移)', async () => {
    // 运行入口固定为 dist/cli/bin.js(运行手册用 `node <包根>/dist/cli/bin.js`)
    const entry = resolve(PKG_ROOT, ENTRY);
    const pkgRoot = join(dirname(entry), '..', '..');
    expect(resolve(pkgRoot)).toBe(PKG_ROOT);
    expect(existsSync(join(pkgRoot, 'examples', 'synthetic'))).toBe(true);
    expect(await findToolRepoRoot(new NodeFs(), pkgRoot)).toBe(REPO_ROOT);
  });

  it('产物:入口带 shebang、旁有 capture-helper / capture-probe、相对导入全部可解析、不含 test', () => {
    const out = join(tmpRoot('kw-build-'), 'dist');
    roots.push(dirname(out));
    mkdirSync(out, { recursive: true });
    const cfgPath = join(PKG_ROOT, 'tsconfig.build.json');
    const parsed = ts.getParsedCommandLineOfConfigFile(
      cfgPath,
      // 只核产物布局:跳过类型检查(类型检查归 `typecheck`;它不改产物,却占本用例绝大部分 CPU)
      { outDir: out, noCheck: true },
      {
        ...ts.sys,
        onUnRecoverableConfigFileDiagnostic: (d) => {
          throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n'));
        },
      },
    );
    expect(parsed).toBeDefined();
    expect(parsed?.errors).toEqual([]);
    const program = ts.createProgram({
      rootNames: parsed?.fileNames ?? [],
      options: parsed?.options ?? {},
    });
    const res = program.emit();
    expect(res.emitSkipped).toBe(false);

    const bin = join(out, 'cli', 'bin.js');
    expect(readFileSync(bin, 'utf8').startsWith('#!/usr/bin/env node\n')).toBe(true);
    for (const n of ['capture-helper.js', 'capture-probe.js'])
      expect(existsSync(join(dirname(bin), '..', 'adapters', n)), n).toBe(true);
    const all = files(out);
    expect(all.some((f) => f.includes('/test/'))).toBe(false);
    expect(all.every((f) => f.endsWith('.js'))).toBe(true);
    // 相对说明符保持 `.js` 且都落在产物里
    const missing: string[] = [];
    for (const f of all) {
      const text = readFileSync(f, 'utf8');
      for (const m of text.matchAll(/\bfrom\s*['"](\.[^'"]+)['"]/g)) {
        const spec = m[1] as string;
        if (!spec.endsWith('.js') || !existsSync(resolve(dirname(f), spec)))
          missing.push(`${f}: ${spec}`);
      }
    }
    expect(missing).toEqual([]);
  }, 120_000);
});
