import { posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { importsOf, srcFiles } from '../helpers/deps.js';

/**
 * KW5 S5.5-a:leakscan/ 只经窄端口(LeakFsPort)读文件;只许引 leakscan/ 自身、ports/、util/、paths/guard,
 * 内置模块只许 node:crypto(摘要)。不得引 cli/ model/ adapters/ budget/ scan/(旧扫描器行为不被复用也不被改)、fs/ 实现、node:fs、网络。
 */
const ALLOWED = [/^leakscan\//, /^ports\//, /^util\//, /^paths\/guard\.js$/];
const BUILTIN_OK = new Set(['node:crypto']);
const targetOf = (rel: string, spec: string): string =>
  posix.normalize(posix.join(posix.dirname(rel), spec));
const violations = (rel: string, code: string): string[] =>
  importsOf(code)
    .filter((s) =>
      s.startsWith('.') ? !ALLOWED.some((re) => re.test(targetOf(rel, s))) : !BUILTIN_OK.has(s),
    )
    .map((s) => `${rel}: ${s}`);

describe('依赖闸:leakscan/(KW5 S5.5-a)', () => {
  const files = srcFiles().filter((f) => f.rel.startsWith('leakscan/'));
  it('各模块都在,且零违规;不读 process.env / process.argv', () => {
    const names = files.map((f) => f.rel).sort();
    for (const n of [
      'automaton',
      'entries',
      'enumerate',
      'match',
      'rules',
      'scan',
      'types',
      'variants',
      'words',
    ])
      expect(names, n).toContain(`leakscan/${n}.ts`);
    expect(files.flatMap((f) => violations(f.rel, f.text))).toEqual([]);
    for (const f of files) expect(/\bprocess\.(env|argv)\b/.test(f.text), f.rel).toBe(false);
  });
  it('负:引 cli / model / adapters / budget / scan / fs 实现 / node:fs / 网络都被发现;引允许层放行', () => {
    for (const s of [
      '../cli/compose.js',
      '../model/pipeline.js',
      '../adapters/http-transport.js',
      '../budget/gate.js',
      '../scan/scanner.js',
      '../fs/node-fs.js',
      '../paths/other.js',
      'node:fs',
      'node:https',
      'node:child_process',
    ])
      expect(violations('leakscan/x.ts', `import x from '${s}';`), s).toHaveLength(1);
    for (const s of [
      '../ports/leak-fs.js',
      '../util/hash.js',
      '../paths/guard.js',
      './types.js',
      'node:crypto',
    ])
      expect(violations('leakscan/x.ts', `import x from '${s}';`), s).toEqual([]);
  });
});
