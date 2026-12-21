/**
 * 惰性闸(V1.5 块 i)用的导入图审计:对一组「路径 → 源码文本」(路径相对仓库根,正斜杠)的纯函数,没有 I/O。
 * 真实 `src/` 与运行时构造的临时夹具共用同一份判定逻辑。
 *
 * 口径(保守,宁可多报):
 *  - 边 = 静态 `import` / `export ... from` / `import x = require()` / 字面量 `import('...')` / 字面量 `require('...')`;
 *    纯类型导入也算边(闭包要的是「可达」,不是「运行时可达」)。
 *  - 相对说明符按 `.js` → `.ts`、补 `.ts`、补 `/index.ts` 解析;不以 `.` 开头的说明符是外部包,不进图;
 *    但以 `#`(package imports)、`file:`、`data:`(不分大小写)、`/` 开头的说明符能指回仓库内文件,一律记入 `unresolved`(仓库没有 tsconfig paths / baseUrl / package imports,由 imports 测试断言)。
 *  - 任何 `createRequire` 标识符、以及不是「直接调用」的 `require` 引用(别名、传参、`require.resolve` 等)、`x.require(...)` 属性调用、
 *    下标 / 计算属性写法的 `['require']` `['createRequire']` 都记入 `unresolved`:经它们产生的导入看不见。
 *  - 相对说明符解析不到文件、或动态导入 / require 的实参不是字面量 → 记入 `unresolved`(来源不可知,fail-closed:调用方须判空)。
 *  - 任何名为 `require` 的属性读取(`x.require`、`module.require`、`(0, globalThis.require)(...)`)一律记入 `unresolved`,不论接收方是什么、是否被调用;
 *    取舍:`{ require: 1 }.require` 这类无害读取也会被报(宁可多报;仓库真实树里没有任何 `require` 引用,由 imports 测试的真实树用例保证 `unresolved` 为空)。
 *    对象字面量里的 `require` 键、方法名、声明名本身不报。
 *  - 字符串 / 无插值模板键 `'require'` `'createRequire'` 出现在下标、计算属性名、解构的 propertyName、import / export specifier 的 propertyName 位置,同样记入 `unresolved`。
 * 威胁模型(如实):防的是「误接线」(有人顺手把 calib/ 接进生产闭包),不是对抗性混淆;能写出任意拼接 / eval 的人不在本审计的防护范围内。
 * 正向判定在运行期的惰性由常量 `RSI_DECIDE_BETTER_ENABLED` 恒为假兜底,本审计与它互补、不替代。
 * 局限(如实):静态审计,不证明运行时数据流;经运行时拼出的路径只能靠 `unresolved` 暴露。
 */
import * as path from 'node:path';
import ts from 'typescript';

export type Sources = ReadonlyMap<string, string>;

export interface GraphEdges {
  /** 文件 → 其直接依赖的文件(已解析) */
  readonly edges: ReadonlyMap<string, ReadonlySet<string>>;
  /** 来源不可知的导入:`文件: 说明符原文或 <dynamic>` */
  readonly unresolved: readonly string[];
}

const posix = path.posix;

function resolveRel(from: string, spec: string, files: ReadonlySet<string>): string | null {
  const base = posix.normalize(posix.join(posix.dirname(from), spec));
  const stem = base.replace(/\.(?:m|c)?js$/, '');
  for (const c of [`${stem}.ts`, `${base}.ts`, `${base}/index.ts`, base]) {
    if (files.has(c)) return c;
  }
  return null;
}

function literalOf(e: ts.Expression | undefined): string | undefined {
  if (e === undefined) return undefined;
  return ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e) ? e.text : undefined;
}

/** 一个文件里的全部导入说明符;`null` 表示一处来源不可知的动态导入 / require */
export function specifiersOf(rel: string, text: string): Array<string | null> {
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out: Array<string | null> = [];
  const walk = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
      if (n.moduleSpecifier !== undefined) out.push(literalOf(n.moduleSpecifier) ?? null);
    } else if (ts.isImportEqualsDeclaration(n)) {
      if (ts.isExternalModuleReference(n.moduleReference)) {
        out.push(literalOf(n.moduleReference.expression) ?? null);
      }
    } else if (ts.isImportTypeNode(n)) {
      if (ts.isLiteralTypeNode(n.argument)) {
        out.push(literalOf(n.argument.literal as ts.Expression) ?? null);
      } else out.push(null);
    } else if (ts.isCallExpression(n)) {
      const isDyn = n.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isReq = ts.isIdentifier(n.expression) && n.expression.text === 'require';
      if (isDyn || isReq) out.push(literalOf(n.arguments[0]) ?? null);
      // 属性型 `x.require`(调用与否)由下面的标识符分支统一处理
    } else if (
      (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) &&
      (n.text === 'require' || n.text === 'createRequire') &&
      ((ts.isElementAccessExpression(n.parent) && n.parent.argumentExpression === n) ||
        ts.isComputedPropertyName(n.parent) ||
        ((ts.isBindingElement(n.parent) ||
          ts.isImportSpecifier(n.parent) ||
          ts.isExportSpecifier(n.parent)) &&
          n.parent.propertyName === n))
    ) {
      // mod['createRequire'](...) / globalThis[`require`] / { ['createRequire']: cr } = mod / { 'require': r } = g / import { 'createRequire' as c }
      out.push(null);
    } else if (ts.isIdentifier(n)) {
      if (n.text === 'createRequire') out.push(null);
      else if (n.text === 'require' && isRequireReference(n)) out.push(null);
    }
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return out;
}

/** `require` 标识符是否是「值引用」(而非直接调用的被调方、对象字面量键 / 方法名 / 声明名;`x.require` 属性读取算引用) */
function isRequireReference(n: ts.Identifier): boolean {
  const p = n.parent;
  if (ts.isCallExpression(p) && p.expression === n) return false;
  if (
    (ts.isVariableDeclaration(p) ||
      ts.isParameter(p) ||
      ts.isBindingElement(p) ||
      ts.isPropertyAssignment(p) ||
      ts.isPropertySignature(p) ||
      ts.isMethodDeclaration(p) ||
      ts.isFunctionDeclaration(p)) &&
    p.name === n
  ) {
    return false;
  }
  return true;
}

export function buildGraph(sources: Sources): GraphEdges {
  const files = new Set(sources.keys());
  const edges = new Map<string, Set<string>>();
  const unresolved: string[] = [];
  for (const [rel, text] of sources) {
    const out = new Set<string>();
    edges.set(rel, out);
    for (const spec of specifiersOf(rel, text)) {
      if (spec === null) {
        unresolved.push(`${rel}: <dynamic>`);
        continue;
      }
      if (/^(?:#|file:|data:|\/)/i.test(spec)) {
        unresolved.push(`${rel}: ${spec}`);
        continue;
      }
      if (!spec.startsWith('.')) continue;
      const to = resolveRel(rel, spec, files);
      if (to === null) unresolved.push(`${rel}: ${spec}`);
      else out.add(to);
    }
  }
  return { edges, unresolved: unresolved.sort() };
}

/** 从 roots 出发的传递闭包(含 roots 自身) */
export function closureOf(g: GraphEdges, roots: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const stack = [...roots];
  while (stack.length > 0) {
    const f = stack.pop() as string;
    if (seen.has(f)) continue;
    seen.add(f);
    for (const t of g.edges.get(f) ?? []) if (!seen.has(t)) stack.push(t);
  }
  return seen;
}

/** 生产闭包的根:装配、个人层、canary、worker、钩子入口、L0(块 i 的导入图范围) */
export const PROD_ROOT_CLASSES: ReadonlyArray<{ id: string; test: (rel: string) => boolean }> = [
  { id: 'assemble', test: (r) => /^src\/rsi\/assemble[^/]*\.ts$/.test(r) },
  { id: 'personal', test: (r) => r.startsWith('src/rsi/personal/') },
  { id: 'canary', test: (r) => r.startsWith('src/rsi/canary/') },
  { id: 'worker', test: (r) => /^src\/rsi\/worker[^/]*\.ts$/.test(r) },
  { id: 'hook_entry', test: (r) => r === 'src/rsi/hook-entry.ts' },
  { id: 'l0', test: (r) => r.startsWith('src/rsi/l0/') },
];

export const CALIB_DIR = 'src/rsi/calib/';

export interface CalibAudit {
  /** 每类根各有多少个文件(守卫不是空集恒真的证据之一) */
  rootCounts: Record<string, number>;
  closureSize: number;
  /** 闭包里属于 calib/ 的文件 */
  leaked: string[];
  /** 从哪个根经哪条路径到达泄漏文件(每个泄漏文件一条,便于定位) */
  paths: string[];
  unresolved: readonly string[];
}

/** 找出 calib/ 泄漏进生产闭包的路径(BFS 记前驱) */
export function auditCalibIsolation(sources: Sources): CalibAudit {
  const g = buildGraph(sources);
  const rootCounts: Record<string, number> = {};
  const roots: string[] = [];
  for (const cls of PROD_ROOT_CLASSES) {
    const fs = [...sources.keys()].filter((r) => cls.test(r)).sort();
    rootCounts[cls.id] = fs.length;
    roots.push(...fs);
  }
  const prev = new Map<string, string | null>();
  const queue: string[] = [];
  for (const r of roots) {
    prev.set(r, null);
    queue.push(r);
  }
  for (let i = 0; i < queue.length; i++) {
    const f = queue[i] as string;
    for (const t of g.edges.get(f) ?? []) {
      if (prev.has(t)) continue;
      prev.set(t, f);
      queue.push(t);
    }
  }
  const leaked = [...prev.keys()].filter((f) => f.startsWith(CALIB_DIR)).sort();
  const paths = leaked.map((f) => {
    const chain: string[] = [];
    for (let c: string | null | undefined = f; c !== null && c !== undefined; c = prev.get(c)) {
      chain.unshift(c);
    }
    return chain.join(' -> ');
  });
  return { rootCounts, closureSize: prev.size, leaked, paths, unresolved: g.unresolved };
}

/**
 * 评估日志只许校准报告读(R21-25.1):决策路径目录(analysis / personal / canary)里,除日志模块自己外,
 * 任何文件不得 import 日志模块、不得引用日志文件名常量或其字面量。返回违规文件。
 */
export const JOURNAL_MODULE = /^src\/rsi\/analysis\/journal[^/]*\.ts$/;
/** 日志文件名常量的定义处:只有这一个文件可以在闭包里提到日志文件名(不是整个 `src/contracts/`) */
export const JOURNAL_NAME_DEFINITIONS: readonly string[] = ['src/contracts/rsi.ts'];
export const DECISION_DIRS = ['src/rsi/analysis/', 'src/rsi/personal/', 'src/rsi/canary/'] as const;

export function journalReaders(sources: Sources): {
  scanned: number;
  offenders: string[];
  unresolved: readonly string[];
} {
  const g = buildGraph(sources);
  const decision = [...sources.keys()].filter(
    (r) => DECISION_DIRS.some((d) => r.startsWith(d)) && !JOURNAL_MODULE.test(r),
  );
  const offenders: string[] = [];
  const nameRe = new RegExp(['RSI_EVAL', 'JOURNAL_FILE'].join('_'));
  const literalRe = new RegExp(['eval', 'journal'].join('-'));
  const mentions = (f: string): boolean => {
    const text = sources.get(f) as string;
    return nameRe.test(text) || literalRe.test(text);
  };
  for (const f of decision) {
    // 传递闭包:经任意中间模块(不论在不在决策目录里)到达日志模块 = 违规;
    // 闭包里除常量定义文件(JOURNAL_NAME_DEFINITIONS)与日志模块外,任何文件引用日志文件名常量 / 字面量也算(换个名字读同一个文件)
    const reach = closureOf(g, [f]);
    let bad = mentions(f);
    for (const t of reach) {
      if (t === f) continue;
      if (JOURNAL_MODULE.test(t)) bad = true;
      else if (!JOURNAL_NAME_DEFINITIONS.includes(t) && mentions(t)) bad = true;
    }
    if (bad) offenders.push(f);
  }
  return { scanned: decision.length, offenders: offenders.sort(), unresolved: g.unresolved };
}
