import { posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { importsOf, srcFiles } from '../helpers/deps.js';

/**
 * 合成批额度端口的依赖闸(CONTRACT §19.25 / §19.24a,P23 / M-SYNBATCH-DENYALL / M-BATCHQUOTA-PROD-NOT-WIRED):
 * - `realcorpus/batch-budget.ts`(类型 + 恒拒占位):`src/` 内只允许三个导入者——`batch-budget-port.ts`(真实现,只引类型)、`cli/batch-budget-verify.ts`
 *   (`verifyBatchBudget`,只引类型)与 `cli/synthetic-gate.ts`(KW5 W6:生产装配取值 `denyAllBatchBudgetPort`,**唯一**引用占位的模块,换线位置)。
 * - 真实现 `createBatchQuotaBudgetPort`(`realcorpus/batch-budget-port.ts`;只被核对模块以**类型**方式引用其请求类型)与账本只读视图 `createQuotaChargedView`
 *   (`budget/quota-view.ts`):名字在 `src/` 内零引用、零运行时导入者(换线提交才允许放行并改本闸)。
 * - `verifyBatchBudget`(`cli/batch-budget-verify.ts`):只被 `cli/synthetic-gate.ts` 引用;`cli/compose.ts` 另引其凭证品牌核对 `isBatchBudgetApproval`(不引 `verifyBatchBudget`)。
 * - `build_id` 构造只在 `budget/quota-id.ts`:`realBuildId` 除其自身外只在 `cli/synthetic-gate.ts` 出现(W6:额度归属键);其模块只被 accounting / gate / synthetic-gate 引用。
 */
const importersOf = (
  files: ReadonlyArray<{ rel: string; text: string }>,
  target: string,
): string[] =>
  files
    .filter((f) => f.rel !== target)
    .filter((f) =>
      importsOf(f.text).some(
        (s) =>
          s.startsWith('.') &&
          posix.normalize(posix.join(posix.dirname(f.rel), s)).replace(/\.js$/, '.ts') === target,
      ),
    )
    .map((f) => f.rel);
/** 注释里的提及不算(只看代码):块注释换成空格,行注释去掉。 */
const code = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1');
const mentioning = (
  files: ReadonlyArray<{ rel: string; text: string }>,
  name: string,
  except: string,
): string[] =>
  files.filter((f) => f.rel !== except && code(f.text).includes(name)).map((f) => f.rel);

const BATCH = 'realcorpus/batch-budget.ts';
const PORT = 'realcorpus/batch-budget-port.ts';
const VERIFY = 'cli/batch-budget-verify.ts';
const VIEW = 'budget/quota-view.ts';
const QID = 'budget/quota-id.ts';
const SYNTH_GATE = 'cli/synthetic-gate.ts';

describe('依赖闸:合成批额度端口 / 核对 / 视图无生产导入者', () => {
  const files = srcFiles();
  it('扫描不是空转:各模块存在、含各自的导出名', () => {
    const text = (rel: string): string | undefined => files.find((f) => f.rel === rel)?.text;
    expect(text(BATCH)).toContain('denyAllBatchBudgetPort');
    expect(text(PORT)).toContain('createBatchQuotaBudgetPort');
    expect(text(VERIFY)).toContain('verifyBatchBudget');
    expect(text(VIEW)).toContain('createQuotaChargedView');
    expect(text(QID)).toContain('realBuildId');
    expect(files.length).toBeGreaterThan(50);
  });
  it('占位模块有三个导入者(两个只引类型),只有 cli/synthetic-gate.ts 引用 denyAllBatchBudgetPort(生产装配取值)', () => {
    expect(importersOf(files, BATCH).sort()).toEqual([VERIFY, PORT, SYNTH_GATE].sort());
    // MUTATION-ANCHOR: M-WIRE-PROD-DENYALL-ONLY(别的模块也引用占位 / synthetic-gate 不引占位 -> 此处红;换线只许改 synthetic-gate 的两个生产取值函数)
    expect(mentioning(files, 'denyAllBatchBudgetPort', BATCH)).toEqual([SYNTH_GATE]);
    for (const rel of [VERIFY, PORT]) {
      const t = code(files.find((f) => f.rel === rel)?.text ?? '');
      expect(/import\s+(?!type\b)[^;]*from\s*['"][^'"]*batch-budget\.js['"]/.test(t), rel).toBe(
        false,
      );
    }
  });
  it('真实现 / 账本视图:名字零引用、无运行时导入者;核对函数只被 synthetic-gate 引用(核对模块只以类型方式引请求类型)', () => {
    // MUTATION-ANCHOR: M-BATCHQUOTA-PROD-NOT-WIRED(把真实现 / 核对 / 视图接进任一 src 模块 -> 此处红)
    expect(importersOf(files, PORT)).toEqual([VERIFY]);
    const v = code(files.find((f) => f.rel === VERIFY)?.text ?? '');
    expect(/import\s+(?!type\b)[^;]*from\s*['"][^'"]*batch-budget-port\.js['"]/.test(v)).toBe(
      false,
    );
    for (const [target, name] of [
      [PORT, 'createBatchQuotaBudgetPort'],
      [VIEW, 'createQuotaChargedView'],
    ] as const) {
      if (target !== PORT) expect(importersOf(files, target), target).toEqual([]);
      expect(mentioning(files, name, target), name).toEqual([]);
    }
    // 核对函数:引用者只有 synthetic-gate;compose 只引品牌核对(isBatchBudgetApproval),不提 verifyBatchBudget
    expect(importersOf(files, VERIFY).sort()).toEqual(['cli/compose.ts', SYNTH_GATE]);
    expect(mentioning(files, 'verifyBatchBudget', VERIFY)).toEqual([SYNTH_GATE]);
  });
  it('build_id 构造收口:realBuildId 只在 quota-id 模块与 synthetic-gate;其模块只被 accounting / gate / synthetic-gate 引用', () => {
    expect(mentioning(files, 'realBuildId', QID)).toEqual([SYNTH_GATE]);
    expect(importersOf(files, QID).sort()).toEqual([
      'budget/accounting.ts',
      'budget/gate.ts',
      SYNTH_GATE,
    ]);
  });
  it('负:任一 src 模块引到受钉模块都会被发现;无关引用不误报', () => {
    const base = [
      { rel: BATCH, text: 'export const x = 1;' },
      { rel: PORT, text: 'export const y = 1;' },
    ];
    for (const [rel, spec, target] of [
      ['cli/main.ts', '../realcorpus/batch-budget.js', BATCH],
      ['realcorpus/gate.ts', './batch-budget-port.js', PORT],
      ['cli/x.ts', '../realcorpus/batch-budget-port.js', PORT],
    ] as const)
      expect(importersOf([...base, { rel, text: `import { x } from '${spec}';` }], target)).toEqual(
        [rel],
      );
    expect(
      importersOf(
        [...base, { rel: 'cli/y.ts', text: "import { z } from '../util/hash.js';" }],
        PORT,
      ),
    ).toEqual([]);
    expect(
      mentioning(
        [{ rel: 'cli/z.ts', text: 'const a = denyAllBatchBudgetPort;' }],
        'denyAllBatchBudgetPort',
        BATCH,
      ),
    ).toEqual(['cli/z.ts']);
  });
});
