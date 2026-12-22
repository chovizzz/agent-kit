import { posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { importsOf, srcFiles } from '../helpers/deps.js';

/**
 * 合成批额度端口的依赖闸(CONTRACT §19.25 / §19.24a / §19.26-ws,P23 / M-SYNBATCH-DENYALL):
 * - `realcorpus/batch-budget.ts`(类型 + 恒拒占位):`src/` 内只允许三个导入者——`batch-budget-port.ts`、`cli/batch-budget-verify.ts`
 *   与 `cli/synthetic-gate.ts`,**全部只引类型**(`BatchBudgetPort`);占位 `denyAllBatchBudgetPort` 在 `src/` 内零引用(换线后生产装配不再取它)。
 * - 真实现 `createBatchQuotaBudgetPort`(`realcorpus/batch-budget-port.ts`;核对模块只以**类型**方式引其请求类型)与账本只读视图 `createQuotaChargedView`
 *   (`budget/quota-view.ts`):`createBatchQuotaBudgetPort` 值导入者恰为 `cli/synthetic-gate.ts`(换线位置,§19.26-ws);视图 `createQuotaChargedView` 的值导入者恰为 `cli/synthetic-gate.ts` 与 `cli/real-gate.ts`(§19.26-wb)。
 * - `verifyBatchBudget`(`cli/batch-budget-verify.ts`):只被 `cli/synthetic-gate.ts` 引用;`cli/compose.ts` 另引其凭证品牌核对 `isBatchBudgetApproval`(不引 `verifyBatchBudget`)。
 * - `build_id` 构造只在 `budget/quota-id.ts`:`realBuildId` 除其自身外只在 `cli/synthetic-gate.ts`(W6:额度归属键)与 `cli/build-attempt.ts`(W9:build 真路径同一约定)出现;其模块只被 accounting / gate / synthetic-gate / build-attempt 引用。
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
const PROD_GATE = 'cli/real-gate.ts';
const BUILD_ATTEMPT = 'cli/build-attempt.ts';
/** 真语料发布(KW6 6r1,§20.13a 实现落细 3):按已核验的 start 额度身份与 run_id 重算同源 build_id。 */
const PUBLISH_REAL = 'remote/publish-real.ts';

describe('依赖闸:合成批额度端口 / 核对 / 视图的导入者只有换线位置', () => {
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
  it('占位模块有三个导入者(全部只引类型:端口 / 核对 / 受闸入口取 BatchBudgetPort 类型);`src/` 内没有任何模块引用 denyAllBatchBudgetPort(换线后生产装配不取占位)', () => {
    expect(importersOf(files, BATCH).sort()).toEqual([VERIFY, PORT, SYNTH_GATE].sort());
    // MUTATION-ANCHOR: M-WIRE-PROD-NO-DENYALL(synthetic-gate / 别的模块重新引用占位 -> 此处红;换回恒拒即退回换线前)
    expect(mentioning(files, 'denyAllBatchBudgetPort', BATCH)).toEqual([]);
    for (const rel of [VERIFY, PORT, SYNTH_GATE]) {
      const t = code(files.find((f) => f.rel === rel)?.text ?? '');
      expect(/import\s+(?!type\b)[^;]*from\s*['"][^'"]*batch-budget\.js['"]/.test(t), rel).toBe(
        false,
      );
    }
  });
  it('真实现:值导入者恰为 synthetic-gate;账本视图:值导入者恰为 synthetic-gate 与 real-gate(换线位置),名字只在该文件出现;核对模块只以类型方式引请求类型;核对函数只被 synthetic-gate 引用', () => {
    // MUTATION-ANCHOR: M-WIRE-PROD-QUOTA-IMPORTERS(别的 src 模块也引到真实现 / 视图,或 synthetic-gate 不再引用 -> 此处红)
    expect(importersOf(files, PORT).sort()).toEqual([VERIFY, SYNTH_GATE].sort());
    const v = code(files.find((f) => f.rel === VERIFY)?.text ?? '');
    expect(/import\s+(?!type\b)[^;]*from\s*['"][^'"]*batch-budget-port\.js['"]/.test(v)).toBe(
      false,
    );
    const g = code(files.find((f) => f.rel === SYNTH_GATE)?.text ?? '');
    expect(/import\s+(?!type\b)[^;]*from\s*['"][^'"]*batch-budget-port\.js['"]/.test(g)).toBe(true);
    expect(importersOf(files, VIEW).sort()).toEqual([PROD_GATE, SYNTH_GATE].sort());
    expect(/import\s+(?!type\b)[^;]*from\s*['"][^'"]*quota-view\.js['"]/.test(g)).toBe(true);
    for (const [target, name] of [
      [PORT, 'createBatchQuotaBudgetPort'],
      [VIEW, 'createQuotaChargedView'],
    ] as const)
      expect(mentioning(files, name, target).sort(), name).toEqual(
        name === 'createQuotaChargedView' ? [PROD_GATE, SYNTH_GATE].sort() : [SYNTH_GATE],
      );
    // 核对函数:引用者只有 synthetic-gate;compose 只引品牌核对(isBatchBudgetApproval),不提 verifyBatchBudget
    expect(importersOf(files, VERIFY).sort()).toEqual(['cli/compose.ts', SYNTH_GATE]);
    expect(mentioning(files, 'verifyBatchBudget', VERIFY)).toEqual([SYNTH_GATE]);
  });
  it('build_id 构造收口:realBuildId 只在 quota-id 模块、synthetic-gate、build-attempt(W9)与真语料发布(6r1);其模块只被 accounting / gate / synthetic-gate / build-attempt / publish-real 引用', () => {
    expect(mentioning(files, 'realBuildId', QID).sort()).toEqual(
      [BUILD_ATTEMPT, SYNTH_GATE, PUBLISH_REAL].sort(),
    );
    expect(importersOf(files, QID).sort()).toEqual(
      ['budget/accounting.ts', 'budget/gate.ts', BUILD_ATTEMPT, SYNTH_GATE, PUBLISH_REAL].sort(),
    );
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
