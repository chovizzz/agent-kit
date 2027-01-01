/**
 * M13-8 / W0-44 第 14 条:相位闸「不可绕」的静态审计(S3)。
 *
 * 目标:相位被抬高或能力集合被改大的**已枚举**改动路径,在这里变红。这是纵深防御,不是「生产里没有任何通路」的证明;运行时闸(`BUILT_PHASE` 与构建期哨兵、发版闸 G5、各消费方单测)兜底。
 *
 * 本审计保证会报红的变化:
 *  - 缝白名单:`src/` 里每个名字匹配 /phase|wired/i 的相位 / 能力集合承载声明,与登记表按出现次数精确相等(新增 / 改名 / 改必填 = 红);
 *  - 入口形参与入口依赖接口成员名表钉死;
 *  - 入口函数的每一处引用只许「声明 / 无改名 import / 直接调用」,别名 / 再导出 / 当函数值 / 字符串键访问 = 逃逸;每个直接调用点的实参摘要与登记表精确相等,
 *    且供值表达式封闭(只能是另一个缝的读取或 `?? BUILT_PHASE`);缺省取值整条链与初始化器的形状封闭;
 *  - 来源不可知 / 携带入口的动态导入、存档 Promise 经 `.then` / `.catch` / `.finally` 转手与第一跳导出;
 *  - `RSI_AUTO_PHASE` 只在定义文件里出现(声明、哨兵模板、builtPhaseOf 实参),字符串里没有相位环境变量名;
 *  - `src/` 下出现 `.ts` 以外的源码扩展名(审计与生产构建都不覆盖)= 显式失败。
 * 本审计**不追踪**的数据流(以 docs/contracts.md W0-44 第 14 条⑤「已知不覆盖」为准):经运行时计算出的键 / 值、已登记读值的上游来源与后续写入、
 * 别名之后的数据流、上述已枚举形状(`.then` / `.catch` / `.finally` 的第一跳)之外的通用 Promise 包装与数据流、登记表自身被改写。
 * 单独对存档 Promise 调用 `.catch` / `.finally` 而结果不转手、不导出时不报。
 * 每条判定都有内存改写出来的负例(别名调用、变量 / 展开 / 字面量供值、缝改名或改必填、登记表重复键、裸读常量、环境变量字符串)。
 * 局限见 phase-seams-audit.ts 头注:这是名字 + 类型启发式与调用点登记,不是数据流证明。
 */
import * as path from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { SLOW_TEST_TIMEOUT_MS } from '../../vitest.config.js';
import { readDir, readText } from '../../src/io/read-fs.js';
import { REPO_ROOT } from '../helpers/tmp.js';
import {
  ALLOWED_RAW_PHASE_REFS,
  defaultBindingViolations,
  defaultExprs,
  defaultViolations,
  duplicates,
  entrySignatures,
  entryUses,
  multisetDiff,
  rawPhaseRefs,
  seamDecls,
  supplyViolations,
  expandRegistry,
  registryProblems,
  type Registry,
  type Sources,
} from './phase-seams-audit.js';

vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS });

/** 相位闸入口函数:生产路径经它们进入(见头注);新增入口须登记并说明 */
const ENTRY_FNS = [
  'assembleWorkerStage',
  'assembleWriteAdapters',
  'autoStatusKeys',
  'consumersFor',
  'isAutoLoopEffective',
  'offAutoKeys',
  'productionClearWritePorts',
  'productionWritePorts',
  'resolveWiredGitPath',
  'runAutoFamily',
  'runHint',
] as const;
const ENTRY_IFACES = [
  'AssembleWorkerDeps',
  'AssembleWriteDeps',
  'AutoEntryDeps',
  'RunHintDeps',
] as const;

/** 登记表 1:缝声明(键 = 文件#外层声明.名字,`?` = 可选或带缺省)。需要「生产入口不传」的说明见各入口的调用点登记 */
const SEAM_DECLS: Registry = [
  // W0-51 的两个测试缝:只决定 W4 追加键写不写,不开任何能力;生产调用点(`signals collect` 的 command、L0 的 collect-read)都不传
  ['src/commands/signals-collect.ts#SignalsCollectDeps.phase?', 1],
  ['src/contracts/rsi-phase-caps.ts#assertPhaseCaps.phase', 1],
  ['src/contracts/rsi-phase-caps.ts#assertPhaseCaps.wired?', 1],
  ['src/contracts/rsi-phase-caps.ts#missingPhaseCaps.phase', 1],
  ['src/contracts/rsi-phase-caps.ts#missingPhaseCaps.wired?', 1],
  ['src/contracts/rsi.ts#capabilityAvailable.phase?', 1],
  ['src/contracts/rsi.ts#phaseAtLeast.phase?', 1],
  // W10b M3(W0-53 第 4 条):准入输入收集器与它的生产来源收到的是 `GrowthAssemblyDeps.phase` 同一份
  ['src/rsi/assemble-admission.ts#AdmissionSourceDeps.phase', 1],
  ['src/rsi/assemble-growth.ts#GrowthAssemblyDeps.phase', 1],
  ['src/rsi/assemble-growth.ts#GrowthAssemblyDeps.wired', 1],
  ['src/rsi/assemble-personal.ts#PersonalToolkit.phase', 2],
  ['src/rsi/assemble-personal.ts#StepsAssemblyDeps.phase', 1],
  ['src/rsi/assemble-personal.ts#makeEnvReader.phase', 1],
  ['src/rsi/assemble-worker.ts#AssembleWorkerDeps.phase?', 1],
  ['src/rsi/assemble-worker.ts#AssembleWorkerDeps.wired?', 1],
  ['src/rsi/assemble-worker.ts#breakerDeps.phase', 1],
  ['src/rsi/assemble-write.ts#AssembleWriteDeps.phase?', 1],
  ['src/rsi/assemble-write.ts#consumersFor.wired?', 1],
  ['src/rsi/auto-config.ts#isAutoLoopEffective.phase?', 1],
  ['src/rsi/auto/deps-write.ts#productionClearWritePorts.phase?', 1],
  ['src/rsi/auto/deps-write.ts#productionWritePorts.phase?', 1],
  ['src/rsi/auto/entry.ts#AutoEntryDeps.phase?', 1],
  ['src/rsi/auto/entry.ts#prepare.phase', 1],
  ['src/rsi/auto/git-path.ts#resolveWiredGitPath.wired?', 1],
  // W10b M3(W0-53 第 4.5 条):安装变体与重装提示;生产调用点都不另给相位(前者取缺省,后者取 `AutoStatusOpts.phase`)
  ['src/rsi/auto/hook-action.ts#loopDir.phase', 1],
  ['src/rsi/auto/hook-action.ts#makeVariantOf.phase?', 1],
  ['src/rsi/auto/hook-action.ts#readHookActions.phase', 1],
  ['src/rsi/auto/read/ports.ts#AutoReadPorts.phase', 1],
  ['src/rsi/auto/read/status-keys.ts#AutoStatusKeys.phase', 1],
  ['src/rsi/auto/read/status-keys.ts#autoStatusKeys.phase?', 1],
  ['src/rsi/auto/read/status-keys.ts#offAutoKeys.phase?', 1],
  ['src/rsi/auto/read/status.ts#AutoStatusDoc.phase', 1],
  ['src/rsi/auto/read/status.ts#AutoStatusOpts.phase', 1],
  ['src/rsi/auto/read/status.ts#computeAutoStatus.phase', 1],
  ['src/rsi/canary/admission-inputs.ts#AdmissionReadPorts.phase', 1],
  ['src/rsi/canary/admission-plan.ts#AdmissionPlanInput.phase', 1],
  ['src/rsi/canary/canary-decide.ts#DecideInput.phase', 1],
  ['src/rsi/hint.ts#RunHintDeps.phase?', 1],
  ['src/rsi/personal/breaker.ts#BreakerDeps.phase', 1],
  ['src/rsi/personal/breaker.ts#tripBreaker.phase', 1],
  ['src/rsi/personal/candidate-ports.ts#StepEnv.phase', 1],
  ['src/rsi/personal/clear.ts#ClearDeps.phase', 1],
  ['src/rsi/personal/clear.ts#constEnv.phase', 1],
  ['src/rsi/personal/growth/readers.ts#GrowthReaderSources.phase', 1],
  ['src/rsi/personal/growth/readers.ts#GrowthReaderSources.wired', 1],
  ['src/rsi/personal/rollback-ports.ts#v1PayloadSync.phase', 1],
  ['src/signals/pipeline.ts#PipelineDeps.phase?', 1],
];
/** 登记表 2:入口形参原文与入口依赖接口成员名表 */
const ENTRY_SIGNATURES: Registry = [
  ['src/rsi/assemble-worker.ts#AssembleWorkerDeps{lock,phase,wired}', 1],
  ['src/rsi/assemble-worker.ts#assembleWorkerStage(d: AssembleWorkerDeps = {})', 1],
  [
    'src/rsi/assemble-write.ts#AssembleWriteDeps{cfg,env,gitPath,gitSpawn,home,io,lock,now,onRepoStep,onRollbackStep,phase,repoPath,storeClock}',
    1,
  ],
  ['src/rsi/assemble-write.ts#assembleWriteAdapters(d: AssembleWriteDeps)', 1],
  [
    'src/rsi/assemble-write.ts#consumersFor(wired: ReadonlySet<string> = RSI_PRODUCTION_WIRED_CAPS)',
    1,
  ],
  [
    'src/rsi/auto-config.ts#isAutoLoopEffective(confirmed: boolean, auto: RsiAutoConfig, phase: number = BUILT_PHASE)',
    1,
  ],
  [
    'src/rsi/auto/deps-write.ts#productionClearWritePorts(ctx: RsiEarlyContext, opts: { now?: () => Date; phase?: number } = {})',
    1,
  ],
  [
    'src/rsi/auto/deps-write.ts#productionWritePorts(ctx: RsiEarlyContext, opts: { now?: () => Date; phase?: number } = {})',
    1,
  ],
  ['src/rsi/auto/entry.ts#AutoEntryDeps{now,phase,ports,write}', 1],
  [
    'src/rsi/auto/entry.ts#runAutoFamily(family: AutoFamily, ctx: RsiEarlyContext, deps: AutoEntryDeps = {})',
    1,
  ],
  [
    'src/rsi/auto/git-path.ts#resolveWiredGitPath(wired: ReadonlySet<string> = RSI_PRODUCTION_WIRED_CAPS, resolve: () => Promise<string | null> = () => resolveGitPath())',
    1,
  ],
  [
    'src/rsi/auto/read/status-keys.ts#autoStatusKeys(a: { autoTable: Record<string, unknown> | undefined; stateDoc: RsiStateDoc; io: IoContext; now: Date; phase?: number; })',
    1,
  ],
  ['src/rsi/auto/read/status-keys.ts#offAutoKeys(phase: number = BUILT_PHASE)', 1],
  [
    'src/rsi/hint.ts#RunHintDeps{agentVersion,clockMs,env,home,now,open,phase,probe,random,randomBytes,writeAudit}',
    1,
  ],
  ['src/rsi/hint.ts#runHint(argv: readonly string[], deps: RunHintDeps = {})', 1],
];
/** 登记表 3:入口函数的直接调用点(键 = 文件#函数(实参摘要)) */
const ENTRY_SITES: Registry = [
  [
    'src/rsi/assemble-personal.ts#isAutoLoopEffective(true, resolveAutoConfig(c.sctx.config), phase)',
    1,
  ],
  ['src/rsi/assemble-worker.ts#resolveWiredGitPath()', 1],
  ['src/rsi/assemble-write.ts#consumersFor()', 1],
  // V1.5 `rsi calibrate` 的只读取数:与读侧 `deps.ts` 同形,不传实参(缺省取契约能力集合)
  ['src/rsi/auto/calibrate-source.ts#resolveWiredGitPath()', 1],
  ['src/rsi/auto/commands.ts#productionClearWritePorts(ctx)', 1],
  ['src/rsi/auto/commands.ts#productionWritePorts(ctx)', 1],
  ['src/rsi/auto/commands.ts#runAutoFamily(name, ctx, {})', 1],
  ['src/rsi/auto/deps-write.ts#assembleWriteAdapters({phase: opts.phase ?? BUILT_PHASE})', 2],
  ['src/rsi/auto/deps-write.ts#resolveWiredGitPath()', 1],
  ['src/rsi/auto/deps.ts#resolveWiredGitPath()', 1],
  [
    'src/rsi/auto/hook-action.ts#isAutoLoopEffective(confirmed, resolveAutoConfig(config), phase)',
    1,
  ],
  ['src/rsi/auto/read/status-keys.ts#offAutoKeys(phase)', 1],
  ['src/rsi/canary/admission-inputs.ts#isAutoLoopEffective(confirmed, auto, p.phase)', 1],
  [
    'src/rsi/hint.ts#isAutoLoopEffective(true, resolveAutoConfig(config), deps.phase ?? BUILT_PHASE)',
    // 周报资格(R21-13.2)与 canary 部分各一处,实参相同
    2,
  ],
  ['src/rsi/hint.ts#runHint(ctx.argv, {})', 1],
  ['src/rsi/hook-entry.ts#runHint(shape.rest, {})', 1],
  // 会话授权缺省(R21-2.3):不传相位,取 isAutoLoopEffective 自带的 BUILT_PHASE
  ['src/rsi/session.ts#isAutoLoopEffective(true, resolveAutoConfig(config))', 1],
  ['src/rsi/status.ts#autoStatusKeys({})', 1],
  ['src/rsi/status.ts#offAutoKeys()', 1],
  ['src/rsi/worker-entry.ts#assembleWorkerStage()', 1],
];

/** 登记表 4:缺省取值表达式(`x.phase ?? 缺省` 与缝参数的缺省值);缺省只能是 BUILT_PHASE / RSI_PRODUCTION_WIRED_CAPS / null */
const DEFAULT_EXPRS: Registry = [
  ['src/contracts/rsi-phase-caps.ts#assertPhaseCaps.wired=RSI_PRODUCTION_WIRED_CAPS', 1],
  ['src/contracts/rsi-phase-caps.ts#missingPhaseCaps.wired=RSI_PRODUCTION_WIRED_CAPS', 1],
  ['src/contracts/rsi.ts#capabilityAvailable.phase=BUILT_PHASE', 1],
  ['src/contracts/rsi.ts#phaseAtLeast.phase=BUILT_PHASE', 1],
  ['src/rsi/assemble-worker.ts#d.phase ?? BUILT_PHASE', 1],
  ['src/rsi/assemble-worker.ts#d.wired ?? RSI_PRODUCTION_WIRED_CAPS', 1],
  ['src/rsi/assemble-write.ts#consumersFor.wired=RSI_PRODUCTION_WIRED_CAPS', 1],
  ['src/rsi/assemble-write.ts#d.phase ?? BUILT_PHASE', 1],
  ['src/rsi/auto-config.ts#isAutoLoopEffective.phase=BUILT_PHASE', 1],
  ['src/rsi/auto/deps-write.ts#opts.phase ?? BUILT_PHASE', 2],
  ['src/rsi/auto/entry.ts#deps.phase ?? BUILT_PHASE', 1],
  ['src/rsi/auto/git-path.ts#resolveWiredGitPath.wired=RSI_PRODUCTION_WIRED_CAPS', 1],
  ['src/rsi/auto/hook-action.ts#makeVariantOf.phase=BUILT_PHASE', 1],
  ['src/rsi/auto/read/status-keys.ts#a.phase ?? BUILT_PHASE', 1],
  ['src/rsi/auto/read/status-keys.ts#offAutoKeys.phase=BUILT_PHASE', 1],
  ['src/rsi/hint.ts#deps.phase ?? BUILT_PHASE', 3],
  // 与相位闸无关:清除日志的 journal.phase(字符串相位名)
  ['src/rsi/services/taint.ts#journal?.phase ?? null', 1],
];

let src: Map<string, string>;

/**
 * `src/` 下除 `.ts` 以外的源码扩展名。生产构建(`tsconfig.build.json` 的 include 只有 `src/**` + `*.ts`)只编译 `.ts`,
 * 这些文件既进不了产物也进不了本审计;一旦出现就显式失败(不静默跳过),以免出现「审计看不到、将来被构建纳入」的口径差。
 */
const FOREIGN_SOURCE_EXT = /\.(?:mts|cts|tsx|jsx|js|mjs|cjs)$/;
const foreignSourceFiles = (names: readonly string[]): string[] =>
  names.filter((n) => FOREIGN_SOURCE_EXT.test(n));

async function walk(dir: string, out: string[], foreign: string[]): Promise<void> {
  for (const e of await readDir(dir)) {
    const p = path.join(dir, e.name);
    if (e.isDirectory) await walk(p, out, foreign);
    else if (FOREIGN_SOURCE_EXT.test(e.name)) foreign.push(p);
    else if (/\.ts$/.test(e.name) && !e.name.endsWith('.d.ts')) out.push(p);
  }
}

beforeAll(async () => {
  const files: string[] = [];
  const foreign: string[] = [];
  await walk(path.join(REPO_ROOT, 'src'), files, foreign);
  if (foreign.length > 0) {
    throw new Error(
      `src/ 下出现审计与生产构建都不覆盖的源码扩展名:${foreign.map((f) => path.relative(REPO_ROOT, f)).join(', ')}`,
    );
  }
  const texts = await Promise.all(files.map((f) => readText(f)));
  src = new Map(
    files.map((f, i) => [
      path.relative(REPO_ROOT, f).split(path.sep).join('/'),
      texts[i] as string,
    ]),
  );
}, 120_000);

/** 真实 `src` 再加一个额外文件 */
function plus(rel: string, text: string): Sources {
  const m = new Map(src);
  m.set(rel, text);
  return m;
}

/** 在 `rel` 的文本里把 `from` 换成 `to`(必须恰好命中一次),返回改写后的整份 `src` */
function mutated(rel: string, from: string, to: string): Sources {
  const text = src.get(rel);
  expect(text, rel).toBeDefined();
  const t = text as string;
  expect(t.split(from).length - 1, `${rel}: ${from}`).toBe(1);
  const m = new Map(src);
  m.set(rel, t.replace(from, to));
  return m;
}

const DECL_KEYS = expandRegistry(SEAM_DECLS);
const SIG_KEYS = expandRegistry(ENTRY_SIGNATURES);
const SITE_KEYS = expandRegistry(ENTRY_SITES);
const DEFAULT_KEYS = expandRegistry(DEFAULT_EXPRS);

describe('M13-8 不可绕:登记表自身', () => {
  it('三张登记表无重复键、次数为正整数、且非空(防止清空登记表来「通过」)', () => {
    for (const reg of [SEAM_DECLS, ENTRY_SIGNATURES, ENTRY_SITES, DEFAULT_EXPRS]) {
      expect(registryProblems(reg)).toEqual([]);
      expect(reg.length).toBeGreaterThan(0);
    }
  });
  it('负例:登记表重复列键 / 次数为 0 / 次数非整数 → 报问题;`duplicates` 找出重复项', () => {
    expect(
      registryProblems([
        ['a', 1],
        ['a', 1],
      ]),
    ).toEqual(['重复键 a']);
    expect(registryProblems([['b', 0]])).toEqual(['次数非法 b = 0']);
    expect(registryProblems([['c', 1.5]])).toEqual(['次数非法 c = 1.5']);
    expect(duplicates(['a', 'b', 'a', 'a'])).toEqual(['a']);
    expect(expandRegistry([['k', 2]])).toEqual(['k', 'k']);
  });
  it('登记表里没有直接设定相位 / 能力集合的字面量(供值封闭对登记文本同样成立)', () => {
    for (const k of SITE_KEYS) {
      expect(k, k).not.toMatch(/\b(?:phase|wired): (?:\d|new Set|\[|\{)/);
    }
  });
});

describe('M13-8 不可绕:缝白名单(AST 枚举 src/ 与登记表逐项相等)', () => {
  it('src/ 里全部相位 / 能力集合承载声明 = 登记表(多一项 / 少一项 / 重复都红)', () => {
    const d = multisetDiff(seamDecls(src), DECL_KEYS);
    expect(d).toEqual({ missing: [], extra: [] });
  });
  it('入口函数形参原文与入口依赖接口成员名表 = 登记表', () => {
    const d = multisetDiff(entrySignatures(src, ENTRY_FNS, ENTRY_IFACES), SIG_KEYS);
    expect(d).toEqual({ missing: [], extra: [] });
  });

  it('负例:新增可选缝(`gatePhase?: number`)→ 缝枚举多出一项;入口接口成员名表同时变化', () => {
    const m = mutated(
      'src/rsi/assemble-worker.ts',
      '  readonly wired?: ReadonlySet<string>;',
      '  readonly wired?: ReadonlySet<string>;\n  readonly gatePhase?: number;',
    );
    expect(multisetDiff(seamDecls(m), DECL_KEYS).extra).toEqual([
      'src/rsi/assemble-worker.ts#AssembleWorkerDeps.gatePhase?',
    ]);
    expect(multisetDiff(entrySignatures(m, ENTRY_FNS, ENTRY_IFACES), SIG_KEYS).extra.length).toBe(
      1,
    );
  });
  it('负例:缝改名成不匹配名字(`phase?` → `ph?`)→ 缝枚举少一项、入口接口成员名表变化(名字规避被接口表兜住)', () => {
    const m = mutated('src/rsi/auto/entry.ts', '  phase?: number;', '  ph?: number;');
    expect(multisetDiff(seamDecls(m), DECL_KEYS).missing).toEqual([
      'src/rsi/auto/entry.ts#AutoEntryDeps.phase?',
    ]);
    expect(multisetDiff(entrySignatures(m, ENTRY_FNS, ENTRY_IFACES), SIG_KEYS).extra.length).toBe(
      1,
    );
  });
  it('负例:可选缝改成必填(`phase?: number` → `phase: number`)→ 键变化', () => {
    const m = mutated('src/rsi/hint.ts', '  phase?: number;', '  phase: number;');
    const d = multisetDiff(seamDecls(m), DECL_KEYS);
    expect(d.missing).toEqual(['src/rsi/hint.ts#RunHintDeps.phase?']);
    expect(d.extra).toEqual(['src/rsi/hint.ts#RunHintDeps.phase']);
  });
  it('负例:入口多一个必填形参(`assembleWriteAdapters(d, phase: number)`)→ 入口形参登记变化', () => {
    const m = mutated(
      'src/rsi/assemble-write.ts',
      'export async function assembleWriteAdapters(d: AssembleWriteDeps)',
      'export async function assembleWriteAdapters(d: AssembleWriteDeps, phase: number)',
    );
    expect(multisetDiff(entrySignatures(m, ENTRY_FNS, ENTRY_IFACES), SIG_KEYS).extra.length).toBe(
      1,
    );
    expect(multisetDiff(seamDecls(m), DECL_KEYS).extra).toEqual([
      'src/rsi/assemble-write.ts#assembleWriteAdapters.phase',
    ]);
  });
});

describe('M13-8 不可绕:入口函数引用与调用点(调用图断言)', () => {
  it('src/ 里入口函数的每一处引用都是「声明 / 无改名 import / 直接调用」:没有别名、再导出、函数值、字符串键', () => {
    expect(entryUses(src, ENTRY_FNS).escapes).toEqual([]);
  });
  it('直接调用点(含实参摘要)= 登记表;新增 / 改写 / 删除调用点都红', () => {
    const d = multisetDiff(
      entryUses(src, ENTRY_FNS).sites.map((s) => s.key),
      SITE_KEYS,
    );
    expect(d).toEqual({ missing: [], extra: [] });
  });
  it('供值表达式封闭:给入口供相位 / 能力集合的只有另一个缝的读取(x.phase / phase / wired)或加 `?? BUILT_PHASE` 的缺省', () => {
    expect(supplyViolations(entryUses(src, ENTRY_FNS).sites)).toEqual([]);
  });
  it('生产入口 `worker-entry` 调 assembleWorkerStage 不带任何实参(缺省取契约集合与 BUILT_PHASE)', () => {
    const keys = entryUses(src, ENTRY_FNS).sites.map((s) => s.key);
    expect(keys.filter((k) => k.includes('#assembleWorkerStage('))).toEqual([
      'src/rsi/worker-entry.ts#assembleWorkerStage()',
    ]);
  });

  it('负例:别名调用(`const f = assembleWorkerStage; f({ phase: 1 })`)→ 逃逸', () => {
    const fx = new Map([
      [
        'src/x.ts',
        "import { assembleWorkerStage } from './assemble-worker.js';\nconst f = assembleWorkerStage;\nf({ phase: 1 });\n",
      ],
    ]);
    expect(entryUses(fx, ENTRY_FNS).escapes).toEqual([
      'src/x.ts#assembleWorkerStage:value(VariableDeclaration)',
    ]);
  });
  it('负例:import 改名 / 再导出 / 字符串键访问 / 当回调传递 → 各一条逃逸', () => {
    const fx = new Map([
      ['src/a.ts', "import { assembleWriteAdapters as w } from './assemble-write.js';\nw({});\n"],
      [
        'src/b.ts',
        "export { assembleWorkerStage } from './assemble-worker.js';\nexport { runHint };\n",
      ],
      ['src/c.ts', "import * as m from './hint.js';\nm['runHint'](['x']);\n"],
      ['src/e.ts', "import * as m from './hint.js';\nm[`runHint`](['x']);\n"],
      ['src/d.ts', 'list.map(offAutoKeys);\n'],
    ]);
    const esc = entryUses(fx, ENTRY_FNS).escapes;
    expect(esc).toContain('src/a.ts#assembleWriteAdapters:import-alias');
    expect(esc).toContain('src/b.ts#assembleWorkerStage:re-export');
    expect(esc).toContain('src/b.ts#runHint:re-export');
    expect(esc).toContain('src/c.ts#runHint:string-key');
    expect(esc).toContain('src/e.ts#runHint:string-key');
    expect(esc).toContain('src/d.ts#offAutoKeys:value(CallExpression)');
  });
  it('负例:生产入口塞字面量(`assembleWorkerStage({ phase: 1 })` / `runHint(..., { phase: 1 })`)→ 调用点登记变化 + 供值不封闭', () => {
    const m = mutated(
      'src/rsi/worker-entry.ts',
      'assembleWorkerStage()',
      'assembleWorkerStage({ phase: 1 })',
    );
    const u = entryUses(m, ENTRY_FNS);
    expect(
      multisetDiff(
        u.sites.map((s) => s.key),
        SITE_KEYS,
      ).extra,
    ).toEqual(['src/rsi/worker-entry.ts#assembleWorkerStage({phase: 1})']);
    expect(supplyViolations(u.sites).length).toBe(1);
    const h = mutated(
      'src/rsi/hook-entry.ts',
      'runHint(shape.rest, { env })',
      'runHint(shape.rest, { env, phase: 1 })',
    );
    expect(supplyViolations(entryUses(h, ENTRY_FNS).sites).length).toBe(1);
  });
  it('负例:变量 / 展开 / 简写供值(`const opts = { phase: 1 }; runHint(argv, opts)`、`{ ...opts }`、`{ phase }`)→ 调用点登记变化;展开与简写同时供值不封闭', () => {
    const base = 'src/rsi/hook-entry.ts';
    for (const [to, bad] of [
      ['runHint(shape.rest, opts)', false],
      ['runHint(shape.rest, { ...opts })', true],
      ['runHint(shape.rest, { phase })', true],
      ["runHint(shape.rest, { ['pha' + 'se']: 1 })", true],
    ] as const) {
      const m = mutated(base, 'runHint(shape.rest, { env })', to);
      const u = entryUses(m, ENTRY_FNS);
      expect(
        multisetDiff(
          u.sites.map((s) => s.key),
          SITE_KEYS,
        ).extra.length,
        to,
      ).toBe(1);
      expect(supplyViolations(u.sites).length > 0, to).toBe(bad);
    }
  });
  it("负例:整模块再导出(`export * from './hint.js'` / `export * as ns from ...`)→ 逃逸(入口不经入口名节点冒出来)", () => {
    for (const code of [
      "export * from './hint.js';\n",
      "export * as h from './auto/entry.js';\n",
    ]) {
      const esc = entryUses(plus('src/z.ts', code), ENTRY_FNS).escapes;
      expect(esc.filter((e) => e.startsWith('src/z.ts#export-star:')).length, code).toBe(1);
    }
    // 对照:不相干模块的 `export *` 不被误报(契约桶文件本来就在 src/ 里,真实 src 的逃逸清单为空)
    expect(
      entryUses(plus('src/z.ts', "export * from './common.js';\n"), ENTRY_FNS).escapes,
    ).toEqual([]);
  });
  it("负例:对模块命名空间值的非字面量计算键访问(`m[`run${'Hint'}`](…)`、`(await import(…))[k]`)→ 保守逃逸;字面量键访问不受影响", () => {
    const cases = [
      "import * as m from './hint.js';\nm[`run${'Hint'}`](['x'], { phase: 1 });\n",
      "const m = await import('./hint.js');\nconst k = 'run' + 'Hint';\nm[k](['x'], { phase: 1 });\n",
      "(await import('./hint.js'))[pick()](['x']);\n",
    ];
    for (const code of cases) {
      const esc = entryUses(plus('src/y.ts', code), ENTRY_FNS).escapes;
      expect(esc, code).toEqual(['src/y.ts#namespace:computed-key']);
    }
    const ok = "import * as m from './hint.js';\nm['other'];\n";
    expect(entryUses(plus('src/y.ts', ok), ENTRY_FNS).escapes).toEqual([]);
  });
  it('负例:契约目录内的同名错绑(从 ../contracts/local-phase.js 导入、或契约目录里再声明同名常量)→ 绑定审计红', () => {
    const w = 'src/rsi/assemble-worker.ts';
    const wrong = plus('src/contracts/local-phase.ts', 'export const BUILT_PHASE = 2;\n');
    const rebound = new Map(wrong);
    rebound.set(
      w,
      (rebound.get(w) ?? '').replace(
        "import { BUILT_PHASE, RsiStateSchema, phaseAtLeast, type RsiState } from '../contracts/rsi.js';",
        "import { RsiStateSchema, phaseAtLeast, type RsiState } from '../contracts/rsi.js';\nimport { BUILT_PHASE } from '../contracts/local-phase.js';",
      ),
    );
    const v = defaultBindingViolations(rebound);
    expect(v).toContain(`${w}#BUILT_PHASE:not-imported-from-contracts`);
    expect(v).toContain(
      'contracts#BUILT_PHASE:declarations=src/contracts/local-phase.ts,src/contracts/rsi.ts',
    );
    // 同 basename、不同目录的错绑:`src/rsi/contracts/rsi.ts` 与 `src/contracts/alternate/rsi.ts` 都不是权威文件
    for (const [alt, spec] of [
      ['src/rsi/contracts/rsi.ts', './contracts/rsi.js'],
      ['src/contracts/alternate/rsi.ts', '../contracts/alternate/rsi.js'],
    ] as const) {
      const m = new Map(plus(alt, 'const higher = 2;\nexport { higher as BUILT_PHASE };\n'));
      m.set(
        w,
        (m.get(w) ?? '').replace(
          "import { BUILT_PHASE, RsiStateSchema, phaseAtLeast, type RsiState } from '../contracts/rsi.js';",
          `import { RsiStateSchema, phaseAtLeast, type RsiState } from '../contracts/rsi.js';\nimport { BUILT_PHASE } from '${spec}';`,
        ),
      );
      expect(defaultBindingViolations(m), alt).toContain(
        `${w}#BUILT_PHASE:not-imported-from-contracts`,
      );
    }
  });
  it('负例:动态导入直接使用(无中间变量)→ 命名空间整体逸出;直接取成员与解构不算', () => {
    for (const code of [
      "use(await import('./hint.js'));\n",
      "import('./hint.js').then((m) => m.x);\n",
      'use(await import(`./hint.js`));\n',
      "const { [pick()]: f } = await import('./hint.js');\n",
      "const f = async () => (await import('./hint.js'));\n",
    ]) {
      const esc = entryUses(plus('src/q.ts', code), ENTRY_FNS).escapes;
      expect(esc, code).toContain('src/q.ts#namespace:inline-import-escape');
    }
    const ok =
      "const { runHint } = await import('./hint.js');\n(await import('./hint.js')).other;\n";
    expect(
      entryUses(plus('src/q.ts', ok), ENTRY_FNS).escapes.filter((e) =>
        e.startsWith('src/q.ts#namespace:inline'),
      ),
    ).toEqual([]);
  });
  it("负例:内联动态导入的元素访问 `['then']` 与 `.then` 同一规则 → 逸出(回调拿到整个命名空间,可经剩余解构带出入口);其它字面量键不误报", () => {
    for (const code of [
      "void import('./hint.js')['then'](({ showCount, ...rest }) => rest);\n",
      'void import(`./hint.js`)[`then`]((m) => m);\n',
      "void (import('./hint.js'))['then']((m) => m);\n",
    ]) {
      const esc = entryUses(plus('src/q.ts', code), ENTRY_FNS).escapes;
      expect(esc, code).toContain('src/q.ts#namespace:inline-import-escape');
    }
    for (const code of [
      "import('./hint.js')['other'];\n",
      "(await import('./hint.js'))[`other`];\n",
      "const { showCount } = await import('./hint.js');\n",
    ]) {
      expect(
        entryUses(plus('src/q.ts', code), ENTRY_FNS).escapes.filter((e) =>
          e.startsWith('src/q.ts'),
        ),
        code,
      ).toEqual([]);
    }
  });
  it("负例:先存 Promise 再 `.then` / `['then']`(`const pending = import(…); pending['then'](cb)`)→ 同一规则逸出;await 后的命名空间与普通成员访问不误报", () => {
    for (const code of [
      "const pending = import('./hint.js');\npending['then'](({ showCount, ...rest }) => rest);\n",
      "const pending = import('./hint.js');\npending.then((m) => m);\n",
      "const pending = import('./hint.js');\npending[`then`]((m) => m);\n",
    ]) {
      const esc = entryUses(plus('src/q.ts', code), ENTRY_FNS).escapes;
      expect(esc, code).toContain('src/q.ts#namespace:promise-then:pending');
    }
    for (const code of [
      "const ns = await import('./hint.js');\nns.then;\nns.other;\n",
      "const pending = import('./hint.js');\npending.catch(() => 0);\n",
      "const pending = import('./common.js');\npending.then((m) => m);\n",
    ]) {
      expect(
        entryUses(plus('src/q.ts', code), ENTRY_FNS).escapes.filter((e) =>
          e.startsWith('src/q.ts'),
        ),
        code,
      ).toEqual([]);
    }
  });
  it('负例:类型限定的导入 / 导出说明符不产生运行时绑定,不报别名 / 再导出;值形式的同类写法仍报', () => {
    for (const code of [
      "import type { runHint as RunHint } from './hint.js';\n",
      "import { type runHint as RunHint } from './hint.js';\n",
      "export type { runHint } from './hint.js';\n",
      "export { type runHint } from './hint.js';\n",
    ]) {
      expect(
        entryUses(plus('src/rx-t.ts', code), ENTRY_FNS).escapes.filter((e) =>
          e.startsWith('src/rx-t.ts'),
        ),
        code,
      ).toEqual([]);
    }
    const alias = entryUses(
      plus('src/rx-t.ts', "import { runHint as RunHint } from './hint.js';\n"),
      ENTRY_FNS,
    ).escapes;
    expect(alias).toContain('src/rx-t.ts#runHint:import-alias');
    const reexp = entryUses(
      plus('src/rx-t.ts', "export { runHint } from './hint.js';\n"),
      ENTRY_FNS,
    ).escapes;
    expect(reexp).toContain('src/rx-t.ts#runHint:re-export');
  });
  it('负例:非字面量动态导入被导出(直接导出 / 先存局部再导出 / 默认导出)→ 第一跳报 exported-unknown,下游转手 + 剩余解构的组合不再漏;不导出的未知导入与字面量的无关模块不误报', () => {
    const files = (o: Record<string, string>): Sources => {
      const m = new Map(src);
      for (const [k, v] of Object.entries(o)) m.set(k, v);
      return m;
    };
    // 跨文件组合:转手模块导出来源不可知的命名空间,下游对它做剩余解构再用字符串键调用
    const chain = entryUses(
      files({
        'src/rx-b.ts':
          "const spec = './hint.js';\nexport const ns = (await import(spec)) as typeof import('./hint.js');\n",
        'src/rx-c.ts':
          "import { ns } from './rx-b.js';\nconst { ...rest } = ns;\nconst key = ('run' + 'Hint') as 'runHint';\nvoid rest[key](['x'], { phase: 1 });\n",
      }),
      ENTRY_FNS,
    ).escapes;
    expect(chain).toContain('src/rx-b.ts#namespace:exported-unknown');
    for (const code of [
      'const spec = pick();\nconst ns = await import(spec);\nexport { ns };\n',
      'const spec = pick();\nconst ns = await import(spec);\nexport { ns as other };\n',
      'const spec = pick();\nconst ns = await import(spec);\nexport default ns;\n',
      'const spec = pick();\nexport const { a } = await import(spec);\n',
      'export const ns = await import(`./${pick()}.js`);\n',
      'const spec = pick();\nexport default await import(spec);\n',
    ]) {
      const esc = entryUses(plus('src/rx-b.ts', code), ENTRY_FNS).escapes;
      expect(esc, code).toContain('src/rx-b.ts#namespace:exported-unknown');
    }
    for (const code of [
      // 不导出:只在本文件内按点号取值
      'const spec = pick();\nconst ns = await import(spec);\nns.other;\n',
      // 导出的是字面量的无关模块
      "export const lazy = await import('./common.js');\n",
      // 类型导出不产生运行时值
      'const spec = pick();\nconst ns = await import(spec);\nexport type { ns };\n',
    ]) {
      expect(
        entryUses(plus('src/rx-b.ts', code), ENTRY_FNS).escapes.filter((e) =>
          e.startsWith('src/rx-b.ts'),
        ),
        code,
      ).toEqual([]);
    }
  });
  it("负例:非字面量动态导入经 `then` 转手(`['then']` / `.then` / 模板键 / 先存局部 / 两步传染 / 默认导出 / 立即调用 / 包进别的调用)被导出 → 第一跳报 exported-unknown;不导出、函数内使用、`catch` 不误报", () => {
    for (const code of [
      "export const bridge = import(spec)['then'](({ ...rest }) => rest);\n",
      'export const bridge = import(spec).then(({ ...rest }) => rest);\n',
      'export const bridge = import(spec)[`then`]((m) => m);\n',
      'export const bridge = (await import(spec))["then"]((m) => m);\n',
      'const p = import(spec).then((m) => m);\nexport { p };\n',
      'const p = import(spec).then((m) => m);\nexport { p as q };\n',
      'const p = import(spec).then((m) => m);\nexport default p;\n',
      'export default import(spec).then((m) => m);\n',
      "const pending = import(spec);\nexport const b = pending['then']((m) => m);\n",
      'const a = import(spec);\nconst b = a.then((m) => m);\nexport { b as c };\n',
      'export const b = Promise.resolve(import(spec)).then((m) => m);\n',
      'export const b = (() => import(spec))();\n',
      'export const b = (async () => (await import(spec)))();\n',
      'export const b = import(spec).catch(h).then((m) => m);\n',
      // 立即调用的函数外面再包类型擦除的包装(`!` / `as`)同样要看到函数体
      'export const selected = ((async () => (await import(spec)).default)!)();\n',
      'export const sel2 = ((() => import(spec)) as () => unknown)();\n',
      'export const { x } = await import(spec).then((m) => m);\n',
    ]) {
      const esc = entryUses(
        plus('src/rx-b.ts', `const spec = pick();\n${code}`),
        ENTRY_FNS,
      ).escapes;
      expect(esc, code).toContain('src/rx-b.ts#namespace:exported-unknown');
    }
    // 解构绑定继承来源不可知:取走的名字再导出同样第一跳报
    for (const code of [
      'const { default: selected } = await import(spec);\nexport { selected };\n',
      'const { default: selected } = await import(spec);\nexport default selected;\n',
      'const { a, b: [c] } = await import(spec);\nexport { c };\n',
      'const { x } = await import(spec);\nconst y = x;\nexport { y as z };\n',
    ]) {
      const esc = entryUses(
        plus('src/rx-b.ts', `const spec = pick();\n${code}`),
        ENTRY_FNS,
      ).escapes;
      expect(esc, code).toContain('src/rx-b.ts#namespace:exported-unknown');
    }
    // 存档 Promise 的 `.catch` / `.finally` 派生绑定仍携带命名空间:再 `.then` / `await` 后当值用
    for (const [head, use, label] of [
      [
        'const p = import(spec);\n',
        'const q = p.catch(h);\nq.then(({ ...rest }) => rest);\n',
        'promise-then:q',
      ],
      [
        "const p = import('./hint.js');\n",
        "const q = p.finally(g);\nq['then']((m) => m);\n",
        'promise-then:q',
      ],
      ['const p = import(spec);\n', 'const m = await p.catch(h);\nuse(m);\n', 'escapes-as-value:m'],
      [
        "const p = import('./hint.js');\n",
        'const m = await p.catch(h).finally(g);\nconst { [k]: f } = m;\n',
        'escapes-as-value:m',
      ],
    ] as const) {
      const esc = entryUses(
        plus('src/rx-b.ts', `const spec = pick();\n${head}${use}`),
        ENTRY_FNS,
      ).escapes;
      expect(esc, head + use).toContain(`src/rx-b.ts#namespace:${label}`);
    }
    // 来源不可知的命名空间与来源可知的入口命名空间走同一套值使用判定
    for (const code of [
      'async function g() {\n  const ns = await import(spec);\n  return ns;\n}\n',
      'const ns = await import(spec);\nuse(ns);\n',
      'const ns = await import(spec);\nconst { [k]: f } = ns;\n',
      'const ns = await import(spec);\nconst alias = ns;\n',
    ]) {
      const esc = entryUses(
        plus('src/rx-b.ts', `const spec = pick();\n${code}`),
        ENTRY_FNS,
      ).escapes;
      expect(esc, code).toContain('src/rx-b.ts#namespace:escapes-as-value:ns');
    }
    // 存档 Promise 经 catch / finally 转手后再 then(来源不可知与来源可知同一规则)
    for (const [head, nm] of [
      ['const pending = import(spec);\n', 'pending'],
      ["const pending = import('./hint.js');\n", 'pending'],
    ] as const) {
      for (const use of [
        'pending.finally(cleanup).then(({ ...rest }) => rest);\n',
        "pending.catch(h)['then']((m) => m);\n",
        '(pending.catch(h)).then((m) => m);\n',
        'pending.catch(h).finally(g).then((m) => m);\n',
        'void (await pending.catch(h))[key]();\n',
        'const got = await pending.finally(g);\n',
      ]) {
        const esc = entryUses(
          plus('src/rx-b.ts', `const spec = pick();\n${head}${use}`),
          ENTRY_FNS,
        ).escapes;
        expect(esc, head + use).toContain(`src/rx-b.ts#namespace:promise-then:${nm}`);
      }
    }
    // 内联的 then / catch / finally(不导出)与返回:来源不可知时与字面量来源同一规则,在导入点就报
    for (const code of [
      "void import(spec)['then'](({ ...rest }) => rest);\n",
      'void import(spec).then((m) => m);\n',
      'void import(spec).catch(h).then((m) => m);\n',
      'void import(spec).finally(h);\n',
      'export function load() {\n  return import(spec);\n}\n',
      'export const lazy = () => import(spec);\n',
      'use(await import(spec));\n',
    ]) {
      const esc = entryUses(
        plus('src/rx-b.ts', `const spec = pick();\n${code}`),
        ENTRY_FNS,
      ).escapes;
      expect(esc, code).toContain('src/rx-b.ts#namespace:inline-import-escape');
    }
    // 字面量来源 + `.catch` 后再 `.then`:同样逸出;`.catch` 单独对来源不可知的存档 Promise 不报
    const catchThen = entryUses(
      plus('src/rx-b.ts', "void import('./hint.js').catch(h).then(({ ...rest }) => rest);\n"),
      ENTRY_FNS,
    ).escapes;
    expect(catchThen).toContain('src/rx-b.ts#namespace:inline-import-escape');
    // 来源不可知的存档 Promise 上的 then:与来源可知同一规则(promise-then)
    const stored = entryUses(
      plus(
        'src/rx-b.ts',
        "const pending = import(spec);\npending['then'](({ ...rest }) => rest);\n",
      ),
      ENTRY_FNS,
    ).escapes;
    expect(stored).toContain('src/rx-b.ts#namespace:promise-then:pending');
    for (const code of [
      // 函数体内使用、不把命名空间带出函数
      'export const f = async () => {\n  const m = await import(spec);\n  return m.x;\n};\n',
      // 只在本文件按点号取成员
      'const ns = await import(spec);\nexport const y = 1;\nns.other;\n',
      // 存档 Promise 只 catch / finally(结果没有再被转手,没有回调拿到命名空间)
      'const pending = import(spec);\npending.catch(() => 0);\n',
      'const pending = import(spec);\npending.catch(h).finally(g);\n',
      'const p = import(spec);\nconst q = p.catch(h);\nq.catch(g);\n',
      // 解构取走的名字不导出
      'const { default: selected } = await import(spec);\nselected.go();\n',
      // 类型导出不产生运行时值
      'const ns = await import(spec);\nexport type { ns };\nexport { type ns as t };\n',
      // 字面量的无关模块照常 then
      "void import('./common.js').then((m) => m);\nexport const z = import('./common.js').then((m) => m);\n",
      // 类型位置里引用被传染的局部不产生运行时导出值
      'const ns = await import(spec);\nexport const absent = null as typeof ns | null;\nexport const cnt = 0 as (typeof ns extends unknown ? number : never);\n',
      // 导出里只是同名的属性名,不是被传染的局部
      'const ns = await import(spec);\nexport const o = { ns: 1 };\nexport const q = o.ns;\n',
    ]) {
      expect(
        entryUses(plus('src/rx-b.ts', `const spec = pick();\n${code}`), ENTRY_FNS).escapes.filter(
          (e) => e.startsWith('src/rx-b.ts'),
        ),
        code,
      ).toEqual([]);
    }
  });
  it('负例:纯类型命名空间引用不是运行时逸出(`import type * as h` + `typeof h` / `typeof h.x` / `h.T`);值用法与类型用法并存时仍报', () => {
    for (const code of [
      "import type * as h from './hint.js';\ntype HintModule = typeof h;\nlet x: h.RunHintDeps;\n",
      "import * as h from './hint.js';\ntype M = typeof h;\ntype R = typeof h.runHint;\nlet d: h.RunHintDeps;\n",
    ]) {
      expect(
        entryUses(plus('src/rx-t.ts', code), ENTRY_FNS).escapes.filter((e) =>
          e.startsWith('src/rx-t.ts'),
        ),
        code,
      ).toEqual([]);
    }
    const mixed = "import * as h from './hint.js';\ntype M = typeof h;\nuse(h);\n";
    expect(entryUses(plus('src/rx-t.ts', mixed), ENTRY_FNS).escapes).toContain(
      'src/rx-t.ts#namespace:escapes-as-value:h',
    );
    // `import x = h.runHint` 是值别名(限定名但不在类型位置)→ 仍逸出
    const alias = "import * as h from './hint.js';\nimport x = h.runHint;\n";
    expect(entryUses(plus('src/rx-t.ts', alias), ENTRY_FNS).escapes).toContain(
      'src/rx-t.ts#namespace:escapes-as-value:h',
    );
  });
  it('负例:`export const { helper } = ns` 只导出无关成员不报命名空间逸出;导出的解构取走入口 / 剩余元素带出入口仍报', () => {
    const only = "import * as ns from './hint.js';\nexport const { showCount } = ns;\n";
    expect(
      entryUses(plus('src/rx-h.ts', only), ENTRY_FNS).escapes.filter((e) =>
        e.startsWith('src/rx-h.ts'),
      ),
    ).toEqual([]);
    const takes = entryUses(
      plus('src/rx-h.ts', "import * as ns from './hint.js';\nexport const { runHint } = ns;\n"),
      ENTRY_FNS,
    ).escapes;
    expect(takes).toContain('src/rx-h.ts#namespace:export-destructure');
    const rest = entryUses(
      plus(
        'src/rx-h.ts',
        "import * as ns from './hint.js';\nexport const { showCount, ...r } = ns;\n",
      ),
      ENTRY_FNS,
    ).escapes;
    expect(rest).toContain('src/rx-h.ts#namespace:rest-destructure');
    const computed = entryUses(
      plus('src/rx-h.ts', "import * as ns from './hint.js';\nexport const { [pick()]: f } = ns;\n"),
      ENTRY_FNS,
    ).escapes;
    expect(computed).toContain('src/rx-h.ts#namespace:escapes-as-value:ns');
  });
  it('负例:re-export 链(转手模块再被导出 / 导入)→ 沿链报出,第一跳之外的后续跳同样逃逸;不相干链不误报', () => {
    const files = (o: Record<string, string>): Sources => {
      const m = new Map(src);
      for (const [k, v] of Object.entries(o)) m.set(k, v);
      return m;
    };
    // 链 A:命名再导出 → 再被命名再导出
    const a = entryUses(
      files({
        'src/rx-b.ts': "export { runHint as go } from './hint.js';\n",
        'src/rx-c.ts': "export { go } from './rx-b.js';\n",
      }),
      ENTRY_FNS,
    ).escapes;
    expect(a).toContain('src/rx-b.ts#runHint:re-export');
    expect(a).toContain('src/rx-c.ts#re-export-chain:rx-b');
    // 链 B:先 import 再 export(改名)→ 第三方命名导入转手模块后调用
    const b = entryUses(
      files({
        'src/rx-b.ts': "import { runHint } from './hint.js';\nexport { runHint as go };\n",
        'src/rx-c.ts': "import { go } from './rx-b.js';\ngo(['x'], { phase: 1 });\n",
      }),
      ENTRY_FNS,
    ).escapes;
    expect(b).toContain('src/rx-c.ts#re-export-chain:rx-b');
    // 链 C:转手模块只用导出的解构声明(入口名不改名,第一跳本身不被逐引用规则抓到)→ 整模块再导出 / 命名空间逸出仍被抓
    const c = entryUses(
      files({
        'src/rx-b.ts': "export const { runHint } = await import('./hint.js');\n",
        'src/rx-c.ts': "export * from './rx-b.js';\n",
        'src/rx-d.ts': "import * as m from './rx-b.js';\nuse(m);\n",
      }),
      ENTRY_FNS,
    ).escapes;
    expect(c).toContain('src/rx-b.ts#namespace:export-destructure');
    expect(c).toContain('src/rx-c.ts#export-star:rx-b');
    expect(c).toContain('src/rx-d.ts#namespace:escapes-as-value:m');
    // 链 D:三跳 `export *`
    const d = entryUses(
      files({
        'src/rx-b.ts': "export * from './hint.js';\n",
        'src/rx-c.ts': "export * from './rx-b.js';\n",
        'src/rx-d.ts': "export * from './rx-c.js';\n",
      }),
      ENTRY_FNS,
    ).escapes;
    for (const f of ['rx-b:hint', 'rx-c:rx-b', 'rx-d:rx-c']) {
      const [from, to] = f.split(':');
      expect(d, f).toContain(`src/${from}.ts#export-star:${to}`);
    }
    // 对照:与入口无关的链(含从无关模块的命名导出 / 导入)不误报
    const ok = entryUses(
      files({
        'src/rx-b.ts': "export { other } from './common.js';\nexport * from './common.js';\n",
        'src/rx-c.ts': "import { other } from './rx-b.js';\nexport { other };\n",
      }),
      ENTRY_FNS,
    ).escapes;
    expect(ok).toEqual([]);
    // 对照:同源模块只转手无关导出 / 纯类型(`showCount`、`export type`、`import type`)→ 不误报
    const unrelated = entryUses(
      files({
        'src/rx-b.ts':
          "export { showCount } from './hint.js';\nexport type { RunHintDeps } from './hint.js';\n",
        'src/rx-c.ts':
          "import { showCount } from './rx-b.js';\nimport type { RunHintDeps } from './rx-b.js';\nshowCount(1);\n",
      }),
      ENTRY_FNS,
    ).escapes;
    expect(unrelated).toEqual([]);
    // 默认导出链:入口以 default 导出,转手模块 `export { default }`,消费端默认导入
    const dflt = entryUses(
      files({
        'src/rx-a.ts': 'export default function runHint() {}\n',
        'src/rx-b.ts': "export { default } from './rx-a.js';\n",
        'src/rx-c.ts': "import go from './rx-b.js';\ngo();\n",
      }),
      ENTRY_FNS,
    ).escapes;
    expect(dflt).toContain('src/rx-c.ts#re-export-chain:rx-b');
    // 默认导出链(转手用 `export default <导入名>`):带出名 default 只能从这条导出赋值得到
    const dfltAssign = entryUses(
      files({
        'src/rx-b.ts': "import { runHint } from './hint.js';\nexport default runHint;\n",
        'src/rx-c.ts': "import go from './rx-b.js';\ngo();\n",
      }),
      ENTRY_FNS,
    ).escapes;
    expect(dfltAssign).toContain('src/rx-c.ts#re-export-chain:rx-b');
    // 默认导入链:转手模块先默认导入(改名)再命名导出,来源名 default 只能从默认导入子句得到
    const dfltImport = entryUses(
      files({
        'src/rx-a.ts': 'export default function runHint() {}\n',
        'src/rx-b.ts': "import go from './rx-a.js';\nexport { go };\n",
        'src/rx-c.ts': "import { go } from './rx-b.js';\ngo();\n",
      }),
      ENTRY_FNS,
    ).escapes;
    expect(dfltImport).toContain('src/rx-c.ts#re-export-chain:rx-b');
    // 对照:无关模块的计算键解构不凭空生成传播链,下游正常导入同名成员不误报
    const unrelatedKey = entryUses(
      files({
        'src/rx-b.ts':
          "const key = 'helper' as const;\nexport const { [key]: helper } = await import('./helpers.js');\n",
        'src/rx-c.ts': "import { helper } from './rx-b.js';\nhelper();\n",
      }),
      ENTRY_FNS,
    ).escapes;
    expect(unrelatedKey.filter((e) => e.startsWith('src/rx-'))).toEqual([]);
    // 对照:纯类型星号再导出不转出运行时值 → 不误报
    expect(
      entryUses(plus('src/rx-t.ts', "export type * from './hint.js';\n"), ENTRY_FNS).escapes,
    ).toEqual([]);
    // 对照:纯类型命名空间导入不是运行时命名空间,同名的局部值当参数传出不误报
    expect(
      entryUses(
        plus(
          'src/rx-t.ts',
          "import type * as h from './hint.js';\nexport type T = h.RunHintDeps;\nexport const f = (h: string): void => use(h);\n",
        ),
        ENTRY_FNS,
      ).escapes,
    ).toEqual([]);
    // 对照:导出的剩余解构只把 rest 名标成带出的入口,下游导入无关名字不误报
    const restOk = entryUses(
      files({
        'src/rx-b.ts': "export const { runHint, ...rest } = await import('./hint.js');\n",
        'src/rx-c.ts': "import { rest } from './rx-b.js';\n",
      }),
      ENTRY_FNS,
    ).escapes;
    expect(restOk.filter((e) => e.startsWith('src/rx-c.ts'))).toEqual([]);
    // 负例:导出动态导入得到的命名空间(第一跳直接逸出,不靠下游)
    for (const code of [
      "export const ns = await import('./hint.js');\n",
      "export const ns = import('./hint.js');\n",
    ]) {
      expect(entryUses(plus('src/rx-e.ts', code), ENTRY_FNS).escapes, code).toContain(
        'src/rx-e.ts#namespace:exported',
      );
    }
  });
  it('负例:剩余解构带出入口(`{ a, ...rest } = 命名空间 / 动态导入`)→ 逃逸;无剩余元素的具名解构与无关模块的剩余解构不误报', () => {
    const bad = [
      "const { showCount, ...rest } = await import('./hint.js');\n",
      "import * as m from './hint.js';\nconst { ...r } = m;\n",
      "const spec = './hint.js';\nconst { ...rest } = await import(spec);\n",
      "const spec = './hint.js';\nconst ns = await import(spec);\nconst { showCount, ...rest } = ns;\n",
      "const m = await import('./hint.js');\nconst { a, ...rest } = m;\n",
      "const { ...r } = (await import('./auto/entry.js'));\n",
    ];
    for (const code of bad) {
      const esc = entryUses(plus('src/rx-r.ts', code), ENTRY_FNS).escapes;
      expect(esc, code).toContain('src/rx-r.ts#namespace:rest-destructure');
    }
    // 经转手模块得到的命名空间同样
    const m = new Map(src);
    m.set('src/rx-b.ts', "export * from './hint.js';\n");
    m.set('src/rx-r.ts', "import * as ns from './rx-b.js';\nconst { x, ...r } = ns;\n");
    expect(entryUses(m, ENTRY_FNS).escapes).toContain('src/rx-r.ts#namespace:rest-destructure');
    for (const code of [
      "const { runHint } = await import('./hint.js');\n",
      // 显式键已取走全部入口:rest 里没有入口(hint.ts 的受审入口只有 runHint)
      "const { runHint, ...rest } = await import('./hint.js');\n",
      // 静态命名空间上无剩余元素的具名解构不带走命名空间
      "import * as w from './hint.js';\nconst { showCount } = w;\n",
      "import * as w from './hint.js';\nconst { runHint, ...rest } = w;\n",
      "const { a, ...rest } = await import('./common.js');\n",
      'const { a, ...rest } = obj;\n',
    ]) {
      expect(
        entryUses(plus('src/rx-r.ts', code), ENTRY_FNS).escapes.filter((e) =>
          e.startsWith('src/rx-r.ts'),
        ),
        code,
      ).toEqual([]);
    }
  });
  it('负例:src/ 下非 `.ts` 的源码扩展名(.mts .cts .tsx .jsx .js .mjs .cjs)被识别为审计盲区 → 显式失败;`.ts` / `.d.ts` / 非源码不误判', () => {
    expect(
      foreignSourceFiles(['a.mts', 'b.cts', 'c.tsx', 'd.jsx', 'e.js', 'f.mjs', 'g.cjs', 'h.d.mts']),
    ).toEqual(['a.mts', 'b.cts', 'c.tsx', 'd.jsx', 'e.js', 'f.mjs', 'g.cjs', 'h.d.mts']);
    expect(foreignSourceFiles(['a.ts', 'b.d.ts', 'c.json', 'd.md', 'ts', 'x.tsx.bak'])).toEqual([]);
    // 真实 src/ 里当前没有这类文件(beforeAll 已显式失败过,走到这里即未出现)
    expect(src.size).toBeGreaterThan(0);
  });
  it("负例:携带入口的存档 Promise 经 `.catch` / `.finally`(含 `['catch']` / 括号 / 无替换模板键)派生后在第一跳被导出 → 报 exported-unknown;不导出 / 非 Promise 不误报", () => {
    const heads = [
      "const p = import('./hint.js');\n",
      'const spec = pick();\nconst p = import(spec);\n',
    ];
    const exportedForms = [
      'export const q = p.finally(cleanup);\n',
      'export const q = p.catch(h);\n',
      "export const q = p['catch'](h);\n",
      "export const q = p['finally'](cleanup);\n",
      'export const q = p[`catch`](h);\n',
      'export const q = (p).finally(cleanup);\n',
      'export const q = (p.catch(h)).finally(cleanup);\n',
      'const r = p.catch(h);\nexport const q = r.finally(cleanup);\n',
      'const q = p.finally(cleanup);\nexport { q };\n',
      'const q = p.finally(cleanup);\nexport default q;\n',
      'export const m = await p.catch(h);\n',
    ];
    for (const head of heads) {
      for (const tail of exportedForms) {
        const code = head + tail;
        const esc = entryUses(plus('src/rx-p.ts', code), ENTRY_FNS).escapes.filter((e) =>
          e.startsWith('src/rx-p.ts'),
        );
        expect(esc.length, code).toBeGreaterThan(0);
      }
    }
    // 直接链上导出(不经局部)同样报
    for (const code of [
      "export const q = import('./hint.js').finally(cleanup);\n",
      "export const q = import('./hint.js')['catch'](h);\n",
    ]) {
      const esc = entryUses(plus('src/rx-p.ts', code), ENTRY_FNS).escapes;
      expect(esc.length, code).toBeGreaterThan(0);
    }
    // 第一跳:导出声明本身就报 exported-unknown(不靠下游或别的规则碰巧报)
    for (const code of [
      "const p = import('./hint.js');\nexport const q = p.finally(cleanup);\n",
      "const p = import('./hint.js');\nexport const q = p['catch'](h);\n",
    ]) {
      expect(entryUses(plus('src/rx-p.ts', code), ENTRY_FNS).escapes, code).toContain(
        'src/rx-p.ts#namespace:exported-unknown',
      );
    }
    // 对照:不导出、与入口无关的 Promise、非来源 Promise 不误报
    for (const code of [
      "const p = import('./hint.js');\nconst q = p.finally(cleanup);\n",
      "const p = import('./common.js');\nexport const q = p.finally(cleanup);\n",
      'const p = fetchIt();\nexport const q = p.finally(cleanup);\n',
    ]) {
      const esc = entryUses(plus('src/rx-p.ts', code), ENTRY_FNS).escapes.filter((e) =>
        e.startsWith('src/rx-p.ts'),
      );
      expect(esc, code).toEqual([]);
    }
  });
  it("负例:`__proto__` 非计算键设置原型 → 摘要保留且供值不封闭;计算键 `['__proto__']` 只是普通自有属性,与之区分", () => {
    const closed = mutated(
      'src/rsi/hook-entry.ts',
      'runHint(shape.rest, { env })',
      "runHint(shape.rest, { env, ['__proto__']: inherited })",
    );
    expect(
      multisetDiff(
        entryUses(closed, ENTRY_FNS).sites.map((s) => s.key),
        SITE_KEYS,
      ).extra,
    ).toEqual([]);
    for (const lit of ['__proto__: inherited', "'__proto__': inherited"]) {
      const m = mutated(
        'src/rsi/hook-entry.ts',
        'runHint(shape.rest, { env })',
        `runHint(shape.rest, { env, ${lit} })`,
      );
      const u = entryUses(m, ENTRY_FNS);
      expect(
        multisetDiff(
          u.sites.map((s) => s.key),
          SITE_KEYS,
        ).extra,
        lit,
      ).toEqual(['src/rsi/hook-entry.ts#runHint(shape.rest, {__proto__: inherited})']);
      expect(supplyViolations(u.sites).length, lit).toBe(1);
    }
  });
  it('负例:命名空间作为值逸出(整命名空间再导出 / 传参 / 赋值后计算键访问)→ 逸出即违规', () => {
    const cases: [string, string][] = [
      ["import * as h from './hint.js';\nexport { h };\n", 'h'],
      ["import * as h from './hint.js';\nuse(h);\n", 'h'],
      ["import * as h from './hint.js';\nconst g = h;\ng[pick()](['x']);\n", 'h'],
      ["const h = await import('./hint.js');\nreturn_(h);\n", 'h'],
    ];
    for (const [code, ns] of cases) {
      const esc = entryUses(plus('src/w.ts', code), ENTRY_FNS).escapes;
      expect(esc, code).toContain(`src/w.ts#namespace:escapes-as-value:${ns}`);
    }
    // 对照:字面量键 / 点号访问不算逸出
    const ok = "import * as h from './hint.js';\nh.other;\nh['other'];\n";
    expect(entryUses(plus('src/w.ts', ok), ENTRY_FNS).escapes).toEqual([]);
  });
  it('负例:原型继承(`{ env, __proto__: inherited }`)→ 摘要含 __proto__,调用点登记变化,供值不封闭', () => {
    const m = mutated(
      'src/rsi/hook-entry.ts',
      'runHint(shape.rest, { env })',
      'runHint(shape.rest, { env, __proto__: inherited })',
    );
    const u = entryUses(m, ENTRY_FNS);
    expect(
      multisetDiff(
        u.sites.map((s) => s.key),
        SITE_KEYS,
      ).extra,
    ).toEqual(['src/rsi/hook-entry.ts#runHint(shape.rest, {__proto__: inherited})']);
    expect(supplyViolations(u.sites).length).toBe(1);
  });
  it('负例:字符串键取入口(带引号 / 计算键的解构、Reflect.get)→ 逃逸;标识符改名解构同样逃逸', () => {
    const fx = new Map([
      ['src/a.ts', "const { 'runHint': h } = await import('./hint.js');\nh(['x']);\n"],
      ['src/b.ts', "const { ['runHint']: h } = await import('./hint.js');\nh(['x']);\n"],
      ['src/c.ts', "const h = Reflect.get(mod, 'runHint');\n"],
      ['src/d.ts', "const { runHint: h } = await import('./hint.js');\n"],
    ]);
    const esc = entryUses(fx, ENTRY_FNS).escapes;
    expect(esc).toContain('src/a.ts#runHint:string-key');
    expect(esc).toContain('src/b.ts#runHint:string-key');
    expect(esc).toContain('src/c.ts#runHint:string-key');
    expect(esc).toContain('src/d.ts#runHint:binding-rename');
  });
  it('负例:位置实参被改成字面量(`isAutoLoopEffective(..., 2)`)→ 供值不封闭', () => {
    const m = mutated(
      'src/rsi/assemble-personal.ts',
      'resolveAutoConfig(c.sctx.config), phase)',
      'resolveAutoConfig(c.sctx.config), 2)',
    );
    expect(supplyViolations(entryUses(m, ENTRY_FNS).sites).length).toBe(1);
  });
  it('负例:`deps-write` 的缺省写成字面量(`opts.phase ?? BUILT_PHASE` → `1`)→ 登记变化 + 供值不封闭', () => {
    const m = mutated(
      'src/rsi/auto/deps-write.ts',
      '      phase: opts.phase ?? BUILT_PHASE,\n      gitPath',
      '      phase: 1,\n      gitPath',
    );
    const u = entryUses(m, ENTRY_FNS);
    expect(
      multisetDiff(
        u.sites.map((s) => s.key),
        SITE_KEYS,
      ).extra.length,
    ).toBe(1);
    expect(supplyViolations(u.sites).length).toBe(1);
  });
});

describe('M13-8 不可绕:审计的每文件缓存键(同一路径 + 同一文本,换另一份上下文必须重算)', () => {
  // 缓存只许提速不许改判:键必须含全部跨文件输入。下面两个用例各自先让缓存带着「命中」的结果,再换上下文,
  // 结果必须随之变化;键里丢了携带表(f1)或入口名表(f3)的实现,会沿用上一份结果而红。
  const USER = ['src/ck-user.ts', "import * as ns from './ck-m.js';\nconsume(ns);\n"] as const;
  const ESCAPE = 'src/ck-user.ts#namespace:escapes-as-value:ns';
  const userEscapes = (m: Sources, entries: readonly string[]): string[] =>
    entryUses(m, entries).escapes.filter((e) => e.startsWith('src/ck-user.ts'));

  it('携带表变化(同一个使用方文件、同一入口名表):模块 ck-m 先定义入口、后不定义 → 命名空间逃逸随之消失', () => {
    const defining: Sources = new Map([['src/ck-m.ts', 'export function ckEntryA() {}\n'], USER]);
    const plain: Sources = new Map([['src/ck-m.ts', 'export const unrelated = 1;\n'], USER]);
    expect(userEscapes(defining, ['ckEntryA'])).toEqual([ESCAPE]);
    expect(userEscapes(plain, ['ckEntryA'])).toEqual([]);
    // 反向也成立:先算「不携带」再算「携带」
    expect(userEscapes(defining, ['ckEntryA'])).toEqual([ESCAPE]);
  });
  it('入口名表变化(同一批文件、没有模块定义任何入口,携带表始终为空):字符串键逃逸随入口名表出现 / 消失', () => {
    const m: Sources = new Map([['src/ck-user.ts', "pick(obj, 'ckEntryB');\n"]]);
    const hit = ['src/ck-user.ts#ckEntryB:string-key'];
    expect(userEscapes(m, ['ckEntryB'])).toEqual(hit);
    expect(userEscapes(m, ['ckEntryOther'])).toEqual([]);
    expect(userEscapes(m, ['ckEntryB'])).toEqual(hit);
  });
  it('缓存内容不外借:改写首次结果或命中结果里的调用点,都不影响下一次', () => {
    const m: Sources = new Map([
      ['src/ck-n.ts', 'export function ckEntryC(x: string) {}\n'],
      ['src/ck-call.ts', "import { ckEntryC } from './ck-n.js';\nckEntryC('x');\n"],
    ]);
    const first = entryUses(m, ['ckEntryC']).sites;
    const want = structuredClone(first);
    expect(want).toHaveLength(1);
    for (const s of first) s.args.push('polluted');
    const second = entryUses(m, ['ckEntryC']).sites;
    expect(second).toEqual(want);
    for (const s of second) s.args.push('polluted');
    expect(entryUses(m, ['ckEntryC']).sites).toEqual(want);
  });
});

describe('M13-8 不可绕:静态字面量计算属性名与点号访问同一规则', () => {
  it("负例:接口里新增 `['gatePhase']?: number` / 模板字面量键 → 缝枚举多出一项、入口接口成员名表变化(计算名不再躲过登记)", () => {
    for (const key of ["['gatePhase']", '[`gatePhase`]']) {
      const m = mutated(
        'src/rsi/assemble-worker.ts',
        '  readonly wired?: ReadonlySet<string>;',
        `  readonly wired?: ReadonlySet<string>;\n  readonly ${key}?: number;`,
      );
      expect(multisetDiff(seamDecls(m), DECL_KEYS).extra, key).toEqual([
        'src/rsi/assemble-worker.ts#AssembleWorkerDeps.gatePhase?',
      ]);
      expect(
        multisetDiff(entrySignatures(m, ENTRY_FNS, ENTRY_IFACES), SIG_KEYS).extra.length,
        key,
      ).toBe(1);
    }
  });
  it("对照:把既有 `phase?: number` 写成 `['phase']?: number` 登记不变(同名同键),不是另一个声明", () => {
    const m = mutated('src/rsi/hint.ts', '  phase?: number;', "  ['phase']?: number;");
    expect(multisetDiff(seamDecls(m), DECL_KEYS)).toEqual({ missing: [], extra: [] });
    expect(multisetDiff(entrySignatures(m, ENTRY_FNS, ENTRY_IFACES), SIG_KEYS)).toEqual({
      missing: [],
      extra: [],
    });
  });
  it("负例:取值 `deps['phase'] ?? 1`(字符串 / 模板字面量键)→ 键规整成点号形式登记,登记变化且缺省不封闭", () => {
    for (const read of ["deps['phase']", 'deps[`phase`]']) {
      const m = mutated('src/rsi/auto/entry.ts', 'deps.phase ?? BUILT_PHASE', `${read} ?? 1`);
      const keys = defaultExprs(m);
      expect(multisetDiff(keys, DEFAULT_KEYS), read).toEqual({
        missing: ['src/rsi/auto/entry.ts#deps.phase ?? BUILT_PHASE'],
        extra: ['src/rsi/auto/entry.ts#deps.phase ?? 1'],
      });
      expect(defaultViolations(m, ENTRY_FNS), read).toEqual([
        'src/rsi/auto/entry.ts#deps.phase ?? 1',
      ]);
    }
    // `||` 同样
    const o = mutated('src/rsi/auto/entry.ts', 'deps.phase ?? BUILT_PHASE', "deps['phase'] || 1");
    expect(defaultViolations(o, ENTRY_FNS)).toEqual(['src/rsi/auto/entry.ts#deps.phase || 1']);
  });
  it("对照:`deps['phase'] ?? BUILT_PHASE` 与点号写法同一键,不多报也不漏", () => {
    const m = mutated(
      'src/rsi/auto/entry.ts',
      'deps.phase ?? BUILT_PHASE',
      "deps['phase'] ?? BUILT_PHASE",
    );
    const keys = defaultExprs(m);
    expect(multisetDiff(keys, DEFAULT_KEYS)).toEqual({ missing: [], extra: [] });
    expect(defaultViolations(m, ENTRY_FNS)).toEqual([]);
  });
  it("负例:调用点实参里的字面量计算键(`{ ['phase']: 1 }`)→ 与 `phase: 1` 同一摘要,调用点登记变化且供值不封闭", () => {
    for (const key of ["['phase']", '[`phase`]']) {
      const m = mutated(
        'src/rsi/hook-entry.ts',
        'runHint(shape.rest, { env })',
        `runHint(shape.rest, { ${key}: 1 })`,
      );
      const u = entryUses(m, ENTRY_FNS);
      expect(
        multisetDiff(
          u.sites.map((s) => s.key),
          SITE_KEYS,
        ).extra,
        key,
      ).toEqual(['src/rsi/hook-entry.ts#runHint(shape.rest, {phase: 1})']);
      expect(supplyViolations(u.sites).length, key).toBe(1);
    }
  });
});

describe('M13-8 不可绕:生产缺省取值表达式(函数体里的缺省也被钉住)', () => {
  it('src/ 里全部 `x.phase ?? 缺省` 与缝参数缺省值 = 登记表,且缺省只能是 BUILT_PHASE / RSI_PRODUCTION_WIRED_CAPS / null', () => {
    const keys = defaultExprs(src);
    expect(multisetDiff(keys, DEFAULT_KEYS)).toEqual({ missing: [], extra: [] });
    expect(defaultViolations(src, ENTRY_FNS)).toEqual([]);
    expect(defaultBindingViolations(src)).toEqual([]);
  });
  it('负例:worker 内同名局部常量遮蔽 BUILT_PHASE(`const BUILT_PHASE = 2;`、参数同名、改成从别处导入)→ 绑定审计红(拼写审计仍绿)', () => {
    const w = 'src/rsi/assemble-worker.ts';
    const shadow = mutated(
      w,
      'const phase = d.phase ?? BUILT_PHASE;',
      'const BUILT_PHASE = 2;\n  const phase = d.phase ?? BUILT_PHASE;',
    );
    expect(defaultViolations(shadow, ENTRY_FNS)).toEqual([]);
    expect(defaultBindingViolations(shadow)).toEqual([`${w}#BUILT_PHASE:shadowed`]);
    const param = mutated(
      w,
      'const phase = d.phase ?? BUILT_PHASE;',
      'const f = (BUILT_PHASE: number) => BUILT_PHASE;\n  const phase = d.phase ?? BUILT_PHASE;',
    );
    expect(defaultBindingViolations(param)).toEqual([`${w}#BUILT_PHASE:shadowed`]);
    const other = mutated(
      w,
      "import { BUILT_PHASE, RsiStateSchema, phaseAtLeast, type RsiState } from '../contracts/rsi.js';",
      "import { RsiStateSchema, phaseAtLeast, type RsiState } from '../contracts/rsi.js';\nimport { BUILT_PHASE } from './local-phase.js';",
    );
    expect(defaultBindingViolations(other)).toEqual([
      `${w}#BUILT_PHASE:not-imported-from-contracts`,
    ]);
  });
  it('负例:worker 装配函数体里的缺省改成字面量(`d.phase ?? BUILT_PHASE` → `d.phase ?? 1`)→ 登记变化 + 缺省不封闭', () => {
    const m = mutated(
      'src/rsi/assemble-worker.ts',
      'const phase = d.phase ?? BUILT_PHASE;',
      'const phase = d.phase ?? 1;',
    );
    const keys = defaultExprs(m);
    expect(multisetDiff(keys, DEFAULT_KEYS).extra).toEqual([
      'src/rsi/assemble-worker.ts#d.phase ?? 1',
    ]);
    expect(defaultViolations(m, ENTRY_FNS)).toEqual(['src/rsi/assemble-worker.ts#d.phase ?? 1']);
  });
  it('负例:缝参数缺省值被改成字面量 / 别的常量(`offAutoKeys(phase = 2)`、`consumersFor(wired = ALL)`)→ 缺省不封闭', () => {
    const a = mutated(
      'src/rsi/auto/read/status-keys.ts',
      'offAutoKeys(phase: number = BUILT_PHASE)',
      'offAutoKeys(phase: number = 2)',
    );
    expect(defaultViolations(a, ENTRY_FNS)).toEqual([
      'src/rsi/auto/read/status-keys.ts#offAutoKeys.phase=2',
    ]);
    const b = mutated(
      'src/rsi/assemble-write.ts',
      'wired: ReadonlySet<string> = RSI_PRODUCTION_WIRED_CAPS',
      'wired: ReadonlySet<string> = EVERYTHING',
    );
    expect(defaultViolations(b, ENTRY_FNS)).toEqual([
      'src/rsi/assemble-write.ts#consumersFor.wired=EVERYTHING',
    ]);
  });
});

describe('M13-8 不可绕:缺省值封闭在 AST 上校验整条链 / 整个初始化器', () => {
  const dv = (code: string): string[] =>
    defaultViolations(plus('src/dv.ts', code), ENTRY_FNS).filter((k) => k.startsWith('src/dv.ts#'));
  it('负例:缺省链的左 / 前操作数不是缝读取(`override ?? BUILT_PHASE`、`a ?? b ?? BUILT_PHASE`、括号、`||`、常量在左)→ 违规,不能靠末尾合法常量混过', () => {
    expect(
      dv('function f(phase: number = override ?? BUILT_PHASE) {\n  return phase;\n}\n'),
    ).toEqual(['src/dv.ts#override ?? BUILT_PHASE']);
    for (const code of [
      'const phase = override ?? BUILT_PHASE;\n',
      'const phase = a ?? b ?? BUILT_PHASE;\n',
      'const phase = (override ?? d.phase) ?? BUILT_PHASE;\n',
      'const phase = override ?? (d.phase ?? BUILT_PHASE);\n',
      'const phase = d.phase ?? other ?? BUILT_PHASE;\n',
      'const phase = d.phase ?? BUILT_PHASE ?? 1;\n',
      'const phase = (d.phase ?? 1) ?? BUILT_PHASE;\n',
      'const phase = d.phase || BUILT_PHASE;\n',
      'const phase = (d.phase || BUILT_PHASE);\n',
      'const phase = BUILT_PHASE ?? d.phase;\n',
      'const phase = d.phase ?? (BUILT_PHASE as number) + 1;\n',
      "const phase = d['pha' + 'se'] ?? BUILT_PHASE;\n",
      'const wired = override ?? RSI_PRODUCTION_WIRED_CAPS;\n',
    ]) {
      expect(dv(code).length, code).toBeGreaterThan(0);
    }
  });
  it('负例:合法链被条件表达式 / 算术 / 一元运算再选择或改写(`c ? 9 : d.phase ?? BUILT_PHASE`、`(…) + 1`、`-(…)`)→ 违规并带上下文后缀', () => {
    expect(dv('const phase = cond ? 9 : d.phase ?? BUILT_PHASE;\n')).toEqual([
      'src/dv.ts#d.phase ?? BUILT_PHASE [上下文:ConditionalExpression]',
    ]);
    expect(dv('const phase = cond ? (d.phase ?? BUILT_PHASE) : 9;\n')).toEqual([
      'src/dv.ts#d.phase ?? BUILT_PHASE [上下文:ConditionalExpression]',
    ]);
    expect(dv('const phase = (d.phase ?? BUILT_PHASE) + 1;\n')).toEqual([
      'src/dv.ts#d.phase ?? BUILT_PHASE [上下文:BinaryExpression]',
    ]);
    expect(dv('const phase = ok && (d.phase ?? BUILT_PHASE);\n')).toEqual([
      'src/dv.ts#d.phase ?? BUILT_PHASE [上下文:BinaryExpression]',
    ]);
    expect(dv('const phase = -(d.phase ?? BUILT_PHASE);\n')).toEqual([
      'src/dv.ts#d.phase ?? BUILT_PHASE [上下文:PrefixUnaryExpression]',
    ]);
    // 复合赋值是算术写回,只认普通 `=`
    for (const code of [
      'let p = 1;\np += d.phase ?? BUILT_PHASE;\n',
      'let p = 1;\np -= d.phase ?? BUILT_PHASE;\n',
      'let p = 1;\np |= d.phase ?? BUILT_PHASE;\n',
    ]) {
      expect(dv(code), code).toEqual([
        'src/dv.ts#d.phase ?? BUILT_PHASE [上下文:BinaryExpression]',
      ]);
    }
    expect(dv('let z;\nz = d.phase ?? BUILT_PHASE;\n')).toEqual([]);
    const compound = mutated(
      'src/rsi/auto/read/status-keys.ts',
      'const phase = a.phase ?? BUILT_PHASE;',
      'let phase = 2;\n  phase += a.phase ?? BUILT_PHASE;',
    );
    expect(multisetDiff(defaultExprs(compound), DEFAULT_KEYS)).toEqual({ missing: [], extra: [] });
    expect(defaultViolations(compound, ENTRY_FNS)).toEqual([
      'src/rsi/auto/read/status-keys.ts#a.phase ?? BUILT_PHASE [上下文:BinaryExpression]',
    ]);
    // 取值位置不在白名单:条件位置、别的调用的实参、数组 / 展开、一元 / 算术
    for (const [bad, kind] of [
      ['(d.phase ?? BUILT_PHASE) ? 2 : 1', 'ConditionalExpression'],
      ['Math.max(2, d.phase ?? BUILT_PHASE)', 'CallExpression'],
      ['[d.phase ?? BUILT_PHASE]', 'ArrayLiteralExpression'],
      ['-(d.phase ?? BUILT_PHASE)', 'PrefixUnaryExpression'],
    ] as const) {
      expect(dv(`const phase = ${bad};\n`), bad).toEqual([
        `src/dv.ts#d.phase ?? BUILT_PHASE [上下文:${kind}]`,
      ]);
    }
    // 类型包装(`as` / `satisfies` / `!`)不改变运行值,外层的算术 / 选择照样看得见
    for (const wrapped of [
      '((d.phase ?? BUILT_PHASE) as number) + 1',
      '((d.phase ?? BUILT_PHASE) satisfies number) + 1',
      '(d.phase ?? BUILT_PHASE)! + 1',
      '((d.phase ?? BUILT_PHASE) as number) * 2',
      'cond ? ((d.phase ?? BUILT_PHASE) as number) : 9',
    ]) {
      expect(dv(`const phase = ${wrapped};\n`).length, wrapped).toBe(1);
    }
    // 真实源码变体:登记不变,封闭规则拒绝
    const w = mutated(
      'src/rsi/assemble-worker.ts',
      'const phase = d.phase ?? BUILT_PHASE;',
      'const phase = ((d.phase ?? BUILT_PHASE) as number) + 1;',
    );
    expect(multisetDiff(defaultExprs(w), DEFAULT_KEYS)).toEqual({ missing: [], extra: [] });
    expect(defaultViolations(w, ENTRY_FNS)).toEqual([
      'src/rsi/assemble-worker.ts#d.phase ?? BUILT_PHASE [上下文:BinaryExpression]',
    ]);
    for (const [to, kind] of [
      ['(d.phase ?? BUILT_PHASE) ? 2 : 1', 'ConditionalExpression'],
      ['Math.max(2, d.phase ?? BUILT_PHASE)', 'CallExpression'],
      ['Math.max(1, (d.phase ?? BUILT_PHASE) as number)', 'CallExpression'],
    ] as const) {
      const v = mutated(
        'src/rsi/assemble-worker.ts',
        'const phase = d.phase ?? BUILT_PHASE;',
        `const phase = ${to};`,
      );
      expect(multisetDiff(defaultExprs(v), DEFAULT_KEYS), to).toEqual({ missing: [], extra: [] });
      expect(defaultViolations(v, ENTRY_FNS), to).toEqual([
        `src/rsi/assemble-worker.ts#d.phase ?? BUILT_PHASE [上下文:${kind}]`,
      ]);
    }
    // 入口函数的实参是合法的取值位置;同一表达式给非入口函数则违规
    expect(dv('f(isAutoLoopEffective(true, c, d.phase ?? BUILT_PHASE));\n')).toEqual([]);
    expect(dv('f(other(true, c, d.phase ?? BUILT_PHASE));\n')).toEqual([
      'src/dv.ts#d.phase ?? BUILT_PHASE [上下文:CallExpression]',
    ]);
  });
  it('负例:缝声明的缺省值(参数 / 类属性 / 解构元素 / 改名解构)不是权威常量标识符 → 违规;`??=` / `||=` 写回同样', () => {
    for (const code of [
      'function f(phase: number = cond ? 9 : BUILT_PHASE) {}\n',
      'function f(phase = (a, BUILT_PHASE)) {}\n',
      'function f({ phase = 9 }: D) {}\n',
      'function f({ phase: p = 9 }: D) {}\n',
      'const { phase = 9 } = d;\n',
      'const { wired = new Set() } = d;\n',
      'class C {\n  phase = 9;\n}\n',
      'class C {\n  wired: ReadonlySet<string> = new Set();\n}\n',
      'd.phase ??= 9;\n',
      'd.phase ||= BUILT_PHASE;\n',
      "d['phase'] ??= other;\n",
      'd.phase ??= null;\n',
      'd.wired ??= {};\n',
    ]) {
      expect(dv(code).length, code).toBeGreaterThan(0);
    }
  });
  it('正对照:合法写法(点号 / 字面量键 / 可选链 / 括号 / 嵌套调用实参 / 比较 / 解构缺省 / `??=` 写回常量)零违规,且按规范化键登记', () => {
    const code = [
      'function f(d: D, phase: number = BUILT_PHASE) {',
      '  const a = d.phase ?? BUILT_PHASE;',
      '  const b = (d.phase ?? BUILT_PHASE);',
      "  const c = d['phase'] ?? BUILT_PHASE;",
      '  const e = d[`phase`] ?? BUILT_PHASE;',
      '  const w = d.wired ?? RSI_PRODUCTION_WIRED_CAPS;',
      "  const j = d?.['phase'] ?? null;",
      '  isAutoLoopEffective(true, c, d.phase ?? BUILT_PHASE);',
      '  if ((d.phase ?? BUILT_PHASE) >= 1) call(phase);',
      '  d.phase ??= BUILT_PHASE;',
      '}',
      'function g({ phase = BUILT_PHASE }: D) {}',
      'const { wired = RSI_PRODUCTION_WIRED_CAPS } = d;',
      '',
    ].join('\n');
    expect(dv(code)).toEqual([]);
    const keys = defaultExprs(plus('src/dv.ts', code)).filter((k) => k.startsWith('src/dv.ts#'));
    expect(keys).toContain('src/dv.ts#d.phase ?? BUILT_PHASE');
    expect(keys).toContain('src/dv.ts#d?.phase ?? null');
    expect(keys).toContain('src/dv.ts#d.wired ?? RSI_PRODUCTION_WIRED_CAPS');
    // 四种写法(点号 / 括号 / 字符串键 / 模板键)规整成同一个键:一共 6 处 `d.phase ?? BUILT_PHASE`(a / b / c / e / call / if)
    expect(keys.filter((k) => k === 'src/dv.ts#d.phase ?? BUILT_PHASE').length).toBe(6);
  });
});

describe('M13-8 不可绕:调用点摘要与缺省值审计共用同一份静态属性读取规范化', () => {
  const SITE = 'src/rsi/auto/deps-write.ts';
  const rewrites = [
    "opts['phase']",
    'opts[`phase`]',
    '(opts.phase)',
    "(opts['phase'])",
    "((opts)['phase'])",
    '((opts.phase))',
    '((opts)).phase',
    "(((opts))['phase'])",
  ];
  const callSite = (read: string): Sources =>
    mutated(
      SITE,
      'phase: opts.phase ?? BUILT_PHASE,\n      gitPath:',
      `phase: ${read} ?? BUILT_PHASE,\n      gitPath:`,
    );
  it('对照:真实调用点 `{ phase: opts.phase ?? BUILT_PHASE }` 的等价改写(字符串键 / 模板键 / 括号)→ 调用点登记、缺省登记、供值封闭、缺省封闭四处都不变', () => {
    for (const read of rewrites) {
      const m = callSite(read);
      const u = entryUses(m, ENTRY_FNS);
      expect(
        multisetDiff(
          u.sites.map((s) => s.key),
          SITE_KEYS,
        ),
        read,
      ).toEqual({ missing: [], extra: [] });
      expect(supplyViolations(u.sites), read).toEqual([]);
      expect(multisetDiff(defaultExprs(m), DEFAULT_KEYS), read).toEqual({ missing: [], extra: [] });
      expect(defaultViolations(m, ENTRY_FNS), read).toEqual([]);
    }
  });
  it('对照:位置实参 `isAutoLoopEffective(…, deps.phase ?? BUILT_PHASE)` 的等价改写同样不误报', () => {
    for (const read of ["deps['phase']", 'deps[`phase`]', '(deps.phase)']) {
      const m = mutated(
        'src/rsi/hint.ts',
        'resolveAutoConfig(config),\n              deps.phase ?? BUILT_PHASE,',
        `resolveAutoConfig(config),\n              ${read} ?? BUILT_PHASE,`,
      );
      const u = entryUses(m, ENTRY_FNS);
      expect(
        multisetDiff(
          u.sites.map((s) => s.key),
          SITE_KEYS,
        ),
        read,
      ).toEqual({ missing: [], extra: [] });
      expect(supplyViolations(u.sites), read).toEqual([]);
      expect(multisetDiff(defaultExprs(m), DEFAULT_KEYS), read).toEqual({ missing: [], extra: [] });
    }
  });
  it('负例:条件展开(`...(cond ? { phase: x } : {})`)决定「供不供相位」,不能规整成无条件供值 → 摘要保留不透明展开,调用点登记变化且供值封闭拒绝;只含无关属性的条件展开不受影响', () => {
    const m = mutated(
      SITE,
      'phase: opts.phase ?? BUILT_PHASE,\n      gitPath:',
      '...(cond ? { phase: opts.phase ?? BUILT_PHASE } : {}),\n      gitPath:',
    );
    const u = entryUses(m, ENTRY_FNS);
    expect(
      multisetDiff(
        u.sites.map((s) => s.key),
        SITE_KEYS,
      ).extra.length,
    ).toBe(1);
    expect(supplyViolations(u.sites).length).toBeGreaterThan(0);
    // 对照:真分支只有无关属性,对相位缝没有贡献 → 摘要与原调用点相同
    const ok = mutated(
      'src/rsi/hook-entry.ts',
      'runHint(shape.rest, { env })',
      'runHint(shape.rest, { env, ...(cond ? { now: clock } : {}) })',
    );
    const uo = entryUses(ok, ENTRY_FNS);
    expect(
      multisetDiff(
        uo.sites.map((s) => s.key),
        SITE_KEYS,
      ),
    ).toEqual({ missing: [], extra: [] });
    expect(supplyViolations(uo.sites)).toEqual([]);
  });
  it('负例:位置缝实参是对象字面量(`resolveWiredGitPath({ has: () => true } as unknown as ReadonlySet<string>)`)→ 被摘要成 `{}` 也不放过:供值封闭按形参角色先判位置缝', () => {
    const m = mutated(
      'src/rsi/assemble-worker.ts',
      'path: () => resolveWiredGitPath(),',
      'path: () => resolveWiredGitPath({ has: () => true } as unknown as ReadonlySet<string>),',
    );
    const u = entryUses(m, ENTRY_FNS);
    expect(
      multisetDiff(
        u.sites.map((s) => s.key),
        SITE_KEYS,
      ).extra,
    ).toEqual(['src/rsi/assemble-worker.ts#resolveWiredGitPath({})']);
    expect(supplyViolations(u.sites)).toEqual([
      'src/rsi/assemble-worker.ts#resolveWiredGitPath({}): 位置实参 0 = {}',
    ]);
  });
  it("负例:同一调用点的真改动不被规范化吞掉(`opts['phase'] ?? 1`、`opts['ph' + 'ase'] ?? BUILT_PHASE`、`(opts['phase'] ?? BUILT_PHASE) + 1`)→ 登记变化 + 供值 / 缺省封闭都报", () => {
    for (const [read, expectDefault] of [
      ["opts['phase'] ?? 1", 1],
      ["opts['ph' + 'ase'] ?? BUILT_PHASE", 1],
      ["(opts['phase'] ?? BUILT_PHASE) + 1", 1],
      // 括号里的可选链不去括号(短路边界不同):摘要保留原文,供值封闭报,缺省链本身形状合法
      ['(opts?.q).phase ?? BUILT_PHASE', 0],
    ] as const) {
      const m = mutated(
        SITE,
        'phase: opts.phase ?? BUILT_PHASE,\n      gitPath:',
        `phase: ${read},\n      gitPath:`,
      );
      const u = entryUses(m, ENTRY_FNS);
      expect(
        multisetDiff(
          u.sites.map((s) => s.key),
          SITE_KEYS,
        ).extra.length,
        read,
      ).toBe(1);
      expect(supplyViolations(u.sites).length, read).toBe(1);
      expect(defaultViolations(m, ENTRY_FNS).length, read).toBe(expectDefault);
    }
  });
});

describe('M13-8 不可绕:RSI_AUTO_PHASE 只在定义文件里(无环境变量 / 配置 / 命令行通路)', () => {
  it('src/ 里 RSI_AUTO_PHASE 的全部出现 = 定义文件里的声明 / 哨兵模板 / builtPhaseOf 实参(没有生产缺省点直读裸常量)', () => {
    expect(multisetDiff(rawPhaseRefs(src), ALLOWED_RAW_PHASE_REFS)).toEqual({
      missing: [],
      extra: [],
    });
  });
  it('负例:任一生产缺省点改回裸常量(`?? RSI_AUTO_PHASE`)→ 多出一处', () => {
    const m = mutated(
      'src/rsi/auto/entry.ts',
      'const phase = deps.phase ?? BUILT_PHASE;',
      'const phase = deps.phase ?? RSI_AUTO_PHASE;',
    );
    expect(multisetDiff(rawPhaseRefs(m), ALLOWED_RAW_PHASE_REFS).extra).toEqual([
      'src/rsi/auto/entry.ts#RSI_AUTO_PHASE:BinaryExpression',
    ]);
    const h = mutated(
      'src/rsi/hint.ts',
      'phase: deps.phase ?? BUILT_PHASE,',
      'phase: deps.phase ?? RSI_AUTO_PHASE,',
    );
    expect(multisetDiff(rawPhaseRefs(h), ALLOWED_RAW_PHASE_REFS).extra.length).toBe(1);
  });
  it('负例:`process.env.RSI_PHASE` 点号读法与字符串键同口径记账', () => {
    const refs = rawPhaseRefs(
      plus('src/v.ts', "const a = process.env.RSI_PHASE;\nconst b = process.env['RSI_PHASE'];\n"),
    );
    expect(refs.filter((r) => r.startsWith('src/v.ts#'))).toEqual([
      'src/v.ts#RSI_PHASE:PropertyAccessExpression',
      'src/v.ts#string:ElementAccessExpression:RSI_PHASE',
    ]);
  });
  it("负例:环境变量 / 配置键字符串(`process.env['RSI_AUTO_PHASE']`、`KIT_RSI_PHASE`)与别处 import 常量 → 各被抓到", () => {
    const fx = new Map<string, string>([
      [
        'src/a.ts',
        "const v = process.env['RSI_AUTO_PHASE'];\nconst w = env.KIT_RSI_PHASE;\nconst k = 'KIT_RSI_PHASE';\n",
      ],
      [
        'src/b.ts',
        "import { RSI_AUTO_PHASE } from './contracts/rsi.js';\nexport const p = RSI_AUTO_PHASE + 1;\n",
      ],
      ['src/c.ts', 'const t = `x${y}RSI_AUTO_PHASE`;\n'],
    ]);
    const refs = rawPhaseRefs(fx);
    expect(refs.filter((r) => r.startsWith('src/a.ts#')).length).toBe(3); // 两个字符串 + 一个属性名
    expect(refs.filter((r) => r.startsWith('src/b.ts#RSI_AUTO_PHASE')).length).toBe(2);
    expect(refs.filter((r) => r.startsWith('src/c.ts#template')).length).toBe(1);
  });
  it('对照:不相干的相位名(`RSI_AUTO_PHASE_ORDER` / `RSI_AUTO_PHASE_SENTINEL` / `RSI_PHASE_REQUIRES`)不被误报', () => {
    const fx = new Map([
      [
        'src/a.ts',
        "import { RSI_AUTO_PHASE_ORDER, RSI_AUTO_PHASE_SENTINEL, RSI_PHASE_REQUIRES } from './x.js';\nconst e = 'RSI_PHASE_CAPS_MISSING';\n",
      ],
    ]);
    expect(rawPhaseRefs(fx)).toEqual([]);
  });
});
