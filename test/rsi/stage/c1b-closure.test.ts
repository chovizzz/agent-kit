/**
 * C1b:静态图与架构边界。
 *  - `c_closure_has_no_growth_symbols`:装配入口(`assemble-worker.ts`)的 import 闭包不含增影响汇点的符号与其所在模块(授予 / 候选推进 / 建仓 / 增长授权 / 判决槽);
 *  - 个人步闭包全静态:无动态 `import()` / `require`(P 运行期间不惰性加载安装树里的文件;C v2 §6);
 *  - `fallback_has_no_state_write_port` 的闭包钉:兜底阶梯(`ladder.ts`)的闭包不含任何写 state / 清单 / 恢复的符号;
 *  - 装配层顶层只有声明(工厂求值零 IO 的静态一半);stage 暴露的成员只有 run / safetyFallback / eligible(`all_write_ports_wrapped` 的空集守卫:C1b 的写都发生在装配适配器内,
 *    不经 `round.writeAdapter`——S0 写点见 `personal-stage.ts` 头注)。
 * 每条检查都有正向对照(违规的虚拟文件必须被同一检查报出)。
 */
import * as path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { existsSync, readDir, readTextSync } from '../../../src/io/read-fs.js';
import { assembleWorkerStage } from '../../../src/rsi/assemble-worker.js';
import { ROOT, closureOf, identHits } from '../closure-util.js';

const ENTRY = 'src/rsi/assemble-worker.ts';
/**
 * **D3d 迁移(W0-40;等价迁移 + 收紧,不放宽)**:D3d 起 `assemble-worker.ts` 静态 import 唯一的增长装配根 `assemble-growth.ts`(S3 / `runPersonalStep` / bootstrap / claim)。
 * 原有三条「闭包无增影响符号与模块」「类型闭包无增长授权」「C2 调用点收敛」改为在**切开增长装配根**(`virtual` 把它换成空模块)的闭包上断言——原严格语义不变:
 * 装配入口 / 其余装配根(`assemble-personal` 等)没有任何别的路径通往增影响汇点;另加「全闭包」一档(`FULL_*`):增影响符号只许出现在登记的文件里(增长装配根 + 各符号的定义 / 既有使用方),
 * `openPersonalRepo({mode:'bootstrap'})` 只许出现在增长装配根。**D2 S1-c 订正(W0-43 第 22 条)**:授予汇点 `canary-writer.ts` / `growth-sinks.ts` 经授予子步进入闭包,`grantCanary` 等改为逐文件登记,
 * `grantCanary` 的引用另由 AST 门精确到「`assemble-growth.ts` 的函数 `makeGrantSinkPort` 内一次调用」。**W10b M3 订正(W0-53 第 4.6 条)**:`admission-write.ts` 按同一先例移出整体禁入,
 * `stepAdmission` / `revokeAdmission` 的引用各精确到「`assemble-growth.ts` 的函数 `makeAdmissionSinkPort` 内一次调用」。
 */
const GROWTH_ROOT = 'src/rsi/assemble-growth.ts';
const cutGrowth = (): Record<string, string> => ({ [GROWTH_ROOT]: 'export {};' });

/**
 * **C2 订正(W0-29 / C v1 §2「写能力边界」口径)**:C1b 的守卫把 `openPersonalRepo` / `writeRevocation` / `bootstrapRepo` 与 commit.ts / commit-journal.ts / revoke-write.ts /
 * candidate-apply.ts / settle.ts / judge-slot.ts 也算作「增影响」整体禁入;C2 的设计(S1 调 `openPersonalRepo`、污染写凭据、reduce-step 经 `applyEvent` 对账、W9 槽 4b)
 * 必须引入它们。所以这里分两层:
 *  ① 真正的增影响汇点(授予 / 增长授权 / 候选推进入口)与其模块——**仍然整体禁入**;
 *  ② 被 C2 认领的写能力符号——不再禁入,但**调用点收敛**:每个符号只许出现在列出的文件里(见 `CALL_SITES`),新增调用点 = 红;bootstrap 类 journal 的处置另有运行期用例(`c2-steps-s1.test.ts` / `d1b1/` 下的 complete_only 用例)。
 */
const GROWTH_SINK_SYMBOLS = [
  'grantCanary',
  'runPersonalStep',
  'evaluateGrowth',
  'requireGrowth',
  'checkGrowthVeto',
  // D1b-2(只增不减):pass 存在性检查与汇点登记表也只在增影响一侧
  'hasSinkPass',
  'GROWTH_SINKS',
] as const;
const GROWTH_SINK_MODULES = [
  'src/rsi/canary/canary-writer.ts',
  'src/rsi/canary/admission-write.ts',
  'src/rsi/canary/growth-sinks.ts',
  'src/rsi/personal/candidate-step.ts',
  'src/rsi/personal/stage/growth.ts',
].filter((f) => existsSync(path.join(ROOT, f)));

/** ② 写能力符号的调用点收敛(闭包内出现该标识符的文件必须 ⊆ 允许集合;定义处与既有使用方在内) */
const CALL_SITES: Readonly<Record<string, readonly string[]>> = {
  openPersonalRepo: ['src/rsi/assemble-personal.ts', 'src/rsi/personal/commit.ts'],
  bootstrapRepo: ['src/rsi/personal/commit-journal.ts', 'src/rsi/personal/commit.ts'],
  writeRevocationDetailed: ['src/rsi/assemble-personal.ts', 'src/rsi/personal/revoke-write.ts'],
  writeRevocation: ['src/rsi/personal/revoke-write.ts', 'src/rsi/personal/rollback-ports.ts'],
  applyEvent: [
    'src/rsi/personal/candidate-apply.ts',
    'src/rsi/personal/reduce-step.ts',
    'src/rsi/personal/rollback.ts',
  ],
  UNAVAILABLE_JUDGE: ['src/rsi/personal/judge-slot.ts'],
  checkJudgeGrowth: ['src/rsi/personal/judge-slot.ts'],
};
const callSiteViolations = (c: ReturnType<typeof closureOf>): string[] =>
  identHits(c, Object.keys(CALL_SITES)).filter((h) => {
    const i = h.lastIndexOf(':');
    const f = h.slice(0, i);
    const sym = h.slice(i + 1);
    return !(CALL_SITES[sym] ?? []).includes(f);
  });

describe('c_closure_has_no_growth_symbols', () => {
  it('装配入口的运行时闭包:无增影响符号、无增影响模块', () => {
    const c = closureOf([ENTRY], { includeTypes: false, virtual: cutGrowth() });
    expect(c.unresolved).toEqual([]);
    expect(c.files.size).toBeGreaterThan(30);
    expect(identHits(c, GROWTH_SINK_SYMBOLS)).toEqual([]);
    expect([...c.files].filter((f) => GROWTH_SINK_MODULES.includes(f))).toEqual([]);
  });

  it('类型闭包同样无增影响符号(`evaluateGrowth` 等不会经类型导入混进来)', () => {
    const c = closureOf([ENTRY], { includeTypes: true, virtual: cutGrowth() });
    expect(identHits(c, ['evaluateGrowth', 'requireGrowth', 'checkGrowthVeto'])).toEqual([]);
    expect([...c.files].filter((f) => f.endsWith('stage/growth.ts'))).toEqual([]);
  });

  it('C2:写能力符号的调用点收敛(运行时闭包与类型闭包);新增调用点必红', () => {
    for (const includeTypes of [false, true]) {
      const c = closureOf([ENTRY], { includeTypes, virtual: cutGrowth() });
      expect(callSiteViolations(c), `includeTypes=${includeTypes}`).toEqual([]);
    }
    // 正向对照:虚拟文件里多一个 `openPersonalRepo` 调用点 → 报出
    const bad = closureOf(['src/rsi/probe-callsite.ts'], {
      virtual: {
        'src/rsi/probe-callsite.ts':
          "import { openPersonalRepo } from './personal/commit.js';\nexport const x = openPersonalRepo;",
      },
    });
    expect(callSiteViolations(bad)).toContain('src/rsi/probe-callsite.ts:openPersonalRepo');
  });

  it('正向对照:虚拟入口引入授予入口 / 增长授权 → 同一检查报出', () => {
    const c = closureOf(['src/rsi/probe-growth.ts'], {
      virtual: {
        'src/rsi/probe-growth.ts':
          "import { grantCanary } from './canary/canary-writer.js';\nimport { evaluateGrowth } from './personal/stage/growth.js';\nexport const x = [grantCanary, evaluateGrowth];",
      },
    });
    expect(identHits(c, GROWTH_SINK_SYMBOLS).length).toBeGreaterThan(0);
    expect([...c.files].filter((f) => GROWTH_SINK_MODULES.includes(f))).toEqual(
      expect.arrayContaining([
        'src/rsi/canary/canary-writer.ts',
        'src/rsi/personal/stage/growth.ts',
      ]),
    );
  });

  it('muteCanary / removeCanary 已拆到 canary-mute.ts 且 canary-writer.ts 原样再导出(既有 import 路径不变)', () => {
    const w = readTextSync(path.join(ROOT, 'src/rsi/canary/canary-writer.ts'));
    expect(w).toMatch(/export \{ muteCanary, removeCanary \} from '\.\/canary-mute\.js'/);
    const m = closureOf(['src/rsi/canary/canary-mute.ts']);
    expect([...m.files].filter((f) => f.endsWith('canary-writer.ts'))).toEqual([]);
  });
});

const APPLY_BASE_SITES: readonly string[] =
  CALL_SITES.applyEvent ??
  (() => {
    throw new Error('CALL_SITES.applyEvent 缺失(FULL 档不得静默降级)');
  })();
/** 全闭包一档:增影响符号 → 允许出现的文件(增长装配根 + 定义 / 既有使用方);空数组 = 整体禁入 */
const FULL_SITES: Readonly<Record<string, readonly string[]>> = {
  ...CALL_SITES,
  openPersonalRepo: [...(CALL_SITES.openPersonalRepo ?? []), GROWTH_ROOT],
  checkJudgeGrowth: [...(CALL_SITES.checkJudgeGrowth ?? []), 'src/rsi/personal/growth/readers.ts'],
  runPersonalStep: [GROWTH_ROOT, 'src/rsi/personal/candidate-step.ts'],
  makeGrowthClaim: [GROWTH_ROOT, 'src/rsi/personal/growth/claim.ts'],
  makeBootstrapAuth: [GROWTH_ROOT, 'src/rsi/personal/growth/bootstrap-auth.ts'],
  evaluateGrowth: [
    'src/rsi/personal/growth/bootstrap-auth.ts',
    'src/rsi/personal/growth/claim.ts',
    // W0-43 第 22 条 G1:授予铸造口(与 claim.ts 同口径,只读);W0-53 第 4.1 条:admission pass 的唯一铸造口
    'src/rsi/personal/growth/grant-mint.ts',
    'src/rsi/personal/growth/admission-mint.ts',
    'src/rsi/personal/stage/growth.ts',
  ],
  requireGrowth: [
    'src/rsi/personal/growth/bootstrap-auth.ts',
    'src/rsi/personal/growth/claim.ts',
    'src/rsi/personal/growth/grant-mint.ts',
    'src/rsi/personal/growth/admission-mint.ts',
    // 提交前复核(S1-b)在汇点回调里消耗 pass;随汇点模块首次进闭包
    'src/rsi/canary/growth-recheck.ts',
    'src/rsi/personal/stage/growth.ts',
  ],
  checkGrowthVeto: [
    'src/rsi/personal/growth/bootstrap-auth.ts',
    'src/rsi/personal/growth/claim.ts',
    'src/rsi/personal/growth/grant-mint.ts',
    'src/rsi/personal/growth/admission-mint.ts',
    'src/rsi/canary/growth-recheck.ts',
    'src/rsi/personal/stage/growth.ts',
  ],
  // W0-43 第 22 条 G1:授予汇点与它的 pass 校验首次进 worker 生产闭包。每项仍是「符号 → 允许文件」的逐文件表;
  // `grantCanary` 在装配根里的**引用**不由本表判定(本表对它放行装配根只因 identHits 按文件计),精确到「文件:函数:一处调用」由下面的 AST 门 `grant_sink_only_referenced_from_makeGrantSinkPort` 判定。
  grantCanary: ['src/rsi/canary/canary-writer.ts', GROWTH_ROOT],
  hasSinkPass: [
    'src/rsi/canary/canary-writer.ts',
    'src/rsi/canary/growth-sinks.ts',
    'src/rsi/canary/admission-write.ts',
  ],
  // W0-53 第 4.6 条:准入写者按 W0-43 第 22 条的先例从「整体禁入」改成逐文件白名单;「恰一处调用、在哪个函数里」由下面的 AST 门判定
  stepAdmission: ['src/rsi/canary/admission-write.ts', GROWTH_ROOT],
  revokeAdmission: ['src/rsi/canary/admission-write.ts', GROWTH_ROOT],
  makeAdmissionSinkPort: [GROWTH_ROOT],
  makeAdmissionPassMint: [GROWTH_ROOT, 'src/rsi/personal/growth/admission-mint.ts'],
  runAdmissionStep: [GROWTH_ROOT, 'src/rsi/canary/admission-step.ts'],
  GROWTH_SINKS: ['src/rsi/canary/growth-sinks.ts'],
  makeGrantPassMint: [GROWTH_ROOT, 'src/rsi/personal/growth/grant-mint.ts'],
  runGrantStep: [GROWTH_ROOT, 'src/rsi/personal/growth/grant-step.ts'],
  deployViaApply: [GROWTH_ROOT, 'src/rsi/personal/growth/grant-step.ts'],
  makeGrantSinkPort: [GROWTH_ROOT],
  makeGrowthRecheck: [GROWTH_ROOT, 'src/rsi/canary/growth-recheck.ts'],
  // FULL 档独有:授予子步是 `applyEvent` 的第四个调用点(CALL_SITES 原样不动,cutGrowth 档不含它)
  applyEvent: [...APPLY_BASE_SITES, 'src/rsi/personal/growth/grant-step.ts'],
};
const fullViolations = (c: ReturnType<typeof closureOf>): string[] =>
  identHits(c, Object.keys(FULL_SITES)).filter((h) => {
    const i = h.lastIndexOf(':');
    return !(FULL_SITES[h.slice(i + 1)] ?? []).includes(h.slice(0, i));
  });

/** 文件里 `{ mode: 'bootstrap' }` 形的对象字面量属性(AST;类型位置的 `mode: 'bootstrap'` 与注释不算) */
export function bootstrapModeLiterals(file: string, source: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (
      ts.isPropertyAssignment(n) &&
      // 裸属性名与带引号的属性名运行时等价(`{ 'mode': 'bootstrap' }`)
      (ts.isIdentifier(n.name) || ts.isStringLiteral(n.name)) &&
      n.name.text === 'mode' &&
      ts.isStringLiteralLike(n.initializer) &&
      n.initializer.text === 'bootstrap'
    )
      out.push(file);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

describe('D3d:全闭包(含增长装配根)的调用点收敛', () => {
  it('bootstrap 模式字面量扫描(R8-3):裸属性名与带引号属性名都被扫到(正向对照);类型位置 / 其它模式不算', () => {
    expect(bootstrapModeLiterals('a.ts', "f({ mode: 'bootstrap' });")).toEqual(['a.ts']);
    expect(bootstrapModeLiterals('a.ts', "f({ 'mode': 'bootstrap' });")).toEqual(['a.ts']);
    expect(bootstrapModeLiterals('a.ts', 'f({ "mode": `bootstrap` });')).toEqual(['a.ts']);
    expect(bootstrapModeLiterals('a.ts', "f({ mode: 'read' });")).toEqual([]);
    expect(bootstrapModeLiterals('a.ts', "type T = { mode: 'bootstrap' };")).toEqual([]);
  });
  it('增影响符号只出现在登记文件(运行时与类型两种口径)', () => {
    for (const includeTypes of [false, true]) {
      const c = closureOf([ENTRY], { includeTypes });
      expect(c.unresolved).toEqual([]);
      expect(c.files.has(GROWTH_ROOT), '自检:增长装配根在全闭包里').toBe(true);
      expect(fullViolations(c), `includeTypes=${includeTypes}`).toEqual([]);
      // 登记项不是摆设:增长符号确实在登记的装配根里出现
      expect(identHits(c, ['runPersonalStep', 'makeGrowthClaim', 'makeBootstrapAuth'])).toEqual(
        expect.arrayContaining([
          `${GROWTH_ROOT}:runPersonalStep`,
          `${GROWTH_ROOT}:makeGrowthClaim`,
          `${GROWTH_ROOT}:makeBootstrapAuth`,
        ]),
      );
    }
  });
  it('正向对照:装配入口之外的虚拟文件多一个 runPersonalStep / makeGrowthClaim / bootstrap 调用点 → 同一检查报出', () => {
    const c = closureOf(['src/rsi/probe-sites.ts'], {
      virtual: {
        'src/rsi/probe-sites.ts':
          "import { runPersonalStep } from './personal/candidate-step.js';\nimport { makeGrowthClaim } from './personal/growth/claim.js';\nexport const x = [runPersonalStep, makeGrowthClaim];",
      },
    });
    expect(fullViolations(c)).toEqual(
      expect.arrayContaining([
        'src/rsi/probe-sites.ts:makeGrowthClaim',
        'src/rsi/probe-sites.ts:runPersonalStep',
      ]),
    );
    expect(bootstrapModeLiterals('v.ts', "o({ mode: 'bootstrap', auth })")).toEqual(['v.ts']);
    expect(bootstrapModeLiterals('v.ts', "type T = { readonly mode: 'bootstrap' };")).toEqual([]);
    expect(bootstrapModeLiterals('v.ts', "// o({ mode: 'bootstrap' })")).toEqual([]);
  });
  it('openPersonalRepo({ mode: "bootstrap" }) 的调用点只在增长装配根(全闭包扫描)', () => {
    const c = closureOf([ENTRY], { includeTypes: true });
    const hits = [...c.files].flatMap((f) =>
      bootstrapModeLiterals(f, readTextSync(path.join(ROOT, f))),
    );
    expect(hits).toEqual([GROWTH_ROOT]);
  });
  it('变更面:增长装配根只被 assemble-worker.ts 引入(扫描 src 下全部 .ts 与仓库根 cli.ts,含动态 import / require 形式,不限于闭包)', async () => {
    const walk = async (dir: string, out: string[] = []): Promise<string[]> => {
      for (const e of await readDir(path.join(ROOT, dir))) {
        const rel = `${dir}/${e.name}`;
        if (e.isDirectory) await walk(rel, out);
        else if (e.isFile && rel.endsWith('.ts')) out.push(rel);
      }
      return out;
    };
    const files = [
      ...(await walk('src')),
      ...(existsSync(path.join(ROOT, 'cli.ts')) ? ['cli.ts'] : []),
    ];
    expect(files.length, '递归扫描必须真的看到文件').toBeGreaterThan(50);
    // 前提:入口闭包确实含增长装配根(否则「只被入口引入」没有意义)
    const c = closureOf(['src/rsi/worker-entry.ts', 'src/cli.ts', 'cli.ts', 'src/rsi/worker.ts']);
    expect(c.files.has(GROWTH_ROOT)).toBe(true);
    // 任何把 `assemble-growth` 当模块说明符的字面量(静态 import / export from / 动态 import() / require)都算引入方
    const direct = files.filter((f) =>
      /['"][^'"\n]*assemble-growth(?:\.js)?['"]/.test(readTextSync(path.join(ROOT, f))),
    );
    expect(direct).toEqual([ENTRY]);
  });
});

/**
 * W0-43 第 22 条 G3:`grantCanary` 的引用精确到「文件:函数:一处调用」。输入 = 文件 → 源码;AST 扫描,注释 / 字符串不算。
 *  - 引用 = 标识符 `grantCanary`(排除:`canary-writer.ts` 里的函数声明本身、`import { grantCanary }` 的说明符);
 *  - 整个闭包里引用恰 1 处:`GROWTH_ROOT` 的函数声明 `makeGrantSinkPort`(箭头函数嵌套在内也算在内)里的一次调用表达式(被调用者);
 *  - 说明符 `grantCanary` 只许在 `GROWTH_ROOT` 导入;禁别名(`grantCanary as x`);禁对 `canary-writer` 的命名空间导入与 `export *` 再导出(它们让引用无法按名追踪)。
 */
const GRANT_DEF_FILE = 'src/rsi/canary/canary-writer.ts';
const GRANT_SINK_FN = 'makeGrantSinkPort';
/** 同一份源码只解析一次:全闭包要按 3 个汇点 × 2 种口径各扫一遍,AST 只读,可以共用 */
const parsed = new Map<string, { source: string; sf: ts.SourceFile }>();
function parsedOnce(file: string, source: string): ts.SourceFile {
  const hit = parsed.get(file);
  if (hit?.source === source) return hit.sf;
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  parsed.set(file, { source, sf });
  return sf;
}

interface SinkSpec {
  readonly symbol: string;
  readonly defFile: string;
  /** 装配根里唯一允许的引用所在函数 */
  readonly rootFn: string;
}
const GRANT_SPEC: SinkSpec = {
  symbol: 'grantCanary',
  defFile: GRANT_DEF_FILE,
  rootFn: GRANT_SINK_FN,
};
const ADMISSION_DEF_FILE = 'src/rsi/canary/admission-write.ts';
const ADMISSION_SPECS: readonly SinkSpec[] = ['stepAdmission', 'revokeAdmission'].map((symbol) => ({
  symbol,
  defFile: ADMISSION_DEF_FILE,
  rootFn: 'makeAdmissionSinkPort',
}));
export function grantSinkViolations(
  sources: Readonly<Record<string, string>>,
  spec: SinkSpec = GRANT_SPEC,
): string[] {
  const module = path.posix.basename(spec.defFile, '.ts');
  const out: string[] = [];
  const refs: string[] = [];
  for (const [file, source] of Object.entries(sources)) {
    const sf = parsedOnce(file, source);
    const specOf = (n: ts.Node & { moduleSpecifier?: ts.Expression }): string =>
      n.moduleSpecifier !== undefined && ts.isStringLiteralLike(n.moduleSpecifier)
        ? n.moduleSpecifier.text
        : '';
    const isWriter = (from: string): boolean =>
      [module, `${module}.js`].includes(from.slice(from.lastIndexOf('/') + 1));
    const visit = (n: ts.Node): void => {
      if (ts.isImportDeclaration(n)) {
        const nb = n.importClause?.namedBindings;
        if (nb !== undefined && ts.isNamespaceImport(nb) && isWriter(specOf(n))) {
          out.push(`${file}:namespace_import`);
        }
        if (nb !== undefined && ts.isNamedImports(nb)) {
          for (const el of nb.elements) {
            // 说明符名可以是字符串字面量(`import { "grantCanary" as g }`):按 `.text` 比,不按带引号的源码文本
            const orig = (el.propertyName as { text?: string } | undefined)?.text;
            if (orig === spec.symbol) out.push(`${file}:alias_import`);
            else if (el.name.text === spec.symbol && file !== GROWTH_ROOT) {
              out.push(`${file}:import_outside_root`);
            }
          }
        }
        return; // 说明符里的标识符不算「引用」(上面已按规则判过)
      }
      if (
        ts.isExportDeclaration(n) &&
        isWriter(specOf(n)) &&
        (n.exportClause === undefined || ts.isNamespaceExport(n.exportClause))
      ) {
        out.push(`${file}:reexport_all`);
      }
      // 具名再导出(含字符串字面量说明符 `export { "grantCanary" } from …`):再导出让引用无法按名追踪
      if (
        ts.isExportDeclaration(n) &&
        n.moduleSpecifier !== undefined &&
        n.exportClause !== undefined &&
        ts.isNamedExports(n.exportClause) &&
        n.exportClause.elements.some(
          (el) =>
            ((el.propertyName as { text?: string } | undefined)?.text ?? el.name.text) ===
            spec.symbol,
        )
      ) {
        out.push(`${file}:reexport_named`);
      }
      if (ts.isIdentifier(n) && n.text === spec.symbol) {
        const p = n.parent;
        const isDef = ts.isFunctionDeclaration(p) && p.name === n && file === spec.defFile;
        if (!isDef) {
          let fn = '-';
          for (let a: ts.Node | undefined = n.parent; a !== undefined; a = a.parent) {
            if (ts.isFunctionDeclaration(a) && a.name !== undefined) {
              fn = a.name.text;
              break;
            }
          }
          refs.push(
            `${file}:${fn}:${ts.isCallExpression(p) && p.expression === n ? 'call' : 'value'}`,
          );
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  const want = `${GROWTH_ROOT}:${spec.rootFn}:call`;
  for (const r of refs) if (r !== want) out.push(`bad_ref:${r}`);
  if (refs.length !== 1) out.push(`ref_count:${refs.length}`);
  return out.sort();
}

describe('W0-43 第 22 条 G3:grant_sink_only_referenced_from_grant_step(grantCanary 只被装配根的 makeGrantSinkPort 引用一次)', () => {
  const sourcesOf = (c: ReturnType<typeof closureOf>): Record<string, string> =>
    Object.fromEntries([...c.files].map((f) => [f, readTextSync(path.join(ROOT, f))]));

  it('生产全闭包(运行时与类型两种口径):无违规;`stepAdmission` / `revokeAdmission` 各恰一处调用,都在装配根的 makeAdmissionSinkPort(W0-53 第 4.6 条)', () => {
    for (const includeTypes of [false, true]) {
      const c = closureOf([ENTRY], { includeTypes });
      expect(c.files.has(GRANT_DEF_FILE), '自检:汇点模块确实在闭包里').toBe(true);
      expect(grantSinkViolations(sourcesOf(c)), `includeTypes=${includeTypes}`).toEqual([]);
      expect(c.files.has(ADMISSION_DEF_FILE), '自检:准入写者在闭包里').toBe(true);
      for (const spec of ADMISSION_SPECS) {
        expect(
          grantSinkViolations(sourcesOf(c), spec),
          `${spec.symbol} includeTypes=${includeTypes}`,
        ).toEqual([]);
      }
      // G2 补回(模块级精度):谁能 import 这两个已移出整体禁入的模块,逐文件钉死
      const importers = (re: RegExp): string[] =>
        Object.entries(sourcesOf(c))
          .filter(([, src]) => re.test(src))
          .map(([f]) => f)
          .sort();
      expect(
        importers(/from\s+['"][^'"\n]*canary-writer(?:\.js)?['"]/),
        'canary-writer 的导入方',
      ).toEqual([GROWTH_ROOT]);
      expect(
        importers(/from\s+['"][^'"\n]*growth-sinks(?:\.js)?['"]/),
        'growth-sinks 的导入方',
      ).toEqual([ADMISSION_DEF_FILE, GRANT_DEF_FILE].sort());
      expect(
        importers(/from\s+['"][^'"\n]*admission-write(?:\.js)?['"]/),
        'admission-write 的导入方',
      ).toEqual([GROWTH_ROOT, 'src/rsi/canary/admission-step.ts'].sort());
    }
  });

  it('正向对照(准入写者):零引用 / 第二处调用 / 换函数 / 别的文件调用 → 同一检查报出', () => {
    for (const spec of ADMISSION_SPECS) {
      const n = spec.symbol;
      const imp = `import { ${n} } from './canary/admission-write.js';\n`;
      const def = { [ADMISSION_DEF_FILE]: `export async function ${n}() {}` };
      const good = { ...def, [GROWTH_ROOT]: `${imp}export function ${spec.rootFn}() { ${n}(); }` };
      expect(grantSinkViolations(good, spec), n).toEqual([]);
      expect(grantSinkViolations(def, spec)).toEqual(['ref_count:0']);
      expect(
        grantSinkViolations(
          { ...def, [GROWTH_ROOT]: `${imp}export function ${spec.rootFn}() { ${n}(); ${n}(); }` },
          spec,
        ),
      ).toContain('ref_count:2');
      expect(
        grantSinkViolations(
          { ...def, [GROWTH_ROOT]: `${imp}export function other() { ${n}(); }` },
          spec,
        ),
      ).toContain(`bad_ref:${GROWTH_ROOT}:other:call`);
      expect(
        grantSinkViolations(
          { ...good, 'src/rsi/probe-adm.ts': `${imp}export const f = () => ${n}();` },
          spec,
        ),
      ).toContain('src/rsi/probe-adm.ts:import_outside_root');
    }
  });

  const DEF = 'export function grantCanary(): void {}';
  const ROOT_OK = `import { grantCanary } from './canary/canary-writer.js';
export function ${GRANT_SINK_FN}() { return () => grantCanary(); }`;
  const ok = { [GRANT_DEF_FILE]: DEF, [GROWTH_ROOT]: ROOT_OK };

  it('正向对照:基线虚拟集合无违规', () => {
    expect(grantSinkViolations(ok)).toEqual([]);
  });

  const bad: [string, Record<string, string>, string][] = [
    [
      '另一文件引用并调用',
      {
        ...ok,
        'src/rsi/probe-other.ts':
          "import { grantCanary } from './canary/canary-writer.js';\nexport const f = () => grantCanary();",
      },
      'src/rsi/probe-other.ts:import_outside_root',
    ],
    [
      '同函数第二处调用',
      {
        ...ok,
        [GROWTH_ROOT]: `import { grantCanary } from './canary/canary-writer.js';
export function ${GRANT_SINK_FN}() { grantCanary(); return () => grantCanary(); }`,
      },
      'ref_count:2',
    ],
    [
      '放在别的函数里调用',
      {
        ...ok,
        [GROWTH_ROOT]: `import { grantCanary } from './canary/canary-writer.js';
export function makeOther() { return () => grantCanary(); }`,
      },
      `bad_ref:${GROWTH_ROOT}:makeOther:call`,
    ],
    [
      '当值传递 / 别名赋值',
      {
        ...ok,
        [GROWTH_ROOT]: `import { grantCanary } from './canary/canary-writer.js';
export function ${GRANT_SINK_FN}() { const g = grantCanary; return g; }`,
      },
      `bad_ref:${GROWTH_ROOT}:${GRANT_SINK_FN}:value`,
    ],
    [
      '导入别名(as)',
      {
        ...ok,
        [GROWTH_ROOT]: `import { grantCanary as g } from './canary/canary-writer.js';
export function ${GRANT_SINK_FN}() { return () => g(); }`,
      },
      `${GROWTH_ROOT}:alias_import`,
    ],
    [
      '命名空间导入取值',
      {
        ...ok,
        'src/rsi/probe-ns.ts':
          "import * as w from './canary/canary-writer.js';\nexport const f = () => w.grantCanary();",
      },
      'src/rsi/probe-ns.ts:namespace_import',
    ],
    [
      '字符串字面量说明符别名 import { "grantCanary" as g }',
      {
        ...ok,
        'src/rsi/probe-str.ts':
          'import { "grantCanary" as g } from \'./canary/canary-writer.js\';\nexport const f = () => g();',
      },
      'src/rsi/probe-str.ts:alias_import',
    ],
    [
      '具名再导出 export { grantCanary } from(含字符串说明符)',
      {
        ...ok,
        'src/rsi/probe-rn.ts': 'export { "grantCanary" } from \'./canary/canary-writer.js\';',
      },
      'src/rsi/probe-rn.ts:reexport_named',
    ],
    [
      'export * 再导出',
      { ...ok, 'src/rsi/probe-re.ts': "export * from './canary/canary-writer.js';" },
      'src/rsi/probe-re.ts:reexport_all',
    ],
    [
      '装配根里没有任何引用(门不是摆设:零引用也红)',
      { ...ok, [GROWTH_ROOT]: `export function ${GRANT_SINK_FN}() { return 1; }` },
      'ref_count:0',
    ],
    [
      '汇点模块内部自调(定义文件里多一处引用)',
      { ...ok, [GRANT_DEF_FILE]: `${DEF}\nexport const again = () => grantCanary();` },
      `bad_ref:${GRANT_DEF_FILE}:-:call`,
    ],
  ];
  for (const [name, srcs, expected] of bad) {
    it(`正向对照:${name} → 报出 ${expected}`, () => {
      expect(grantSinkViolations(srcs)).toContain(expected);
    });
  }

  it('注释 / 字符串里的 grantCanary 不算引用', () => {
    expect(
      grantSinkViolations({
        ...ok,
        'src/rsi/probe-doc.ts': "// grantCanary()\nexport const s = 'grantCanary';",
      }),
    ).toEqual([]);
  });
});

/** 文件里的动态 `import()` / `require(` 调用(AST;注释不算) */
function dynamicLoads(file: string, source: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      if (n.expression.kind === ts.SyntaxKind.ImportKeyword) out.push(`${file}:import()`);
      else if (ts.isIdentifier(n.expression) && n.expression.text === 'require')
        out.push(`${file}:require`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

describe('D1b-2:applyEvent 经注入端口取增影响钩子,pass 没有被拖进 worker 闭包(owner Q1)', () => {
  const APPLY = 'src/rsi/personal/candidate-apply.ts';
  const PASS_HOLDERS = [
    'hasSinkPass',
    'GROWTH_SINKS',
    'isGrowthPass',
    'evaluateGrowth',
    'requireGrowth',
  ];
  it('candidate-apply.ts 的运行时与类型闭包都不含 stage 模块 / growth-sinks;端口类型 GrowthClaimPort 在其中', () => {
    for (const includeTypes of [false, true]) {
      const c = closureOf([APPLY], { includeTypes });
      expect(c.unresolved).toEqual([]);
      expect(
        [...c.files].filter((f) => f.includes('/stage/') || f.endsWith('growth-sinks.ts')),
      ).toEqual([]);
      expect(identHits(c, PASS_HOLDERS), `includeTypes=${includeTypes}`).toEqual([]);
    }
    const t = closureOf([APPLY], { includeTypes: true });
    expect(identHits(t, ['GrowthClaimPort']).length).toBeGreaterThan(0);
  });
  it('正向对照:虚拟文件里 applyEvent 同类入口 import growth-sinks → 同一检查报出', () => {
    const c = closureOf(['src/rsi/probe-apply.ts'], {
      virtual: {
        'src/rsi/probe-apply.ts':
          "import { hasSinkPass } from './canary/growth-sinks.js';\nexport const x = hasSinkPass;",
      },
    });
    expect([...c.files].filter((f) => f.endsWith('growth-sinks.ts'))).toHaveLength(1);
    expect(identHits(c, PASS_HOLDERS).length).toBeGreaterThan(0);
  });
});

describe('个人步闭包全静态(update_in_progress_still_runs_P 的静态一半)', () => {
  it('assemble-worker.ts 与 worker.ts 的闭包里没有任何动态 import() / require', () => {
    for (const entry of [ENTRY, 'src/rsi/worker.ts']) {
      const c = closureOf([entry]);
      expect(c.dynamic, entry).toEqual([]);
      for (const f of c.files) {
        expect(dynamicLoads(f, readTextSync(path.join(ROOT, f))), `${entry} → ${f}`).toEqual([]);
      }
    }
  });
  it('正向对照:含动态 import / require 的源码被报出', () => {
    expect(dynamicLoads('v.ts', "export const f = () => import('./x.js');")).toEqual([
      'v.ts:import()',
    ]);
    expect(dynamicLoads('v.ts', "const r = require('x');")).toEqual(['v.ts:require']);
    expect(dynamicLoads('v.ts', '// import() 只在注释里\nexport const a = 1;')).toEqual([]);
  });
});

describe('兜底阶梯的闭包不含写 state / 清单 / 恢复的符号', () => {
  const STATE_WRITERS = [
    'writeStateFile',
    'commitUnderLockWith',
    'commitUnderLock',
    'recoverUnderLock',
    'recoverSnapshot',
    'readStateForWrite',
    'commitSnapshot',
  ] as const;
  it('ladder.ts(兜底与 S0 阶梯的唯一实现)运行时闭包无状态写者', () => {
    const c = closureOf(['src/rsi/personal/stage/ladder.ts']);
    expect(identHits(c, STATE_WRITERS)).toEqual([]);
  });
  it('正向对照', () => {
    const c = closureOf(['src/rsi/probe-fb.ts'], {
      virtual: {
        'src/rsi/probe-fb.ts':
          "import { writeStateFile } from './services/fixed-write.js';\nexport const x = writeStateFile;",
      },
    });
    expect(identHits(c, STATE_WRITERS).length).toBeGreaterThan(0);
  });
});

/** 顶层(函数体之外)的调用 / new 只允许冻结与空登记表的构造 */
function topLevelCalls(file: string, source: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isFunctionLike(n) || ts.isClassDeclaration(n)) return;
    if (ts.isCallExpression(n) && n.expression.getText(sf) !== 'Object.freeze')
      out.push(`call:${n.expression.getText(sf)}`);
    if (ts.isNewExpression(n)) out.push(`new:${n.expression.getText(sf)}`);
    ts.forEachChild(n, visit);
  };
  for (const st of sf.statements) {
    if (
      ts.isImportDeclaration(st) ||
      ts.isExportDeclaration(st) ||
      ts.isInterfaceDeclaration(st) ||
      ts.isTypeAliasDeclaration(st) ||
      ts.isFunctionDeclaration(st)
    )
      continue;
    if (ts.isVariableStatement(st)) visit(st);
    else out.push(`stmt:${ts.SyntaxKind[st.kind]}`);
  }
  return out;
}

describe('工厂零 IO 的静态一半 / stage 的成员', () => {
  it('assemble-worker.ts 顶层只有声明与 Object.freeze', () => {
    expect(topLevelCalls(ENTRY, readTextSync(path.join(ROOT, ENTRY)))).toEqual([]);
    expect(topLevelCalls('v.ts', "export const a = fs.readFileSync('x');")).toEqual([
      'call:fs.readFileSync',
    ]);
    expect(topLevelCalls('v.ts', 'export const a = new Map();')).toEqual(['new:Map']);
    expect(topLevelCalls('v.ts', "console.log('x');")).toEqual(['stmt:ExpressionStatement']);
  });
  it('assembleWorkerStage() 暴露的成员恰好是 run / safetyFallback / eligible(没有任何未包装的写端口)', () => {
    expect(Object.keys(assembleWorkerStage()).sort()).toEqual([
      'eligible',
      'run',
      'safetyFallback',
    ]);
  });
});
