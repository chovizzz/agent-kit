/**
 * KW7 7a 发布入口 `bin/kw.mjs` 的 Node 版本闸(CONTRACT §21.5)。
 * - 行为:在进程内对入口源码求值,注入假的 `process` 与动态 import(不起子进程;真 Node 20 容器负例是 §21.9 C3);
 * - 静态:无静态 import、无顶层 await、不读 argv / 环境变量 / 文件;
 * - 同步:闸的下限与 package.json `engines.node` 的下限逐字相等。
 */
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PKG_ROOT } from '../helpers/deps.js';

const ENTRY = join(PKG_ROOT, 'bin', 'kw.mjs');
const SRC = readFileSync(ENTRY, 'utf8');
const LINE = 'E_NODE_UNSUPPORTED: kw requires Node.js >= 22\n';

type Run = { stderr: string[]; exitCode: number | undefined; imported: string[] };

/** 对入口源码求值:`process` 与 `import()` 都换成替身(动态 import 恰好一处,改写为调用替身)。 */
function runEntry(src: string, nodeVersion: string): Run {
  const body = src.replace(/^#!.*\n/, '');
  const parts = body.split('import(');
  expect(parts.length, '入口里动态 import 恰好一处').toBe(2);
  const r: Run = { stderr: [], exitCode: undefined, imported: [] };
  const proc = {
    versions: { node: nodeVersion },
    stderr: { write: (t: string) => void r.stderr.push(t) },
    set exitCode(c: number) {
      r.exitCode = c;
    },
    get argv(): never {
      throw new Error('entry read argv');
    },
    get env(): never {
      throw new Error('entry read env');
    },
  };
  const fn = new Function('process', '__import', parts.join('__import(')) as (
    p: unknown,
    i: (s: string) => Promise<void>,
  ) => void;
  fn(proc, (s) => {
    r.imported.push(s);
    return Promise.resolve();
  });
  return r;
}

/** 入口的静态违例(M-DIST-NODE-GUARD-FIRST)。 */
function entryStaticViolations(src: string): string[] {
  const code = src.replace(/^#!.*\n/, '').replace(/^\s*\/\/.*$/gm, '');
  const out: string[] = [];
  if (/^\s*import\s*[^\s(]/m.test(code) || /^\s*import\s*$/m.test(code)) out.push('static_import');
  if (/^\s*export\b/m.test(code)) out.push('export');
  if (/\brequire\s*\(/.test(code)) out.push('require');
  if (/\bawait\b/.test(code)) out.push('await');
  if (/process\.(argv|env)\b/.test(code)) out.push('argv_env');
  if (/\b(node:)?fs\b|writeFile|appendFile/.test(code)) out.push('fs');
  if ((code.match(/\bimport\(/g) ?? []).length !== 1) out.push('dynamic_import_count');
  return out;
}

/** `engines.node` 形如 `>=N` 的下限;其他形状返回 null(不猜)。 */
const enginesMin = (): number | null => {
  const pkg = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8')) as {
    engines?: { node?: string };
  };
  const m = /^>=(\d+)$/.exec(pkg.engines?.node ?? '');
  return m === null ? null : Number(m[1]);
};
const guardMin = (src: string): number | null => {
  const m = /^const MIN_NODE_MAJOR = (\d+);$/m.exec(src);
  return m === null ? null : Number(m[1]);
};

describe('M-DIST-NODE-GUARD:旧 Node 退出码 3、恰一行、不加载业务模块', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-NODE-GUARD
  it.each(['20.18.0', '21.7.3', '16.20.2', '0.0.0', 'garbage', ''])(
    'Node %s -> stderr 恰为一行 E_NODE_UNSUPPORTED,退出码 3,零 import',
    (v) => {
      expect(runEntry(SRC, v)).toEqual({ stderr: [LINE], exitCode: 3, imported: [] });
    },
  );
  it.each(['22.0.0', '22.11.0', '24.1.0', '100.0.0'])(
    'Node %s -> 动态加载 ../dist/cli/bin.js,无输出,不设退出码',
    (v) => {
      expect(runEntry(SRC, v)).toEqual({
        stderr: [],
        exitCode: undefined,
        imported: ['../dist/cli/bin.js'],
      });
    },
  );
  it('入口文件在仓库里可执行(npm pack 另会给 bin 加执行位;tgz 里恰 0755 由打包门禁核)', () => {
    expect(statSync(ENTRY).mode & 0o111).not.toBe(0);
    expect(SRC.startsWith('#!/usr/bin/env node\n')).toBe(true);
  });
});

describe('M-DIST-NODE-GUARD-FIRST:入口无静态 import,只用旧 Node 能解析的语法', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-NODE-GUARD-FIRST
  it('真实入口零违例', () => {
    expect(entryStaticViolations(SRC)).toEqual([]);
  });
  it('负例:加一条静态 import / 顶层 await / 读 argv / 多一处动态 import 各判红', () => {
    const withLine = (l: string): string =>
      SRC.replace('\nconst MIN_NODE_MAJOR', `\n${l}\nconst MIN_NODE_MAJOR`);
    expect(entryStaticViolations(withLine("import { x } from '../dist/cli/bin.js';"))).toContain(
      'static_import',
    );
    expect(entryStaticViolations(withLine("import 'node:fs';"))).toContain('static_import');
    expect(entryStaticViolations(withLine('await Promise.resolve();'))).toContain('await');
    expect(entryStaticViolations(withLine('const a = process.argv;'))).toContain('argv_env');
    expect(entryStaticViolations(withLine("import('./x.js');"))).toContain('dynamic_import_count');
  });
});

describe('M-DIST-NODE-ENGINES-SYNC:闸下限 = engines 下限', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-NODE-ENGINES-SYNC
  it('入口常量与 engines.node 的下限逐字相等,且错误行里的数字就是该常量', () => {
    const e = enginesMin();
    expect(e).toBe(22);
    expect(guardMin(SRC)).toBe(e);
    expect(LINE).toBe(`E_NODE_UNSUPPORTED: kw requires Node.js >= ${String(e)}\n`);
  });
  it('负例:常量改 20 而 engines 仍 >=22 -> 不等', () => {
    const mutated = SRC.replace('const MIN_NODE_MAJOR = 22;', 'const MIN_NODE_MAJOR = 20;');
    expect(mutated).not.toBe(SRC);
    expect(guardMin(mutated)).not.toBe(enginesMin());
  });
});
