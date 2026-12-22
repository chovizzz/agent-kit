import { posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { importsOf, srcFiles } from '../helpers/deps.js';

/**
 * KW5 S5.2b-3(CONTRACT §19.23):registry/ 是登记库,只经 FsPort 与注入的核验函数;不引 cli / model / pipeline / adapters / budget / 扫描器实现;
 * 内置模块只许 node:crypto(临时名随机);不取时间(`started_at` 由调用方注入)、不读 process.env / process.argv。
 * 且**没有生产调用点**:registry/ 之外的 src 文件一律不引它(接线属 S5.4 前的真跑接线块)。
 */
const ALLOWED = [
  /^registry\//,
  /^ports\//,
  /^util\//,
  /^fs\/(util|publish-once)\.js$/,
  /^realcorpus\/facts\.js$/,
  /^leakscan\/records\.js$/,
];
// 接线放行名单(只增):leak-scan 外壳(写 scan 行,§19.26-wa2)与 attempt-wire(把能力变成管线守卫,§19.26-w4);
// KW6 6r1:真语料远端发布只读登记链与聚合(§20.13 第 5 条 ① / ⑥;只引读入口,不写)
const WIRED: ReadonlySet<string> = new Set([
  'cli/leak-scan.ts',
  'cli/attempt-wire.ts',
  'remote/publish-real.ts',
]);
const BUILTIN_OK = new Set(['node:crypto']);
const targetOf = (rel: string, spec: string): string =>
  posix.normalize(posix.join(posix.dirname(rel), spec));
const violations = (rel: string, code: string): string[] =>
  importsOf(code)
    .filter((s) =>
      s.startsWith('.') ? !ALLOWED.some((re) => re.test(targetOf(rel, s))) : !BUILTIN_OK.has(s),
    )
    .map((s) => `${rel}: ${s}`);
const stripComments = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1');

describe('依赖闸:registry/(KW5 S5.2b-3)', () => {
  const files = srcFiles().filter((f) => f.rel.startsWith('registry/'));
  it('扫描不是空转:各模块都在,且零违规;不取时间、不读 process', () => {
    const names = files.map((f) => f.rel).sort();
    for (const n of ['aggregate', 'attempt', 'flags', 'index', 'records', 'store'])
      expect(names, n).toContain(`registry/${n}.ts`);
    expect(files.flatMap((f) => violations(f.rel, f.text))).toEqual([]);
    const own = [...files, ...srcFiles().filter((f) => f.rel === 'fs/publish-once.ts')];
    expect(own.length).toBeGreaterThan(6);
    for (const f of own) {
      const code = stripComments(f.text);
      expect(/\bprocess\b|\bDate\b|\bperformance\b|\bsetTimeout\b/.test(code), f.rel).toBe(false);
    }
  });
  it('负:引 cli / model / pipeline / adapters / budget / 扫描器实现 / node:fs / 网络都被发现;引允许层放行', () => {
    for (const s of [
      '../cli/compose.js',
      '../model/pipeline.js',
      '../pipeline/pipeline.js',
      '../adapters/http-transport.js',
      '../budget/gate.js',
      '../leakscan/seal.js',
      '../fs/node-fs.js',
      'node:fs',
      'node:https',
    ])
      expect(violations('registry/x.ts', `import x from '${s}';`), s).toHaveLength(1);
    for (const s of [
      '../ports/fs.js',
      '../util/hash.js',
      '../fs/util.js',
      '../fs/publish-once.js',
      '../realcorpus/facts.js',
      '../leakscan/records.js',
      'node:crypto',
    ])
      expect(violations('registry/x.ts', `import x from '${s}';`), s).toEqual([]);
  });
  it('无生产调用点:registry/ 之外没有任何 src 文件引 registry/', () => {
    const outside = srcFiles().filter((f) => !f.rel.startsWith('registry/'));
    // 放行名单见 WIRED;其余文件仍零导入者
    const isWired = (rel: string): boolean => WIRED.has(rel);
    // MUTATION-ANCHOR: M-ATTEMPTREG-NO-WIRING(把登记库接进现有 CLI / 管线 -> 本断言红;接线属真跑接线块,另行放行)
    const hits = outside.filter((f) =>
      importsOf(f.text).some((s) => s.startsWith('.') && /^registry\//.test(targetOf(f.rel, s))),
    );
    expect(hits.map((f) => f.rel).filter((r) => !isWired(r))).toEqual([]);
    // 放行名单不是空转:两个放行文件确实在引(且只引读写入口,不引 store / 记录渲染的内部)
    expect(hits.map((f) => f.rel).sort()).toEqual([
      'cli/attempt-wire.ts',
      'cli/leak-scan.ts',
      'remote/publish-real.ts',
    ]);
    // 发布模块只读:不引写入口(attempt / store)
    const pr = outside.find((f) => f.rel === 'remote/publish-real.ts');
    expect(
      importsOf(pr?.text ?? '')
        .map((s) => targetOf('remote/publish-real.ts', s))
        .filter((t) => t.startsWith('registry/')),
    ).toEqual(['registry/index.js']);
    expect(pr?.text ?? '').not.toMatch(/\b(registerAttemptStart|recordResult|recordScan)\b/);
    // 负:名单外的 cli 文件引 registry/ 会被发现
    const probe = [{ rel: 'cli/main.ts', text: "import { x } from '../registry/attempt.js';" }];
    expect(
      probe
        .filter((f) => importsOf(f.text).some((s) => /^registry\//.test(targetOf(f.rel, s))))
        .map((f) => f.rel)
        .filter((r) => !isWired(r)),
    ).toEqual(['cli/main.ts']);
    expect(
      importsOf(`import x from '../registry/index.js';`).map((s) => targetOf('cli/x.ts', s)),
    ).toEqual(['registry/index.js']);
  });
});
