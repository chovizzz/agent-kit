import { posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { importsOf, srcFiles } from '../helpers/deps.js';

/**
 * S5.2c-2(CONTRACT §19.25,P23 的依赖闸,M-SYNBATCH-DENYALL):`realcorpus/batch-budget.ts`(类型 + 恒拒占位)在 `src/` 内除其自身外
 * **零导入者**——本块没有任何调用者,也没有把它接进生产装配的路径;S5.2c-1 的真实现与接线要显式改本闸。
 */
const TARGET = 'realcorpus/batch-budget.ts';
const importers = (files: ReadonlyArray<{ rel: string; text: string }>): string[] =>
  files
    .filter((f) => f.rel !== TARGET)
    .filter((f) =>
      importsOf(f.text).some(
        (s) =>
          s.startsWith('.') &&
          posix.normalize(posix.join(posix.dirname(f.rel), s)).replace(/\.js$/, '.ts') === TARGET,
      ),
    )
    .map((f) => f.rel);

describe('依赖闸:batch-budget 占位无导入者', () => {
  it('扫描不是空转(模块存在、含恒拒占位名);src 内零导入者', () => {
    const files = srcFiles();
    const self = files.find((f) => f.rel === TARGET);
    expect(self?.text).toContain('denyAllBatchBudgetPort');
    expect(files.length).toBeGreaterThan(50);
    expect(importers(files)).toEqual([]);
  });
  it('负:任一 src 模块(含 type-only 以外的任何写法)引到它都会被发现', () => {
    const base = [{ rel: TARGET, text: 'export const x = 1;' }];
    for (const [rel, spec] of [
      ['cli/main.ts', '../realcorpus/batch-budget.js'],
      ['realcorpus/gate.ts', './batch-budget.js'],
      ['cli/x.ts', '../realcorpus/batch-budget.js'],
    ] as const)
      expect(importers([...base, { rel, text: `import { x } from '${spec}';` }]), rel).toEqual([
        rel,
      ]);
    expect(
      importers([...base, { rel: 'cli/y.ts', text: "import { z } from '../util/hash.js';" }]),
    ).toEqual([]);
  });
});
