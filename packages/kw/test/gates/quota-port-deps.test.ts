import { posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { importsOf, srcFiles } from '../helpers/deps.js';

/**
 * 真语料额度端口的依赖闸(CONTRACT §19.24b 第 9 条,M-QUOTA-PROD-NOT-WIRED):**生产不换线**。
 * - `createQuotaBudgetPort`(`realcorpus/budget-port.ts`)与 `createRealPlanRecomputer`(`cli/real-plan.ts`):`src/` 内零导入者、名字零引用;
 * - 答题账本只读聚合(`budget/answer-daily.ts`):唯一导入者是主账本闸 `budget/gate.ts`,且只以**类型**引用(`AnswerDailyReader`);
 *   三个构造函数(`createAnswerDailyReader` / `createAnswerQuotaChargedView` / `createFileAnswerLedgerDir`)在 `src/` 内零引用;
 * - 生产接线 `cli/real-gate.ts` 仍写死 `denyAllBudgetPort`,不传 `planOf`,不出现上面任何名字。
 * 换线(S5.6 前、owner 确认预算数值后的单独提交)才允许放行并同步改本闸。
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

const PORT = 'realcorpus/budget-port.ts';
const PLAN = 'cli/real-plan.ts';
const DAILY = 'budget/answer-daily.ts';
const GATE = 'budget/gate.ts';
const PROD = 'cli/real-gate.ts';

describe('依赖闸:真语料额度端口 / 计划重算 / 答题聚合无生产导入者', () => {
  const files = srcFiles();
  const text = (rel: string): string => files.find((f) => f.rel === rel)?.text ?? '';
  it('扫描不是空转:各模块存在、含各自的导出名', () => {
    expect(text(PORT)).toContain('createQuotaBudgetPort');
    expect(text(PLAN)).toContain('createRealPlanRecomputer');
    expect(text(DAILY)).toContain('createAnswerDailyReader');
    expect(text(DAILY)).toContain('createFileAnswerLedgerDir');
    expect(text(PROD)).toContain('productionRealBudgetPort');
    expect(files.length).toBeGreaterThan(50);
  });

  it('额度端口 / 计划重算:src 内零导入者,名字零引用', () => {
    // MUTATION-ANCHOR: M-QUOTA-PROD-NOT-WIRED(把额度端口 / 计划重算接进任一 src 模块 -> 此处红)
    for (const [target, name] of [
      [PORT, 'createQuotaBudgetPort'],
      [PLAN, 'createRealPlanRecomputer'],
    ] as const) {
      expect(importersOf(files, target), target).toEqual([]);
      expect(mentioning(files, name, target), name).toEqual([]);
    }
  });

  it('答题聚合:唯一导入者是主账本闸且只以类型引用;三个构造函数零引用', () => {
    expect(importersOf(files, DAILY)).toEqual([GATE]);
    const g = code(text(GATE));
    expect(/import\s+(?!type\b)[^;]*from\s*['"][^'"]*answer-daily\.js['"]/.test(g)).toBe(false);
    expect(/import\s+type\s+[^;]*from\s*['"][^'"]*answer-daily\.js['"]/.test(g)).toBe(true);
    for (const name of [
      'createAnswerDailyReader',
      'createAnswerQuotaChargedView',
      'createFileAnswerLedgerDir',
    ])
      expect(mentioning(files, name, DAILY), name).toEqual([]);
  });

  it('生产接线不变:real-gate 仍是恒拒端口,不传 planOf,不出现换线所需的任何名字', () => {
    const p = code(text(PROD));
    expect(p).toContain('productionRealBudgetPort: BudgetPort = denyAllBudgetPort');
    for (const name of [
      'planOf',
      'createQuotaBudgetPort',
      'createRealPlanRecomputer',
      'budget-port',
      'real-plan',
      'answer-daily',
    ])
      expect(p.includes(name), name).toBe(false);
  });

  it('负:任一 src 模块引到受钉模块都会被发现;无关引用不误报', () => {
    const base = [
      { rel: PORT, text: 'export const x = 1;' },
      { rel: DAILY, text: 'export const y = 1;' },
    ];
    for (const [rel, spec, target] of [
      ['cli/real-gate.ts', '../realcorpus/budget-port.js', PORT],
      ['cli/main.ts', '../budget/answer-daily.js', DAILY],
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
        [{ rel: 'cli/z.ts', text: 'const a = createQuotaBudgetPort;' }],
        'createQuotaBudgetPort',
        PORT,
      ),
    ).toEqual(['cli/z.ts']);
  });
});
