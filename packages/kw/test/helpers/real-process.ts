import { spawn } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { PKG_ROOT } from './deps.js';

type Spawn = typeof spawn;
const realSpawn = (): Spawn => {
  const f = (globalThis as Record<symbol, unknown>)[Symbol.for('kw.test.realSpawn')];
  if (typeof f !== 'function') throw new Error('real spawn unavailable');
  return f as Spawn;
};

/** 临时目录:KIT_TMP 优先,否则 os.tmpdir()。 */
export const tmpRoot = (prefix: string): string =>
  mkdtempSync(join(process.env['KIT_TMP'] ?? tmpdir(), prefix));

function listTs(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? listTs(p) : p.endsWith('.ts') ? [p] : [];
  });
}

/** 把 src/** 用 typescript.transpileModule 转成 ESM JS(说明符本就是 .js),供子进程 import;不含 yaml 依赖链。 */
export function transpileSrc(outDir: string): string {
  const src = join(PKG_ROOT, 'src');
  for (const f of listTs(src)) {
    const out = join(outDir, 'src', f.slice(src.length + 1).replace(/\.ts$/, '.js'));
    mkdirSync(dirname(out), { recursive: true });
    const r = ts.transpileModule(readFileSync(f, 'utf8'), {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2023,
        verbatimModuleSyntax: true,
      },
    });
    writeFileSync(out, r.outputText);
  }
  writeFileSync(join(outDir, 'package.json'), '{"type":"module"}');
  return join(outDir, 'src');
}

/** 子进程断网桩(与测试进程同一份实现);runNode 无条件带 `--import` 它,调用方不能选择不带。 */
export const OFFLINE_PRELOAD = join(PKG_ROOT, 'test', 'setup', 'offline-preload.mjs');

export function runNode(
  script: string,
  args: string[],
): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const c = realSpawn()(
      process.execPath,
      ['--import', pathToFileURL(OFFLINE_PRELOAD).href, script, ...args],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let out = '';
    let err = '';
    c.stdout?.on('data', (d: Buffer) => (out += d.toString()));
    c.stderr?.on('data', (d: Buffer) => (err += d.toString()));
    c.on('close', (code) => resolve({ code, out, err }));
  });
}
