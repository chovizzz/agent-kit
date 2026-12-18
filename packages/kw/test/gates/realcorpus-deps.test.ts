import { posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { importsOf, srcFiles } from '../helpers/deps.js';

/**
 * KW5 S5.2:realcorpus/ 是闸的编排层,只经端口取数,**没有传输 / 适配器 / 预算实现 / 模型 / cli**(闸在构造它们之前,零连接);
 * 带外摘要与环境由调用方传入,本目录不读 process.env / process.argv。
 */
const ALLOWED_TARGETS = [
  /^realcorpus\//,
  /^ports\//,
  /^util\//,
  /^corpus\/(lock|verify|whitelist)\.js$/,
  /^fs\/util\.js$/,
  /^paths\/guard\.js$/,
  /^scan\/scanner\.js$/,
  /^approval\/check\.js$/,
  /^source\/glob\.js$/,
  /^eval\/(freeze|judge-quality|judge-pairs|estimate-input)\.js$/,
  /^config\/(types|real-corpus)\.js$/,
];
const targetOf = (rel: string, spec: string): string =>
  posix.normalize(posix.join(posix.dirname(rel), spec));
const violations = (rel: string, code: string): string[] =>
  importsOf(code)
    .filter((s) => !(s.startsWith('.') && ALLOWED_TARGETS.some((re) => re.test(targetOf(rel, s)))))
    .map((s) => `${rel}: ${s}`);

describe('依赖闸:realcorpus/(KW5 S5.2)', () => {
  const files = srcFiles().filter((f) => f.rel.startsWith('realcorpus/'));
  it('扫描不是空转:各步模块都在,且零违规;不读 process.env / process.argv;无 node: 内置模块', () => {
    const names = files.map((f) => f.rel).sort();
    for (const n of [
      'approvals',
      'bindings',
      'budget',
      'build-report-check',
      'eval-estimate-gate',
      'eval-lock',
      'facts',
      'gate',
      'locations',
      'pins',
      'quality',
      'records',
      'scan',
      'verified-corpus',
    ])
      expect(names, n).toContain(`realcorpus/${n}.ts`);
    expect(files.flatMap((f) => violations(f.rel, f.text))).toEqual([]);
    for (const f of files) expect(/\bprocess\.(env|argv)\b/.test(f.text), f.rel).toBe(false);
  });
  it('负:引 adapters / cli / budget 实现 / model / pipeline / publish / node:fs / 网络模块都被发现;引允许层放行', () => {
    for (const s of [
      '../adapters/http-transport.js',
      '../cli/compose.js',
      '../budget/gate.js',
      '../model/pipeline.js',
      '../pipeline/pipeline.js',
      '../publish/publisher.js',
      '../fs/node-fs.js',
      '../corpus/export.js',
      '../eval/harness.js',
      'node:fs',
      'node:https',
      'node:crypto',
    ])
      expect(violations('realcorpus/x.ts', `import x from '${s}';`), s).toHaveLength(1);
    for (const s of [
      '../ports/fs.js',
      '../util/hash.js',
      '../corpus/lock.js',
      '../eval/freeze.js',
      '../eval/estimate-input.js',
    ])
      expect(violations('realcorpus/x.ts', `import x from '${s}';`), s).toEqual([]);
  });
});
