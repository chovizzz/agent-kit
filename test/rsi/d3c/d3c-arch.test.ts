/**
 * D3c 架构门:
 *  ① `user_veto_port_sole_caller_is_effects_adapter`(B2-4 前提落地,W0-35第 3 条):`src/rsi/**` 里 `.veto(...)` 的调用者 ⊆ `effects-adapter.ts`(AST;正向对照:虚拟文件违规时扫描器必须报出);
 *  ② 惰性:本块新增的工厂文件**不在任何生产入口闭包里**(含装配根 `assemble-write` / `assemble-personal` / `assemble-worker` / `worker-entry`;两种口径)——接线归 D3d,届时在此登记;
 *     **D3d 迁移(W0-40;等价迁移,不放宽)**:接线后改为 ②a 两个真正 import 工厂的装配根(`IMPORTING_ROOTS` = assemble-near / assemble-growth)在 `closureOf` 的 `virtual` 里换成空模块,七个工厂**仍零**(原严格语义);
 *     ②b 不切时按入口精确登记:`near-source` / `head-atom-reader` 只经 `assemble-near` 到达(命令路径入口与 `assemble-write` / `assemble-personal`),其余五个工厂只经 `assemble-growth` 到达,
 *     只出现在 worker 入口链(`cli.ts` / `src/cli.ts` / `assemble-worker` / `worker-entry`);其余入口一个都不许含;每个登记项都确实被到达(检查非空转);
 *  ③ `effects-adapter.ts` 的闭包(含类型)不含 `fp/` 与 `facts/`(适配器只依赖 `near-port.ts`);
 *  ④ 新工厂自身的运行时闭包不含增影响汇点(与 d1a 的 ③ 同口径),`near_draft_compute_not_in_production_closure`(语料工具不在闭包);
 *  ⑤ 本块不置真任何能力键:`PRODUCTION_CAPABILITY_TABLE` 为真的键恰为 `taint_scan` / `worker_safety_skeleton` 加 D3b 的 `gitdir_tight` / `gitpath_wired`、D3a 的 `purge_personal_rewrite`(`near_fp_producer` 仍假,置真归 D3-nf)。
 */
import * as path from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { existsSync, readDir, readTextSync } from '../../../src/io/read-fs.js';
import { PRODUCTION_CAPABILITY_TABLE } from '../../../src/rsi/assemble-worker.js';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import { ROOT, closureOf } from '../closure-util.js';

// 逐入口起算整张闭包;验证机并发高负载时 120s 不够(第 2 轮 t2 超时),只放宽时限,断言不变
vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS });

const NEW_FILES = [
  'src/rsi/personal/fp/near-source.ts',
  'src/rsi/personal/facts/head-atom-reader.ts',
  'src/rsi/personal/facts/production-facts.ts',
  'src/rsi/personal/facts/taint-inputs-reader.ts',
  'src/rsi/store/marks-store.ts',
  'src/rsi/store/effects-ledger-reader.ts',
  'src/rsi/store/creation-audit-sink.ts',
];
const ENTRIES = [
  'cli.ts',
  'src/cli.ts',
  'src/commands/rsi.ts',
  'src/rsi/poke.ts',
  'src/rsi/hint.ts',
  'src/rsi/worker.ts',
  'src/rsi/auto/commands.ts',
  'src/rsi/auto/entry.ts',
  'src/rsi/auto/deps-write.ts',
  'src/rsi/personal/candidate-step.ts',
  // 装配根:D3c 不碰,所以工厂也不该在它们的闭包里(D3d 接线时在此登记)
  'src/rsi/assemble-write.ts',
  'src/rsi/assemble-personal.ts',
  'src/rsi/assemble-worker.ts',
  'src/rsi/worker-entry.ts',
].filter((f) => existsSync(path.join(ROOT, f)));
/** D3d 装配根(与 d1a/inert.test.ts 同一清单) */
const ASSEMBLY_ROOTS = [
  'src/rsi/assemble-write.ts',
  'src/rsi/assemble-personal.ts',
  'src/rsi/assemble-worker.ts',
  'src/rsi/assemble-growth.ts',
  'src/rsi/assemble-near.ts',
  'src/rsi/assemble-gate-probe.ts',
  'src/rsi/worker-entry.ts',
];
/** 只切**真正 import fp/ facts/ 的三个装配根**(其余装配根里的任何新增 import 仍被闭包看见,不被切口藏住) */
// D3f(W0-41):`assemble-gate-probe.ts`(命令路径的 gate_internal 重查探针装配,只被 assemble-write 引入;只读账与闸全局读口)是第三个装配根
const IMPORTING_ROOTS = [
  'src/rsi/assemble-near.ts',
  'src/rsi/assemble-growth.ts',
  'src/rsi/assemble-gate-probe.ts',
];
const stubRoots = (): Record<string, string> =>
  Object.fromEntries(IMPORTING_ROOTS.map((f) => [f, 'export {};']));
const NEAR_PAIR = [
  'src/rsi/personal/fp/near-source.ts',
  'src/rsi/personal/facts/head-atom-reader.ts',
];
const GROWTH_ONLY = NEW_FILES.filter((f) => !NEAR_PAIR.includes(f));
/** 近似来源链入口:命令路径 + 两个装配根(assemble-personal 经 assemble-near) */
const NEAR_CHAIN_ENTRIES = [
  'src/commands/rsi.ts',
  'src/rsi/auto/commands.ts',
  'src/rsi/auto/deps-write.ts',
  'src/rsi/assemble-write.ts',
  'src/rsi/assemble-personal.ts',
];
/** worker 入口链:唯一含增长链(assemble-growth)的入口 */
const WORKER_CHAIN_ENTRIES = [
  'cli.ts',
  'src/cli.ts',
  'src/rsi/assemble-worker.ts',
  'src/rsi/worker-entry.ts',
];
const GROWTH_SINKS = [
  'src/rsi/canary/canary-writer.ts',
  'src/rsi/canary/admission-write.ts',
  'src/rsi/personal/candidate-apply.ts',
  'src/rsi/personal/candidate-step.ts',
  'src/rsi/personal/commit.ts',
  'src/rsi/personal/commit-journal.ts',
];

async function walk(dir: string, out: string[] = []): Promise<string[]> {
  for (const e of await readDir(dir)) {
    const p = path.join(dir, e.name);
    if (e.isDirectory) await walk(p, out);
    else if (e.isFile && p.endsWith('.ts')) out.push(p);
  }
  return out;
}

/**
 * 文件里所有对端口 `veto` 的调用。识别的形态(守卫只承诺这些;未列的不在承诺内,见末尾):
 *  - 属性访问 `x.veto(...)`、元素访问 `x['veto'](...)`(含无替换模板字面量);
 *  - 成员取值别名 `const invoke = x.veto` / `x['veto']`(括号 / `!` / `as` 包裹也认)后调 `invoke(...)`;
 *  - 解构别名 `const { veto } = x` / `{ veto: v }` / `{ 'veto': v }`(含形参解构)后调 `veto(...)` / `v(...)`。
 * 别名按**词法作用域**解析:调用处自内向外找最近一层声明该名字的作用域(函数形参 / 块或文件顶层的变量与函数声明 / catch 变量),
 * 是别名才算;被同名的无关声明遮蔽就不算(别处同名的解构不会误伤)。
 * 不在承诺内:二级别名(`const a = invoke`)、赋值转手(`x = port.veto`)、`.call / .apply / .bind`、`for` 头里的声明、`var` 提升、把 `port.veto` 当参数传出。
 */
function vetoCalls(file: string, src: string): number {
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  type Kind = 'alias' | 'other';
  const isVetoKey = (k: ts.Node | undefined): boolean =>
    k !== undefined &&
    (ts.isIdentifier(k) || ts.isStringLiteral(k) || ts.isNoSubstitutionTemplateLiteral(k)) &&
    k.text === 'veto';
  const unwrap = (e: ts.Expression): ts.Expression => {
    let x = e;
    while (ts.isParenthesizedExpression(x) || ts.isNonNullExpression(x) || ts.isAsExpression(x))
      x = x.expression;
    return x;
  };
  const isVetoMember = (e: ts.Expression): boolean => {
    const x = unwrap(e);
    if (ts.isPropertyAccessExpression(x)) return x.name.text === 'veto';
    if (ts.isElementAccessExpression(x)) {
      // 元素访问的键只有**字面量**才算(`p[veto]` 里的标识符是变量,不是属性名;对象绑定的键才把标识符当属性名)
      const k = x.argumentExpression;
      return (ts.isStringLiteral(k) || ts.isNoSubstitutionTemplateLiteral(k)) && k.text === 'veto';
    }
    return false;
  };
  const bind = (
    name: ts.BindingName,
    init: ts.Expression | undefined,
    out: Map<string, Kind>,
  ): void => {
    if (ts.isIdentifier(name)) {
      out.set(name.text, init !== undefined && isVetoMember(init) ? 'alias' : 'other');
    } else if (ts.isObjectBindingPattern(name)) {
      for (const el of name.elements) {
        if (ts.isIdentifier(el.name)) {
          out.set(el.name.text, isVetoKey(el.propertyName ?? el.name) ? 'alias' : 'other');
        } else bind(el.name, undefined, out);
      }
    } else {
      for (const el of name.elements) if (ts.isBindingElement(el)) bind(el.name, undefined, out);
    }
  };
  /** 该节点自己引入的作用域声明(不是作用域 = null) */
  const declsOf = (n: ts.Node): Map<string, Kind> | null => {
    const out = new Map<string, Kind>();
    if (ts.isSourceFile(n) || ts.isBlock(n) || ts.isModuleBlock(n)) {
      for (const st of n.statements) {
        if (ts.isVariableStatement(st)) {
          for (const d of st.declarationList.declarations) bind(d.name, d.initializer, out);
        } else if (ts.isFunctionDeclaration(st) && st.name !== undefined) {
          out.set(st.name.text, 'other');
        }
      }
      return out;
    }
    if (ts.isFunctionLike(n)) {
      for (const p of n.parameters) bind(p.name, undefined, out);
      return out;
    }
    if (ts.isCatchClause(n) && n.variableDeclaration !== undefined) {
      bind(n.variableDeclaration.name, undefined, out);
      return out;
    }
    return null;
  };
  const resolve = (id: ts.Identifier): Kind | null => {
    for (let p: ts.Node | undefined = id.parent; p !== undefined; p = p.parent) {
      const k = declsOf(p)?.get(id.text);
      if (k !== undefined) return k;
    }
    return null;
  };
  let n = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const c = node.expression;
      if (ts.isPropertyAccessExpression(c) && c.name.text === 'veto') n++;
      else if (
        ts.isElementAccessExpression(c) &&
        (ts.isStringLiteral(c.argumentExpression) ||
          ts.isNoSubstitutionTemplateLiteral(c.argumentExpression)) &&
        c.argumentExpression.text === 'veto'
      )
        n++;
      else if (ts.isIdentifier(c) && resolve(c) === 'alias') n++;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return n;
}
/** 入口闭包的违规项:无法解析的相对 import + 非字面量 import() / require()(后者不会把目标加入 c.files,只记进 c.dynamic)。真实入口与虚拟探针共用 */
const closureViolations = (c: { unresolved: string[]; dynamic: string[] }): string[] => [
  ...c.unresolved,
  ...c.dynamic,
];
const CALLERS_ALLOWED = ['src/rsi/personal/effects-adapter.ts'];
const offenders = (files: Record<string, string>): string[] =>
  Object.entries(files)
    .filter(([rel, src]) => !CALLERS_ALLOWED.includes(rel) && vetoCalls(rel, src) > 0)
    .map(([rel]) => rel);

describe('D3c 架构门', () => {
  it('user_veto_port_sole_caller_is_effects_adapter:src/rsi/** 里 .veto( 的调用者只有 effects-adapter.ts;适配器自身确有调用(自检);正向对照:别处调用被报出', async () => {
    const files: Record<string, string> = {};
    for (const f of await walk(path.join(ROOT, 'src'))) {
      files[path.relative(ROOT, f).split(path.sep).join('/')] = readTextSync(f);
    }
    expect(Object.keys(files).length).toBeGreaterThan(300);
    expect(
      vetoCalls('a.ts', files['src/rsi/personal/effects-adapter.ts'] as string),
    ).toBeGreaterThan(0);
    expect(offenders(files)).toEqual([]);
    expect(
      offenders({
        'src/rsi/auto/write/evil.ts': 'export const f = (p: { veto(): void }) => p.veto();',
        'src/rsi/personal/effects-adapter.ts': 'x.veto(1)',
      }),
    ).toEqual(['src/rsi/auto/write/evil.ts']);
    // 各调用形态的阳性对照(每种单独被报出;无关的同名标识符不误报)
    const evil = (code: string): string[] => offenders({ 'src/rsi/auto/write/evil.ts': code });
    for (const code of [
      'export const f = (p: P) => p.veto(1);',
      "export const f = (p: P) => p['veto'](1);",
      'export const f = (p: P) => p[`veto`](1);',
      'export const f = (p: P) => { const { veto } = p; return veto(1); };',
      'export const f = (p: P) => { const { veto: v } = p; return v(1); };',
      'export const f = ({ veto }: P) => veto(1);',
      "export const f = (p: P) => { const { 'veto': v } = p; return v(1); };",
      // 成员取值别名(验收评审二轮低 1)
      'export const f = (p: P) => { const invoke = p.veto; return invoke(1); };',
      "export const f = (p: P) => { const invoke = p['veto']; return invoke(1); };",
      'export const f = (p: P) => { const invoke = p.veto!; return invoke(1); };',
      // 别名在外层、调用在内层嵌套函数里(未被遮蔽)
      'export const f = (p: P) => { const invoke = p.veto; return () => invoke(1); };',
    ])
      expect(evil(code), code).toEqual(['src/rsi/auto/write/evil.ts']);
    for (const code of [
      'export const veto = (x: number) => x; export const g = veto(1);',
      "export const f = (p: P, k: string) => p[k](1) + p['lift'](1);",
      'export const f = (p: P) => { const { lift } = p; return lift(1); };',
      // 遮蔽的阴性对照:别处的同名解构 / 别名不误伤;内层形参 / 局部同名声明遮蔽外层别名
      'export const f = (p: P) => { const { veto } = p; return veto; };\nexport const g = (veto: F) => veto(1);',
      'const { veto } = p0;\nexport const g = (veto: F) => veto(1);',
      'const invoke = p0.veto;\nexport const g = (invoke: F) => invoke(1);',
      'export const f = (p: P) => { const invoke = p.veto; return () => { const invoke = (n: number) => n; return invoke(1); }; };',
      'export const f = (p: P) => { const invoke = p.other; return invoke(1); };',
      "export const f = (p: P) => { const veto = 'lift'; const invoke = p[veto]; return invoke(1); };",
    ])
      expect(evil(code), code).toEqual([]);
  });

  it('②a 惰性:新工厂文件存在(自检);两个 import 工厂的装配根换成空模块后,任何生产入口闭包(运行时与含类型两种口径)都不含它们;无非字面量 import', () => {
    for (const f of NEW_FILES) expect(existsSync(path.join(ROOT, f)), f).toBe(true);
    expect(ENTRIES.length).toBeGreaterThanOrEqual(12);
    for (const r of ASSEMBLY_ROOTS) expect(existsSync(path.join(ROOT, r)), r).toBe(true);
    for (const includeTypes of [false, true]) {
      const c = closureOf(ENTRIES, { includeTypes, virtual: stubRoots() });
      expect(c.files.size).toBeGreaterThan(50);
      expect(
        NEW_FILES.filter((f) => c.files.has(f)),
        `includeTypes=${includeTypes}`,
      ).toEqual([]);
      // 非字面量 import() / require() 不会把目标加入 c.files,只记进 c.dynamic:入口侧也必须为空,否则惰性门可被绕过
      expect(closureViolations(c), `includeTypes=${includeTypes}`).toEqual([]);
    }
  });

  it('②b 不切装配根:每个入口闭包里的七个工厂恰为该入口类的登记集合(多一个即红;登记的都被到达)', () => {
    for (const includeTypes of [false, true]) {
      for (const entry of ENTRIES) {
        const c = closureOf([entry], { includeTypes });
        expect(closureViolations(c), entry).toEqual([]);
        const got = NEW_FILES.filter((f) => c.files.has(f)).sort();
        const want = WORKER_CHAIN_ENTRIES.includes(entry)
          ? [...NEAR_PAIR, ...GROWTH_ONLY]
          : NEAR_CHAIN_ENTRIES.includes(entry)
            ? NEAR_PAIR
            : [];
        expect(got, `${entry} includeTypes=${includeTypes}`).toEqual([...want].sort());
      }
    }
  });

  it('正向对照:虚拟入口用非字面量 import() / require() 加载工厂时,闭包扫描记入 dynamic(入口侧 dynamic 断言有效)', () => {
    for (const code of [
      'export const load = (m: string) => import(m);',
      'declare const require: (m: string) => unknown;\nexport const x = (m: string) => require(m);',
    ]) {
      const c = closureOf(['src/rsi/inert-probe.ts'], {
        virtual: { 'src/rsi/inert-probe.ts': code },
      });
      expect(closureViolations(c), code).not.toEqual([]);
    }
  });

  it('正向对照:虚拟入口 import 新工厂时,闭包含它们(检查有效)', () => {
    const c = closureOf(['src/rsi/inert-probe.ts'], {
      virtual: {
        'src/rsi/inert-probe.ts':
          "import { makeMarksStore } from './store/marks-store.js';\nimport { makeNearFpSource } from './personal/fp/near-source.js';\nexport const x = [makeMarksStore, makeNearFpSource];",
      },
    });
    expect(c.files.has('src/rsi/store/marks-store.ts')).toBe(true);
    expect(c.files.has('src/rsi/personal/fp/near-source.ts')).toBe(true);
  });

  it('effects-adapter.ts 的闭包(含类型)不含 fp/ 与 facts/:适配器只依赖 near-port.ts;near-port.ts 在闭包里(自检)', () => {
    const c = closureOf(['src/rsi/personal/effects-adapter.ts'], { includeTypes: true });
    expect([...c.files].filter((f) => /\/personal\/(fp|facts)\//.test(f))).toEqual([]);
    expect(c.files.has('src/rsi/personal/near-port.ts')).toBe(true);
  });

  it('新工厂自身的运行时闭包不含增影响汇点(提交 / 建仓 / canary 写者)与语料工具', () => {
    for (const f of NEW_FILES) {
      const c = closureOf([f], { includeTypes: false });
      expect(
        GROWTH_SINKS.filter((s) => c.files.has(s)),
        f,
      ).toEqual([]);
      expect(
        [...c.files].filter((x) => x.startsWith('test/') || x.includes('near-fp-corpus')),
        f,
      ).toEqual([]);
      expect(c.dynamic, f).toEqual([]);
    }
  });

  it('不置真任何能力键:生产能力表为真的键恰为 taint_scan / worker_safety_skeleton 加 D3b 的 gitdir_tight / gitpath_wired、D3a 的 purge_personal_rewrite;D3-nf(W0-50 占位)起 near_fp_producer 也为真', () => {
    expect(
      Object.entries(PRODUCTION_CAPABILITY_TABLE)
        .filter(([, v]) => v)
        .map(([k]) => k)
        .sort(),
    ).toEqual([
      // W10b M3(W0-53 占位):准入子步真调用 `stepAdmission`(`w10b-m3/admission-e2e.test.ts`)
      'admission_wired',
      // D3d(W0-40第 7 条)迁移:`assemble-growth.ts` 注入后三键置真(依据:契约把置真绑定到注入它的提交);其余真假集合不变
      // CAP-B(W0-46 占位):`audit_appender` / `audit_compaction` / `effects_ledger_write` 在两处装配点真接线后置真(`capb/capb-wiring.test.ts`)
      // CAP-AS(W0-47 占位):`audit_sweep` / `recovery_scan` 在 S1 第 6 步 + 终态效果恢复真接线后置真(`capas/capas-wiring.test.ts`)
      'audit_appender',
      'audit_compaction',
      'audit_sweep',
      // W10b M4c(W0-53 占位):暂停解除后重授
      'canary_grant_durable',
      'creation_ready_real',
      // W10b M4b(W0-53 占位):常驻占用
      'deployed_residents',
      'effects_ledger_write',
      'facts_provider_complete',
      'fp_key',
      'gitdir_tight',
      'gitpath_wired',
      // W10b M4(W0-53 占位):`grant_input_source` / `growth_guard` / `judge_source`(`w10b-m4/grant-e2e.test.ts`)
      'grant_input_source',
      'growth_guard',
      'growth_storage_guard',
      'judge_source',
      'ledger_consume_g4',
      'ledger_consume_ingest',
      // D3-nf(W0-50 占位):近似指纹算法冻结,两处装配点注入产生方(`d3nf/near-freeze-e2e.test.ts`)
      'near_fp_producer',
      'purge_personal_rewrite',
      'recovery_scan',
      'seal_stamp_all_producers',
      // W10b M4b(W0-53 占位):shadow 计数来源
      'shadow_counts_source',
      'taint_scan',
      'worker_safety_skeleton',
    ]);
    expect(PRODUCTION_CAPABILITY_TABLE.near_fp_producer).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 增长链只经登记的入边接线(R5-1):②a 把两个装配根换成空模块后比较「闭包集合」,会被「保留原链、另加一条直连 import」藏住
// (不切时增长文件本来就可达,集合不变;切根时新边同样被空模块遮住)。所以另钉**入边**:谁 import 这两个装配根,按 AST 精确登记。
// ---------------------------------------------------------------------------
/** 文件里解析到仓库内某个 `.ts` 的全部模块说明符(静态 import / export from / import() 与 require() 的字面量;AST,注释 / 字符串内容不算) */
export function resolvedSpecs(file: string, source: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out: string[] = [];
  const add = (spec: string): void => {
    if (spec.startsWith('.')) {
      out.push(path.posix.join(path.posix.dirname(file), spec).replace(/\.js$/, '.ts'));
    }
  };
  const visit = (n: ts.Node): void => {
    if (
      (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) &&
      n.moduleSpecifier !== undefined &&
      ts.isStringLiteralLike(n.moduleSpecifier)
    ) {
      add(n.moduleSpecifier.text);
    } else if (ts.isCallExpression(n)) {
      const a = n.arguments[0];
      const isLoad =
        n.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(n.expression) && n.expression.text === 'require');
      if (isLoad && a !== undefined && ts.isStringLiteralLike(a)) add(a.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

const importersIn = (files: Record<string, string>, target: string): string[] =>
  Object.entries(files)
    .filter(([f, text]) => resolvedSpecs(f, text).includes(target))
    .map(([f]) => f)
    .sort();

describe('R5-1 装配根的入边登记', () => {
  const NEAR = 'src/rsi/assemble-near.ts';
  const GROWTH = 'src/rsi/assemble-growth.ts';
  it('assemble-near 只被 assemble-write / assemble-personal 引入;assemble-growth 只被 assemble-worker 引入(src 下全部 .ts;含 cli.ts 同级入口)', async () => {
    const files: Record<string, string> = {};
    const walk = async (dir: string): Promise<void> => {
      for (const e of await readDir(path.join(ROOT, dir))) {
        const rel = `${dir}/${e.name}`;
        if (e.isDirectory) await walk(rel);
        else if (e.isFile && rel.endsWith('.ts')) files[rel] = readTextSync(path.join(ROOT, rel));
      }
    };
    await walk('src');
    if (existsSync(path.join(ROOT, 'cli.ts')))
      files['cli.ts'] = readTextSync(path.join(ROOT, 'cli.ts'));
    expect(Object.keys(files).length, '递归扫描必须真的看到文件').toBeGreaterThan(50);
    expect(importersIn(files, NEAR)).toEqual([
      'src/rsi/assemble-personal.ts',
      'src/rsi/assemble-write.ts',
    ]);
    expect(importersIn(files, GROWTH)).toEqual(['src/rsi/assemble-worker.ts']);
    // D3f(W0-41):命令路径的重查探针装配只被 assemble-write 引入
    expect(importersIn(files, 'src/rsi/assemble-gate-probe.ts')).toEqual([
      'src/rsi/assemble-write.ts',
    ]);
  });
  it('负对照:保留原链、另在 cli.ts / 命令文件里直连这两个装配根(静态 / 动态 / require / export from)→ 入边扫描报出;注释与字符串里的名字不算', () => {
    const files: Record<string, string> = {
      'src/rsi/assemble-worker.ts': "import { makeGrowthStep } from './assemble-growth.js';",
      'src/cli.ts': "import { makeGrowthStep } from './rsi/assemble-growth.js';",
      'src/commands/x.ts': "export const load = () => import('../rsi/assemble-growth.js');",
      'src/commands/y.ts':
        "declare const require: (m: string) => unknown;\nrequire('../rsi/assemble-near.js');",
      'src/commands/z.ts': "export { makeNearSourceFor } from '../rsi/assemble-near.js';",
      'src/commands/ok.ts':
        "// import './rsi/assemble-growth.js'\nexport const s = './rsi/assemble-growth.js';",
    };
    expect(importersIn(files, 'src/rsi/assemble-growth.ts')).toEqual([
      'src/cli.ts',
      'src/commands/x.ts',
      'src/rsi/assemble-worker.ts',
    ]);
    expect(importersIn(files, 'src/rsi/assemble-near.ts')).toEqual([
      'src/commands/y.ts',
      'src/commands/z.ts',
    ]);
  });
});
