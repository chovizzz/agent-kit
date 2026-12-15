import { posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { importsOf, srcFiles } from '../helpers/deps.js';

/** KW5 S5.1:corpus/ 只经端口取数(FsPort / ProcessRunner / GitObjects),不引驱动、不引 cli / adapters / 模型 / 预算 / 审批。 */
const ALLOWED_TARGETS = [/^corpus\//, /^ports\//, /^util\//, /^fs\/util\.js$/];
/** 相对说明符先按导入文件所在目录规范化成 src/ 下的目标,再检查目标层(`./../adapters/x.js` 与 `../adapters/x.js` 等价)。 */
const targetOf = (rel: string, spec: string): string =>
  posix.normalize(posix.join(posix.dirname(rel), spec));
const violations = (rel: string, code: string): string[] =>
  importsOf(code)
    .filter((s) => s !== 'node:crypto')
    // 非相对说明符(裸包 / node:)一律违规,不当作 src/ 内部路径
    .filter((s) => !(s.startsWith('.') && ALLOWED_TARGETS.some((re) => re.test(targetOf(rel, s)))))
    .map((s) => `${rel}: ${s}`);

describe('依赖闸:corpus/(KW5 S5.1)', () => {
  const files = srcFiles().filter((f) => f.rel.startsWith('corpus/'));
  it('扫描不是空转:S5.1 的模块都在,且零违规', () => {
    const names = files.map((f) => f.rel).sort();
    for (const n of [
      'export',
      'git-port',
      'git-process',
      'lock',
      'oid',
      'tree',
      'verify',
      'whitelist',
    ])
      expect(names, n).toContain(`corpus/${n}.ts`);
    expect(files.flatMap((f) => violations(f.rel, f.text))).toEqual([]);
  });
  it('只有 oid.ts 引 node:crypto;静态导入全落在允许层、源码里无 process.env / process.argv 点号写法(动态说明符 / 方括号写法不在本闸范围)', () => {
    const crypto = files.filter((f) => importsOf(f.text).includes('node:crypto')).map((f) => f.rel);
    expect(crypto).toEqual(['corpus/oid.ts']);
    for (const f of files) expect(/\bprocess\.(env|argv)\b/.test(f.text), f.rel).toBe(false);
  });
  it('负例:引 node:fs / child_process / adapters / cli / paths 实现 / budget 都被发现', () => {
    for (const s of [
      'node:fs',
      'node:child_process',
      '../adapters/cli-runner.js',
      '../cli/host.js',
      '../budget/gate.js',
      '../fs/node-fs.js',
      './../adapters/cli-runner.js',
      './../../node_modules/x.js',
      'ports/foo.js',
      'util/foo.js',
    ])
      expect(violations('corpus/x.ts', `import x from '${s}';`), s).toHaveLength(1);
    expect(violations('corpus/x.ts', "import type { FsPort } from '../ports/fs.js';")).toEqual([]);
  });
});
