import { posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { importsOf, srcFiles } from '../helpers/deps.js';

/**
 * 真语料额度端口的依赖闸(CONTRACT §19.24b 第 9 条;build 换线 §19.26-wb):
 * - `createQuotaBudgetPort`(`realcorpus/budget-port.ts`)与 `createRealPlanRecomputer`(`cli/real-plan.ts`):`src/` 内值导入者恰为 `cli/real-gate.ts`(build 的换线位置)与 `cli/real-eval-budget.ts`(eval 的额度件,§25、§27);
 * - 答题账本只读聚合(`budget/answer-daily.ts`):导入者是主账本闸 `budget/gate.ts`(只以**类型**引用 `AnswerDailyReader`)与 `cli/real-eval-budget.ts`;
 *   `createAnswerDailyReader` 在 `src/` 内零引用;另两个构造函数只被 `cli/real-eval-budget.ts` 引用;
 * - 生产接线 `cli/real-gate.ts`:build 经真端口 + 计划重算;eval 没收到注入件时走 `denyAllBudgetPort`(`denyAllBudgetPort` 在 `src/` 内只有该文件引用,且只在 kind 非 build 的分支)。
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
const EVAL = 'cli/real-eval-budget.ts';

describe('依赖闸:真语料额度端口 / 计划重算只在两个装配位置;eval 那一处只经 real-eval 到达', () => {
  const files = srcFiles();
  const text = (rel: string): string => files.find((f) => f.rel === rel)?.text ?? '';
  it('扫描不是空转:各模块存在、含各自的导出名', () => {
    expect(text(PORT)).toContain('createQuotaBudgetPort');
    expect(text(PLAN)).toContain('createRealPlanRecomputer');
    expect(text(DAILY)).toContain('createAnswerDailyReader');
    expect(text(DAILY)).toContain('createFileAnswerLedgerDir');
    expect(text(PROD)).toContain('productionRealBudgetPortOf');
    expect(files.length).toBeGreaterThan(50);
  });

  it('额度端口 / 计划重算:值导入者恰为 real-gate(build)与 real-eval-budget(eval),名字只在这两个文件出现', () => {
    // MUTATION-ANCHOR: M-WIRE-BUILD-PROD-QUOTA-IMPORTERS(别的 src 模块也引到真端口 / 计划重算,或 real-gate 不再引用 -> 此处红)
    for (const [target, name] of [
      [PORT, 'createQuotaBudgetPort'],
      [PLAN, 'createRealPlanRecomputer'],
    ] as const) {
      expect(importersOf(files, target).sort(), target).toEqual([EVAL, PROD]);
      expect(mentioning(files, name, target).sort(), name).toEqual([EVAL, PROD]);
      const re = new RegExp(
        `import\\s+(?!type\\b)[^;]*from\\s*['"][^'"]*${posix.basename(target, '.ts')}\\.js['"]`,
      );
      for (const rel of [PROD, EVAL])
        expect(re.test(code(text(rel))), `${rel} ${target}`).toBe(true);
    }
  });

  it('eval 的额度件从命令入口只有一条路:去掉 main 对 real-eval 的导入后,沿导入图到不了它;对照:不去掉就能到', () => {
    // MUTATION-ANCHOR: M-EVALWIRE-REACH(别的可达模块也引到真评测装配或它的额度件 -> 多出一条路,此处红)
    const known = new Set(files.map((f) => f.rel));
    const TARGETS = [EVAL, 'cli/real-eval.ts', 'cli/eval-attempt.ts'];
    const reach = (cut: boolean): string[] => {
      const seen = new Set<string>();
      const todo = ['cli/bin.ts'];
      while (todo.length > 0) {
        const rel = todo.pop() as string;
        if (seen.has(rel) || !known.has(rel)) continue;
        seen.add(rel);
        for (const s of importsOf(text(rel))) {
          if (!s.startsWith('.')) continue;
          const to = posix.normalize(posix.join(posix.dirname(rel), s)).replace(/\.js$/, '.ts');
          if (!(cut && rel === 'cli/main.ts' && to === 'cli/real-eval.ts')) todo.push(to);
        }
      }
      expect(seen.has(PROD)).toBe(true);
      return TARGETS.filter((r) => seen.has(r));
    };
    expect(reach(false)).toEqual(TARGETS);
    expect(reach(true)).toEqual([]);
  });

  it('答题聚合:导入者恰为主账本闸(只以类型引用)与 eval 额度件;当日合计读取器零引用,另两个构造函数只在 eval 额度件', () => {
    expect(importersOf(files, DAILY).sort()).toEqual([GATE, EVAL].sort());
    const g = code(text(GATE));
    expect(/import\s+(?!type\b)[^;]*from\s*['"][^'"]*answer-daily\.js['"]/.test(g)).toBe(false);
    expect(/import\s+type\s+[^;]*from\s*['"][^'"]*answer-daily\.js['"]/.test(g)).toBe(true);
    for (const [name, where] of [
      ['createAnswerDailyReader', []],
      ['createAnswerQuotaChargedView', [EVAL]],
      ['createFileAnswerLedgerDir', [EVAL]],
    ] as const)
      expect(mentioning(files, name, DAILY), name).toEqual(where);
  });

  it('生产接线:real-gate 的 build 经真端口 + 计划重算、凭据检查复用合成批那一份;eval 仍恒拒且不传计划重算;恒拒占位只在 eval 分支', () => {
    const p = code(text(PROD));
    // MUTATION-ANCHOR: M-WIRE-BUILD-PROD-QUOTA-SRC(端口函数换回恒拒 / 不经额度视图 / 不传目录探测 / eval 也走真端口 -> 此处红)
    const at = p.indexOf('export function productionRealBudgetPortOf');
    expect(at).toBeGreaterThan(0);
    const body = p.slice(at, p.indexOf('export const productionRealPlanOf'));
    expect(body).toMatch(/kind !== 'build'\)\s*return denyAllBudgetPort\.approve\(req\)/);
    expect(body.indexOf("kind !== 'build'")).toBeLessThan(body.indexOf('createQuotaBudgetPort('));
    expect(body.indexOf("kind !== 'build'")).toBeLessThan(
      body.indexOf('denyAllBudgetPort.approve('),
    );
    expect(body).toContain('createQuotaChargedView(');
    expect(body).toMatch(/ledgerDirExists:\s*async/);
    expect(body).toMatch(/!\(err instanceof FsNotFoundError\)\)\s*throw err;/);
    expect(body).toMatch(/st\.kind !== 'dir'/);
    expect(body).toMatch(/guard\.resolveTarget\(dir\)/);
    expect(body).toMatch(/assertAncestorDir\(host\.fs,\s*real\)/);
    expect(body).toMatch(/approve\(\{\s*\.\.\.req,\s*kind\s*\}\)/);
    expect(body).toContain('`${cfg.paths.data_dir}/ledger`');
    // 恒拒占位全文只在 eval 分支(kind 判断之后的一次调用)出现
    expect(p.match(/denyAllBudgetPort/g)?.length).toBe(2); // import + 调用
    // 装配处:build 才带 planOf;凭据检查是合成批那一份的包装;预算端口走工厂,不再有写死常量
    const asm = p.slice(p.indexOf('async function assembleReal'));
    expect(asm).toMatch(/budget:\s*productionRealBudgetPortOf\(host,\s*cfg\)/);
    expect(asm).toMatch(
      /kind === 'build'\s*\?\s*\{\s*planOf:\s*productionRealPlanOf\(host\)\s*\}\s*:\s*\{\}/,
    );
    // MUTATION-ANCHOR: M-WIRE-BUILD-PROD-CRED-SRC(凭据检查改成别的实现 / 恒真 / 恒假 -> 此处红;不得复制第二份读取实现)
    expect(asm).toMatch(/productionBatchCredentialReady\(host\.env,\s*snap\)/);
    expect(asm).not.toMatch(/productionBatchCredentialReady\(host\.env,\s*cfg\)/);
    expect(/\bhost\.env\s*\[|\benv\s*\[/.test(p)).toBe(false);
    expect(p.includes('productionAdapterReady')).toBe(false);
    expect(p.includes('productionRealBudgetPort:')).toBe(false);
    // 不引答题账本聚合(eval 未接线)
    expect(p.includes('answer-daily')).toBe(false);
  });
  it('denyAllBudgetPort 在 src/ 内的引用者只有 real-gate(eval 分支)与其定义模块', () => {
    // MUTATION-ANCHOR: M-WIRE-BUILD-PROD-NO-DENYALL(别的模块 / build 分支重新引用恒拒占位 -> 此处红)
    expect(mentioning(files, 'denyAllBudgetPort', 'realcorpus/budget.ts')).toEqual([PROD]);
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
