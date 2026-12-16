/**
 * 「不可绕」静态审计(W0-44 第 14 条,S3):对一组 `路径 → 源码文本` 的纯函数,没有 I/O。
 * 测试用真实 `src/` 的文本喂它,负例用内存里改写过的文本喂它,同一份判定逻辑两边共用。
 *
 * 审计的是**相位闸的缝**,不是证明动态数据流:
 *   - {@link seamDecls}:名字匹配 /phase|wired/i、类型像「相位 / 能力集合」(number / Set,或无标注但有缺省值)的**每一个**参数 / 属性声明
 *     (可选、带缺省、必填都计;键含外层具名声明,按出现次数精确比对,不用 Set 吞重复项);
 *   - {@link entrySignatures}:相位闸入口函数的形参列表原文与入口依赖接口的成员名表(缝被改名 / 改必填 / 新增成员都会变);
 *   - {@link entryUses}:入口函数的**每一处引用**:只许「声明 / 无改名 import / 直接被调用」三种位置,其余(别名、再导出、当函数值传递、
 *     字符串键访问)一律记为逃逸;每个直接调用点记下实参原文(对象字面量只摘出名字匹配的属性并标出展开 / 计算键);
 *   - {@link rawPhaseRefs}:`RSI_AUTO_PHASE` 标识符 / 相位环境变量名字符串在 `src/` 里的全部出现位置。
 * 局限(如实):名字与类型启发式、调用点文本登记;不跟踪别名之后的数据流,也不证明登记文本之外的内部透传没被改源——
 * 后者由各消费方的单测与 `rawPhaseRefs` 的「`src/` 里只有定义处读裸常量」共同兜底。
 * 静态字面量计算属性名(`['phase']`、`deps['phase']`)与标识符 / 点号写法同一规则:声明、缺省值审计、调用点摘要、供值封闭共用同一个
 * 静态属性读取规范化({@link staticRead} / {@link render}),不各抄一份;缺省取值封闭在 AST 上校验整条 `??` 链 / 整个初始化器的形状;
 * 说明符不是字面量的动态导入(来源不可知)按「携带入口」同一规则 fail-closed。纯类型位置(`import type * as h`、`typeof h`、`h.T`)不算运行时引用。
 * 保证范围与已知不覆盖的写法(运行时数据流算出的键等)以 docs/contracts.md W0-44 第 14 条为准:本审计是纵深防御,运行时闸兜底。
 */
import ts from 'typescript';

export type Sources = ReadonlyMap<string, string>;

const SEAM_NAME = /phase|wired/i;
const CARRIER_TYPE = /\bnumber\b|\bReadonlySet\b|\bSet</;
const PHASE_FILE = 'src/contracts/rsi.ts';

/** 解析缓存(键 = 路径 + 文本):整个 `src/` 反复审计时每份文本只解析一次;被改写的文本是另一个键,照常重新解析 */
const PARSED = new Map<string, ts.SourceFile>();
function parse(rel: string, text: string): ts.SourceFile {
  const key = `${rel}\u0000${text}`;
  let sf = PARSED.get(key);
  if (sf === undefined) {
    sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    PARSED.set(key, sf);
  }
  return sf;
}

/**
 * 每文件结果缓存(只提速,不改判定):`rel → ctx → { text, value }`。判定函数对单个文件的结果只取决于「该文件文本 + ctx」,
 * ctx 把跨文件的输入(入口名表、携带入口的模块表等)序列化进来;文本或 ctx 任一不同就是另一条缓存,重新计算。
 * 负例每次只改写一两个文件,其余近千份真实源码不必重复遍历 AST。
 */
class FileMemo<T> {
  private readonly store = new Map<string, Map<string, { text: string; value: T }>>();
  get(rel: string, text: string, ctx: string): T | undefined {
    const hit = this.store.get(rel)?.get(ctx);
    return hit !== undefined && hit.text === text ? hit.value : undefined;
  }
  set(rel: string, text: string, ctx: string, value: T): void {
    let per = this.store.get(rel);
    if (per === undefined) {
      per = new Map();
      this.store.set(rel, per);
    }
    per.set(ctx, { text, value });
  }
}

const squash = (t: string): string => t.replace(/\s+/g, ' ').trim();
/** 去掉块注释 / 行注释(形参原文里的注释改动不应让登记变红;本审计只对 `src/` 的类型签名用,字符串里不会出现 `//`) */
const stripComments = (t: string): string =>
  t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

/** 静态可知的字面量文本(字符串 / 无替换模板);其余 = `undefined` */
function literalText(e: ts.Expression): string | undefined {
  const x = unparen(e);
  return ts.isStringLiteral(x) || ts.isNoSubstitutionTemplateLiteral(x) ? x.text : undefined;
}

/** 属性名;静态字面量计算名(`['phase']` / `[`phase`]`)与标识符 / 字符串名同一口径,非字面量计算名 = `undefined` */
function propName(n: ts.PropertyName | ts.BindingName | undefined): string | undefined {
  if (n === undefined) return undefined;
  if (ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isNumericLiteral(n)) return n.text;
  if (ts.isComputedPropertyName(n)) return literalText(n.expression);
  return undefined;
}

/** 最近的具名外层声明(函数 / 类 / 接口 / 类型别名 / 方法 / 变量) */
function ownerOf(node: ts.Node): string {
  for (let p: ts.Node | undefined = node.parent; p !== undefined; p = p.parent) {
    if (
      (ts.isFunctionDeclaration(p) ||
        ts.isClassDeclaration(p) ||
        ts.isInterfaceDeclaration(p) ||
        ts.isTypeAliasDeclaration(p) ||
        ts.isMethodDeclaration(p)) &&
      p.name !== undefined
    ) {
      return p.name.getText();
    }
    if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text;
  }
  return '<top>';
}

/** 绑定名(含对象 / 数组解构里的每个名字) */
function bindingNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  const out: string[] = [];
  for (const e of name.elements) if (!ts.isOmittedExpression(e)) out.push(...bindingNames(e.name));
  return out;
}

/** 越过括号与 `as` / `satisfies` / `!` 的外层节点(用来判断函数表达式是否被立即调用) */
function unparenUp(n: ts.Node): ts.Node {
  let x = n;
  while (
    ts.isParenthesizedExpression(x.parent) ||
    ts.isAsExpression(x.parent) ||
    ts.isSatisfiesExpression(x.parent) ||
    ts.isNonNullExpression(x.parent)
  ) {
    x = x.parent;
  }
  return x;
}

function visitAll(sf: ts.SourceFile, fn: (n: ts.Node) => void): void {
  const walk = (n: ts.Node): void => {
    fn(n);
    ts.forEachChild(n, walk);
  };
  walk(sf);
}

/** 排序后的键清单(重复项保留);键 = `文件#外层声明.名字` + `?`(可选或带缺省) */
export function seamDecls(sources: Sources): string[] {
  const out: string[] = [];
  for (const [rel, text] of sources) {
    const sf = parse(rel, text);
    visitAll(sf, (n) => {
      let name: string | undefined;
      let typeText: string | undefined;
      let optional = false;
      let hasInit = false;
      if (ts.isParameter(n)) {
        name = ts.isIdentifier(n.name) ? n.name.text : undefined;
        typeText = n.type?.getText(sf);
        optional = n.questionToken !== undefined;
        hasInit = n.initializer !== undefined;
      } else if (ts.isPropertySignature(n) || ts.isPropertyDeclaration(n)) {
        name = propName(n.name);
        typeText = n.type?.getText(sf);
        optional = n.questionToken !== undefined;
        hasInit = ts.isPropertyDeclaration(n) && n.initializer !== undefined;
      } else {
        return;
      }
      if (name === undefined || !SEAM_NAME.test(name)) return;
      const carrier = typeText === undefined ? hasInit : CARRIER_TYPE.test(typeText);
      if (!carrier) return;
      out.push(`${rel}#${ownerOf(n)}.${name}${optional || hasInit ? '?' : ''}`);
    });
  }
  return out.sort();
}

/**
 * 入口函数形参列表原文 `文件#函数(形参…)` 与入口依赖接口成员名表 `文件#接口{成员,…}`(排序)。
 * 入口函数 / 接口在 `sources` 里找不到 = 记 `<缺失>` 键(改名 / 搬家同样变红)。
 */
export function entrySignatures(
  sources: Sources,
  fns: readonly string[],
  ifaces: readonly string[],
): string[] {
  const out: string[] = [];
  const foundFn = new Set<string>();
  const foundIface = new Set<string>();
  for (const [rel, text] of sources) {
    const sf = parse(rel, text);
    visitAll(sf, (n) => {
      if (ts.isFunctionDeclaration(n) && n.name !== undefined && fns.includes(n.name.text)) {
        foundFn.add(n.name.text);
        out.push(
          `${rel}#${n.name.text}(${squash(stripComments(n.parameters.map((p) => p.getText(sf)).join(', ')))})`,
        );
      } else if (ts.isInterfaceDeclaration(n) && ifaces.includes(n.name.text)) {
        foundIface.add(n.name.text);
        const members = n.members.map((m) => propName(m.name) ?? '<computed>');
        out.push(`${rel}#${n.name.text}{${[...members].sort().join(',')}}`);
      }
    });
  }
  for (const f of fns) if (!foundFn.has(f)) out.push(`<缺失函数>#${f}`);
  for (const i of ifaces) if (!foundIface.has(i)) out.push(`<缺失接口>#${i}`);
  return out.sort();
}

/** 去掉括号 / `as` / `satisfies` / 非空断言包裹(这些包裹不改变值,别让对象字面量躲在后面逃过摘要) */
function unparen(e: ts.Expression): ts.Expression {
  let x = e;
  for (;;) {
    if (
      ts.isParenthesizedExpression(x) ||
      ts.isAsExpression(x) ||
      ts.isSatisfiesExpression(x) ||
      ts.isNonNullExpression(x)
    ) {
      x = x.expression;
    } else {
      return x;
    }
  }
}

/** 只去掉括号(不去 `as` / `!`):渲染要保留这些包裹的原文 */
function stripParens(e: ts.Expression): ts.Expression {
  let x = e;
  while (ts.isParenthesizedExpression(x)) x = x.expression;
  return x;
}

/**
 * 静态属性读取的规范化(缺省值审计、调用点摘要、供值封闭三处共用同一个函数,不各抄一份):
 * `x.phase` / `x?.phase` / `x['phase']` / ``x[`phase`]`` / `(x).phase` → `{ obj, key }`;非字面量计算键与其它形状 = `undefined`。
 */
function staticRead(
  e: ts.Expression,
): { obj: ts.Expression; key: string; optional: boolean } | undefined {
  const x = unparen(e);
  if (ts.isPropertyAccessExpression(x)) {
    return { obj: x.expression, key: x.name.text, optional: x.questionDotToken !== undefined };
  }
  if (ts.isElementAccessExpression(x)) {
    const key = literalText(x.argumentExpression);
    return key === undefined
      ? undefined
      : { obj: x.expression, key, optional: x.questionDotToken !== undefined };
  }
  return undefined;
}

const IDENT_KEY = /^[A-Za-z_$][\w$]*$/;
const isLogical = (e: ts.Node): e is ts.BinaryExpression =>
  ts.isBinaryExpression(e) &&
  (e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
    e.operatorToken.kind === ts.SyntaxKind.BarBarToken);

/**
 * 表达式的规范化原文(登记键、调用点摘要的取值表达式都用它):字符串 / 无替换模板字面量键的读取写成点号形式,
 * 多余括号去掉,同运算符的 `??` / `||` 链拍平;认不出的形状保留空白规整后的原文(`as` / `!` / 调用 / 展开等不改写)。
 * 不等价的写法不会被映射成同一个文本(`||` 与 `??` 混用时保留括号)。
 */
function render(
  e: ts.Expression,
  sf: ts.SourceFile,
  ctx: ts.SyntaxKind | 'root' | 'none' = 'root',
): string {
  if (ts.isParenthesizedExpression(e)) {
    const inner = e.expression;
    // 括号里的可选链不能去括号(`(a?.b).c` 与 `a?.b.c` 的短路边界不同)
    const optionalChain = (inner.flags & ts.NodeFlags.OptionalChain) !== 0;
    if (
      !optionalChain &&
      (ts.isIdentifier(inner) ||
        ts.isPropertyAccessExpression(inner) ||
        ts.isElementAccessExpression(inner) ||
        ts.isParenthesizedExpression(inner))
    ) {
      return render(inner, sf, ctx);
    }
    if (isLogical(inner)) {
      return ctx === 'root' || ctx === inner.operatorToken.kind
        ? render(inner, sf, ctx)
        : `(${render(inner, sf, 'root')})`;
    }
    return squash(e.getText(sf));
  }
  if (isLogical(e)) {
    const k = e.operatorToken.kind;
    return `${render(e.left, sf, k)} ${e.operatorToken.getText(sf)} ${render(e.right, sf, k)}`;
  }
  if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) {
    const r = staticRead(e);
    if (r !== undefined && IDENT_KEY.test(r.key)) {
      return `${render(r.obj, sf, 'none')}${r.optional ? '?.' : '.'}${r.key}`;
    }
  }
  return squash(e.getText(sf));
}

/**
 * 对象字面量实参的摘要:只列名字匹配的属性(带初始化器原文),并标出展开 / 计算键 / 简写 / 方法,其余属性不进键。
 * 惯用的条件展开 `...(c ? { k: v } : {})` 不当作不透明展开,而是递归摘要其中的对象字面量(里面若有名字匹配的属性照样列出);
 * 其它展开一律记为 `...原文`(不透明)。
 */
function summarizeObject(o: ts.ObjectLiteralExpression, sf: ts.SourceFile): string {
  return `{${objectParts(o, sf).join(', ')}}`;
}

function objectParts(o: ts.ObjectLiteralExpression, sf: ts.SourceFile): string[] {
  const parts: string[] = [];
  for (const p of o.properties) {
    if (ts.isSpreadAssignment(p)) {
      const e = unparen(p.expression);
      if (
        ts.isConditionalExpression(e) &&
        ts.isObjectLiteralExpression(unparen(e.whenTrue)) &&
        ts.isObjectLiteralExpression(unparen(e.whenFalse)) &&
        (unparen(e.whenFalse) as ts.ObjectLiteralExpression).properties.length === 0
      ) {
        // 真分支里有任何名字匹配的属性(相位 / 能力集合)/ 展开 / 计算键 / 方法:条件决定「供不供值」,不能规整成无条件供值,
        // 整体按不透明展开记(供值封闭会拒绝);真分支只有无关属性时才沿用简化(它对相位缝没有任何贡献)
        const inner = objectParts(unparen(e.whenTrue) as ts.ObjectLiteralExpression, sf);
        if (inner.length > 0) parts.push(`...${squash(p.expression.getText(sf))}`);
      } else {
        parts.push(`...${squash(p.expression.getText(sf))}`);
      }
    } else if (ts.isShorthandPropertyAssignment(p)) {
      if (SEAM_NAME.test(p.name.text)) parts.push(`${p.name.text}(shorthand)`);
    } else if (ts.isPropertyAssignment(p)) {
      const nm = propName(p.name);
      if (nm === undefined && ts.isComputedPropertyName(p.name)) {
        // 非字面量计算键:取哪个属性静态不可知,原文记入摘要(供值封闭规则会拒绝它)
        parts.push(`[${squash(p.name.expression.getText(sf))}]`);
      } else if (
        nm !== undefined &&
        (SEAM_NAME.test(nm) || (nm === '__proto__' && !ts.isComputedPropertyName(p.name)))
      ) {
        // 静态字面量计算键(`['phase']: x`)与 `phase: x` 同一口径;非计算的 `__proto__: x` 在对象字面量里设置原型(计算键 `['__proto__']: x` 只建普通自有属性,不在此列):
        // `deps.phase` 的读取会读到继承值,所以同样摘要出来(供值封闭规则会拒绝它)
        parts.push(`${nm}: ${render(p.initializer, sf)}`);
      }
    } else if (ts.isMethodDeclaration(p) || ts.isGetAccessor(p) || ts.isSetAccessor(p)) {
      const nm = propName(p.name);
      if (nm === undefined || SEAM_NAME.test(nm)) parts.push(`${nm ?? '<computed>'}(method)`);
    }
  }
  return parts;
}

export interface Site {
  /** `文件#函数(实参摘要…)` */
  key: string;
  fn: string;
  /** 逐个实参的摘要(对象字面量只含名字匹配的属性、展开 / 计算键) */
  args: string[];
}

export interface EntryUses {
  /** 直接调用点 */
  sites: Site[];
  /** 逃逸:别名 import / 再导出 / 当函数值 / 字符串键访问,排序 */
  escapes: string[];
}

/** 模块名(无目录、无扩展名) */
const moduleBase = (spec: string): string =>
  (spec.split('/').pop() ?? spec).replace(/\.[cm]?[jt]s$/, '');

/** `await import(...)` / `import(...)`(含括号 / await 包裹) */
function isDynamicImport(e: ts.Expression): boolean {
  let x = unparen(e);
  if (ts.isAwaitExpression(x)) x = unparen(x.expression);
  return ts.isCallExpression(x) && x.expression.kind === ts.SyntaxKind.ImportKeyword;
}

/**
 * 标识符(或限定名)是否处在纯类型位置:`typeof h` / `typeof h.x` / 类型引用 `h.T`(沿 `A.B.C` 限定名链向上)。
 * `import x = h.y`(限定名但是值别名)不算类型位置。
 */
function inTypePosition(n: ts.Node): boolean {
  let top: ts.Node = n;
  while (ts.isQualifiedName(top.parent) && top.parent.left === top) top = top.parent;
  const q = top.parent;
  return (
    (ts.isTypeQueryNode(q) && q.exprName === top) ||
    (ts.isTypeReferenceNode(q) && q.typeName === top) ||
    // `export type { ns }` / `export { type ns }`:不产生运行时导出
    (ts.isExportSpecifier(q) && (q.isTypeOnly || q.parent.parent.isTypeOnly))
  );
}

/** 解构模式里有非字面量计算键(`const { [k]: f } = ns`):取哪个导出静态不可知 */
function hasComputedBindingKey(name: ts.BindingName): boolean {
  if (!ts.isObjectBindingPattern(name)) return false;
  return name.elements.some(
    (e) =>
      (e.propertyName !== undefined &&
        ts.isComputedPropertyName(e.propertyName) &&
        !ts.isStringLiteral(e.propertyName.expression) &&
        !ts.isNoSubstitutionTemplateLiteral(e.propertyName.expression)) ||
      hasComputedBindingKey(e.name),
  );
}

/** 对象解构模式带剩余元素(`const { a, ...rest } = ns`):rest 绑定持有命名空间里其余全部导出 */
function hasRestBinding(name: ts.BindingName): boolean {
  return (
    ts.isObjectBindingPattern(name) && name.elements.some((e) => e.dotDotDotToken !== undefined)
  );
}

/** Promise 的转手方法:回调拿到(或返回的新 Promise 仍携带)整个命名空间 */
const PROMISE_CARRIERS: ReadonlySet<string> = new Set(['then', 'catch', 'finally']);

/** 标识符只是属性名 / 键(`o.ns`、`{ ns: 1 }`、`const { ns: x } = o`),不是同名局部的引用 */
function isNameOnly(n: ts.Identifier): boolean {
  const p = n.parent;
  return (
    (ts.isPropertyAccessExpression(p) && p.name === n) ||
    (ts.isPropertyAssignment(p) && p.name === n) ||
    (ts.isBindingElement(p) && p.propertyName === n)
  );
}

/**
 * 存档 Promise 标识符的转手用法:`p.then(cb)` / `p['then'](cb)`,或 `p.catch(h)` / `p.finally(h)` 的结果(可多级,可带括号)再被 `.then`。
 * 单独的 `p.catch(h)`(结果没有再被转手)不算。
 */
function promiseCarrierUse(id: ts.Identifier): boolean {
  let cur: ts.Node = id;
  for (;;) {
    let top = cur;
    while (ts.isParenthesizedExpression(top.parent)) top = top.parent;
    const a = top.parent;
    if (!(ts.isPropertyAccessExpression(a) || ts.isElementAccessExpression(a))) return false;
    if (a.expression !== top) return false;
    const nm = ts.isPropertyAccessExpression(a) ? a.name.text : literalText(a.argumentExpression);
    if (nm === undefined || !PROMISE_CARRIERS.has(nm)) return false;
    if (nm === 'then') return true;
    const call = a.parent;
    if (!ts.isCallExpression(call) || call.expression !== a) return false;
    // `.catch` / `.finally` 的结果被 `await`:拿到的仍是该命名空间(`(await pending.catch(h))[key]()`)
    let up: ts.Node = call;
    while (ts.isParenthesizedExpression(up.parent)) up = up.parent;
    if (ts.isAwaitExpression(up.parent)) return true;
    cur = call;
  }
}

/** 导出名里的通配记号:该模块经 `export *` / 命名空间 / 剩余解构带出了无法逐名列出的其余导出 */
const ANY = '*';

const isExportedStatement = (n: ts.VariableDeclaration): boolean => {
  const stmt = n.parent.parent;
  return (
    ts.isVariableStatement(stmt) &&
    stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) === true
  );
};

/** 解构元素的取值键(静态可知时);计算键且非字面量 = `undefined` */
function bindingKey(e: ts.BindingElement): string | undefined {
  if (e.propertyName === undefined) return ts.isIdentifier(e.name) ? e.name.text : undefined;
  if (ts.isComputedPropertyName(e.propertyName)) {
    const x = e.propertyName.expression;
    return ts.isStringLiteral(x) || ts.isNoSubstitutionTemplateLiteral(x) ? x.text : undefined;
  }
  return propName(e.propertyName);
}

/**
 * 携带入口函数的模块与「每个模块实际带出哪些入口名」(按模块名,与入口模块的既有识别口径一致):
 *   - `carried`:模块名 → 带出的入口导出名集合(含 {@link ANY});值导出才传播,`export type` / `import type` 与类型限定的说明符不传;
 *   - 起点是定义了入口函数的模块(带出自己的入口名),再沿 re-export 链取不动点:`export * from` / `export { a as b } from` /
 *     先 import 再 export(含改名与 `export default`)/ `export const { … } = <携带模块的命名空间 / 动态导入>`,
 *     只在被转手的绑定本身是带出的入口名(或来源带 {@link ANY})时才把名字加进去,转手无关导出不算;
 *   - `derived` = 自己没定义入口函数、只是转手的携带模块(原始模块在链的更上游)。
 */
interface CarryFacts {
  base: string;
  star: string[];
  named: { from: string; orig: string; exp: string }[];
  imported: Map<string, { from: string; orig: string }>;
  locals: { local: string; exp: string }[];
  destructure: {
    src?: string;
    ident?: string;
    keys: (string | undefined)[];
    rest: boolean;
    names: string[];
    restName?: string;
  }[];
  dynNs: Map<string, string>;
}
const FACTS_MEMO = new FileMemo<{ f: CarryFacts; defs: string[] }>();
function carryingModules(
  sources: Sources,
  entries: readonly string[],
): { carried: Map<string, Set<string>>; derived: Set<string> } {
  const defining = new Set<string>();
  const carried = new Map<string, Set<string>>();
  const setOf = (m: string): Set<string> => {
    let c = carried.get(m);
    if (c === undefined) {
      c = new Set();
      carried.set(m, c);
    }
    return c;
  };
  const dynSpec = (e: ts.Expression): string | undefined => {
    let x = unparen(e);
    if (ts.isAwaitExpression(x)) x = unparen(x.expression);
    if (!ts.isCallExpression(x) || x.expression.kind !== ts.SyntaxKind.ImportKeyword) {
      return undefined;
    }
    const a = x.arguments[0];
    return a !== undefined && (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a))
      ? moduleBase(a.text)
      : undefined;
  };
  const facts: CarryFacts[] = [];
  const entriesKey = entries.join('\u0000');
  for (const [rel, text] of sources) {
    const memo = FACTS_MEMO.get(rel, text, entriesKey);
    if (memo !== undefined) {
      facts.push(memo.f);
      for (const d of memo.defs) {
        defining.add(memo.f.base);
        setOf(memo.f.base).add(d);
      }
      continue;
    }
    const defs: string[] = [];
    const sf = parse(rel, text);
    const f: CarryFacts = {
      base: moduleBase(rel),
      star: [],
      named: [],
      imported: new Map(),
      locals: [],
      destructure: [],
      dynNs: new Map(),
    };
    visitAll(sf, (n) => {
      if (ts.isFunctionDeclaration(n) && n.name !== undefined && entries.includes(n.name.text)) {
        defs.push(n.name.text);
        if (n.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword) === true) {
          defs.push('default');
        }
      } else if (ts.isExportDeclaration(n) && !n.isTypeOnly) {
        const c = n.exportClause;
        if (n.moduleSpecifier !== undefined && ts.isStringLiteral(n.moduleSpecifier)) {
          const from = moduleBase(n.moduleSpecifier.text);
          if (c === undefined) f.star.push(from);
          else if (ts.isNamespaceExport(c)) f.named.push({ from, orig: ANY, exp: c.name.text });
          else {
            for (const e of c.elements) {
              if (!e.isTypeOnly) {
                f.named.push({ from, orig: (e.propertyName ?? e.name).text, exp: e.name.text });
              }
            }
          }
        } else if (c !== undefined && ts.isNamedExports(c)) {
          for (const e of c.elements) {
            if (!e.isTypeOnly) {
              f.locals.push({ local: (e.propertyName ?? e.name).text, exp: e.name.text });
            }
          }
        }
      } else if (ts.isExportAssignment(n) && ts.isIdentifier(unparen(n.expression))) {
        f.locals.push({ local: (unparen(n.expression) as ts.Identifier).text, exp: 'default' });
      } else if (
        ts.isImportDeclaration(n) &&
        ts.isStringLiteral(n.moduleSpecifier) &&
        n.importClause !== undefined &&
        !n.importClause.isTypeOnly
      ) {
        const from = moduleBase(n.moduleSpecifier.text);
        const c = n.importClause;
        if (c.name !== undefined) f.imported.set(c.name.text, { from, orig: 'default' });
        if (c.namedBindings !== undefined) {
          if (ts.isNamespaceImport(c.namedBindings)) {
            f.imported.set(c.namedBindings.name.text, { from, orig: ANY });
          } else {
            for (const e of c.namedBindings.elements) {
              if (!e.isTypeOnly) {
                f.imported.set(e.name.text, { from, orig: (e.propertyName ?? e.name).text });
              }
            }
          }
        }
      } else if (ts.isVariableDeclaration(n) && n.initializer !== undefined) {
        const d = dynSpec(n.initializer);
        if (d !== undefined && ts.isIdentifier(n.name)) f.dynNs.set(n.name.text, d);
        if (isExportedStatement(n) && ts.isObjectBindingPattern(n.name)) {
          const init = unparen(n.initializer);
          f.destructure.push({
            src: d,
            ident: ts.isIdentifier(init) ? init.text : undefined,
            keys: n.name.elements.filter((e) => e.dotDotDotToken === undefined).map(bindingKey),
            rest: hasRestBinding(n.name),
            names: n.name.elements.map((e) => (ts.isIdentifier(e.name) ? e.name.text : '')),
            restName: n.name.elements.find((e) => e.dotDotDotToken !== undefined)?.name.getText(sf),
          });
        }
      }
    });
    for (const d of defs) {
      defining.add(f.base);
      setOf(f.base).add(d);
    }
    FACTS_MEMO.set(rel, text, entriesKey, { f, defs });
    facts.push(f);
  }
  /** `exp` 并入 `into` 的带出集;返回是否有新增 */
  const add = (into: Set<string>, name: string): boolean => {
    if (into.has(name)) return false;
    into.add(name);
    return true;
  };
  const has = (m: string, name: string): boolean =>
    carried.get(m)?.has(name) === true || carried.get(m)?.has(ANY) === true;
  for (let changed = true; changed;) {
    changed = false;
    for (const f of facts) {
      const mine = setOf(f.base);
      for (const from of f.star) {
        for (const nm of carried.get(from) ?? []) changed = add(mine, nm) || changed;
      }
      for (const { from, orig, exp } of f.named) {
        if (orig === ANY ? (carried.get(from)?.size ?? 0) > 0 : has(from, orig)) {
          changed = add(mine, exp) || changed;
        }
      }
      for (const { local, exp } of f.locals) {
        const imp = f.imported.get(local);
        if (imp === undefined) continue;
        if (imp.orig === ANY ? (carried.get(imp.from)?.size ?? 0) > 0 : has(imp.from, imp.orig)) {
          changed = add(mine, imp.orig === ANY ? ANY : exp) || changed;
        }
      }
      for (const d of f.destructure) {
        const viaIdent =
          d.ident === undefined
            ? undefined
            : (f.dynNs.get(d.ident) ?? f.imported.get(d.ident)?.from);
        const from = d.src ?? viaIdent;
        if (from === undefined) continue;
        d.keys.forEach((k, i) => {
          // 未知计算键只在来源模块确实携带入口时才保守地带出(无关模块的计算键解构不凭空生成传播链)
          const unknownKeyHit = k === undefined && (carried.get(from)?.size ?? 0) > 0;
          if (unknownKeyHit || (k !== undefined && has(from, k))) {
            changed = add(mine, d.names[i] || ANY) || changed;
          }
        });
        if (d.rest) {
          const explicit = new Set(d.keys);
          const left = [...(carried.get(from) ?? [])].some((k) => k === ANY || !explicit.has(k));
          if (left) changed = add(mine, d.restName ?? ANY) || changed;
        }
      }
    }
  }
  for (const [m, c] of [...carried]) if (c.size === 0) carried.delete(m);
  const derived = new Set([...carried.keys()].filter((m) => !defining.has(m)));
  return { carried, derived };
}

/** 解构模式的显式键里有带出的入口名 / 未知计算键(这类取走入口的解构一旦被导出,入口就从该模块冒出去) */
function explicitHoldsEntries(name: ts.BindingName, have: ReadonlySet<string>): boolean {
  if (!ts.isObjectBindingPattern(name)) return false;
  return name.elements.some((e) => {
    if (e.dotDotDotToken !== undefined) return false;
    const k = bindingKey(e);
    return k === undefined || have.has(k) || have.has(ANY);
  });
}

/** 剩余元素是否还持有入口:显式键已排除全部带出的入口时不算(`{ runHint, ...rest }` 的 rest 里没有 runHint) */
function restHoldsEntries(name: ts.BindingName, have: ReadonlySet<string>): boolean {
  if (!ts.isObjectBindingPattern(name) || !hasRestBinding(name)) return false;
  if (have.has(ANY)) return true;
  const explicit = new Set<string>();
  for (const e of name.elements) {
    if (e.dotDotDotToken !== undefined) continue;
    const k = bindingKey(e);
    if (k === undefined) return true;
    explicit.add(k);
  }
  return [...have].some((k) => !explicit.has(k));
}

const USES_MEMO = new FileMemo<EntryUses>();
export function entryUses(sources: Sources, entries: readonly string[]): EntryUses {
  const sites: Site[] = [];
  const escapes: string[] = [];
  // 携带入口函数的模块:定义了入口函数的模块,再沿 re-export 链取传递闭包
  const { carried, derived: derivedModules } = carryingModules(sources, entries);
  const entryModules = new Set(carried.keys());
  // 单个文件的调用点 / 逃逸只取决于文件文本与携带入口的模块表(及入口名表):序列化成 ctx 做每文件缓存键
  const ctx = JSON.stringify([
    entries,
    [...carried].map(([m, c]) => [m, [...c].sort()]).sort(),
    [...derivedModules].sort(),
  ]);
  for (const [rel, text] of sources) {
    const hit = USES_MEMO.get(rel, text, ctx);
    if (hit !== undefined) {
      // 缓存里的对象不外借:返回值被调用方改写不能污染缓存(存与取都是副本)
      sites.push(...structuredClone(hit.sites));
      escapes.push(...hit.escapes);
      continue;
    }
    const sites0 = sites.length;
    const escapes0 = escapes.length;
    const sf = parse(rel, text);
    // 模块命名空间值:`import * as ns` 与 `const x = await import(...)`;对它们的非字面量计算键访问无法静态确定取的是哪个导出 = 保守逃逸
    const namespaces = new Set<string>();
    // 指向「定义了入口函数的模块」的命名空间:它作为值逸出(传参 / 赋值 / 返回 / 再导出)后,后续取用不可追踪 = 逸出即违规
    const entryNs = new Map<string, string>();
    // `const ns = await import(<非字面量>)`:来源不可知的命名空间
    const unknownNs = new Set<string>();
    // `const p = import(...)`(没有 await):绑定的是 Promise,`p.then(cb)` / `p['then'](cb)` 的回调拿到整个命名空间
    const promiseNs = new Set<string>();
    const specOf = (e: ts.Expression): string | undefined => {
      let x = unparen(e);
      if (ts.isAwaitExpression(x)) x = unparen(x.expression);
      const a = ts.isCallExpression(x) ? x.arguments[0] : undefined;
      return a !== undefined && (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a))
        ? a.text
        : undefined;
    };
    visitAll(sf, (n) => {
      // `import type * as h` 不产生运行时绑定,不进命名空间表(其上的 `typeof h` / `h.T` 只在类型层)
      if (ts.isNamespaceImport(n) && !n.parent.isTypeOnly) {
        namespaces.add(n.name.text);
        const decl = n.parent.parent;
        if (
          ts.isImportDeclaration(decl) &&
          ts.isStringLiteral(decl.moduleSpecifier) &&
          entryModules.has(moduleBase(decl.moduleSpecifier.text))
        ) {
          entryNs.set(n.name.text, moduleBase(decl.moduleSpecifier.text));
        }
      } else if (
        ts.isVariableDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        n.initializer !== undefined &&
        isDynamicImport(n.initializer)
      ) {
        namespaces.add(n.name.text);
        const spec = specOf(n.initializer);
        if (!ts.isAwaitExpression(unparen(n.initializer))) promiseNs.add(n.name.text);
        if (spec === undefined) unknownNs.add(n.name.text);
        if (spec !== undefined && entryModules.has(moduleBase(spec))) {
          entryNs.set(n.name.text, moduleBase(spec));
        }
      }
    });
    // 「来源不可知的动态导入」的传染:初始化器里(不跨函数边界,立即调用的函数除外)含说明符非字面量的 `import(spec)`,
    // 或引用了已被传染的局部变量(`const p = import(spec).then(cb); export { p }`),该局部就是「来源不可知值」,导出它 = 第一跳逸出
    const varInits: { name: string; init: ts.Expression }[] = [];
    visitAll(sf, (n) => {
      if (ts.isVariableDeclaration(n) && n.initializer !== undefined) {
        // 解构绑定的每个名字都继承初始化器的来源(`const { default: selected } = await import(spec); export { selected }`)
        for (const name of bindingNames(n.name)) varInits.push({ name, init: n.initializer });
      }
    });
    // 存档 Promise 的 `.catch` / `.finally` 派生绑定仍携带命名空间:`const q = p.catch(h); q.then(cb)`;
    // `const m = await p.catch(h)` 得到的是命名空间本身
    const derivedFrom = (init: ts.Expression): { root: string; awaited: boolean } | undefined => {
      let x = stripParens(init);
      const awaited = ts.isAwaitExpression(x);
      if (ts.isAwaitExpression(x)) x = stripParens(x.expression);
      let hops = 0;
      while (ts.isCallExpression(x)) {
        const f = x.expression;
        const nm = ts.isPropertyAccessExpression(f)
          ? f.name.text
          : ts.isElementAccessExpression(f)
            ? literalText(f.argumentExpression)
            : undefined;
        if (
          (nm !== 'catch' && nm !== 'finally') ||
          !(ts.isPropertyAccessExpression(f) || ts.isElementAccessExpression(f))
        ) {
          return undefined;
        }
        x = stripParens(f.expression);
        hops++;
      }
      return hops > 0 && ts.isIdentifier(x) ? { root: x.text, awaited } : undefined;
    };
    const grow = (set: Set<string>, name: string): boolean => {
      if (set.has(name)) return false;
      set.add(name);
      return true;
    };
    for (let changed = true; changed;) {
      changed = false;
      for (const { name, init } of varInits) {
        const d = derivedFrom(init);
        if (d === undefined || !promiseNs.has(d.root)) continue;
        changed = grow(namespaces, name) || changed;
        if (!d.awaited) changed = grow(promiseNs, name) || changed;
        if (unknownNs.has(d.root)) changed = grow(unknownNs, name) || changed;
        const base = entryNs.get(d.root);
        if (base !== undefined && !entryNs.has(name)) {
          entryNs.set(name, base);
          changed = true;
        }
      }
    }
    const taintLocals = new Set<string>();
    const taints = (root: ts.Node): boolean => {
      const walk = (x: ts.Node): boolean => {
        // 类型节点(`as typeof ns | null`、`satisfies T`)不产生运行时引用
        if (ts.isTypeNode(x)) return false;
        if (
          ts.isCallExpression(x) &&
          x.expression.kind === ts.SyntaxKind.ImportKeyword &&
          specOf(x) === undefined
        ) {
          return true;
        }
        if (ts.isIdentifier(x) && taintLocals.has(x.text)) {
          const q = x.parent;
          const isName =
            (ts.isPropertyAccessExpression(q) && q.name === x) ||
            (ts.isPropertyAssignment(q) && q.name === x);
          if (!isName) return true;
        }
        if (
          (ts.isArrowFunction(x) || ts.isFunctionExpression(x)) &&
          !(
            ts.isCallExpression(unparenUp(x).parent) &&
            (unparenUp(x).parent as ts.CallExpression).expression === unparenUp(x)
          )
        ) {
          return false;
        }
        return ts.forEachChild(x, (c) => (walk(c) ? true : undefined)) === true;
      };
      return walk(root);
    };
    for (let changed = true; changed;) {
      changed = false;
      for (const { name, init } of varInits) {
        if (!taintLocals.has(name) && taints(init)) {
          taintLocals.add(name);
          changed = true;
        }
      }
    }
    visitAll(sf, (n) => {
      if (
        ts.isExportDeclaration(n) &&
        !n.isTypeOnly &&
        n.moduleSpecifier !== undefined &&
        ts.isStringLiteral(n.moduleSpecifier) &&
        (n.exportClause === undefined || ts.isNamespaceExport(n.exportClause)) &&
        entryModules.has(moduleBase(n.moduleSpecifier.text))
      ) {
        escapes.push(`${rel}#export-star:${moduleBase(n.moduleSpecifier.text)}`);
        return;
      }
      // 经「只转手」的模块(re-export 链的中间一跳)取用:只有取的绑定本身是它带出的入口才算(类型导入 / 无关导出不算)
      if (
        ts.isExportDeclaration(n) &&
        !n.isTypeOnly &&
        n.moduleSpecifier !== undefined &&
        ts.isStringLiteral(n.moduleSpecifier) &&
        n.exportClause !== undefined &&
        ts.isNamedExports(n.exportClause) &&
        derivedModules.has(moduleBase(n.moduleSpecifier.text))
      ) {
        const have = carried.get(moduleBase(n.moduleSpecifier.text));
        if (
          n.exportClause.elements.some(
            (e) =>
              !e.isTypeOnly &&
              (have?.has((e.propertyName ?? e.name).text) === true || have?.has(ANY) === true),
          )
        ) {
          escapes.push(`${rel}#re-export-chain:${moduleBase(n.moduleSpecifier.text)}`);
          return;
        }
      }
      if (
        ts.isImportDeclaration(n) &&
        ts.isStringLiteral(n.moduleSpecifier) &&
        n.importClause?.isTypeOnly === false &&
        derivedModules.has(moduleBase(n.moduleSpecifier.text))
      ) {
        const have = carried.get(moduleBase(n.moduleSpecifier.text));
        const nb = n.importClause.namedBindings;
        const named = nb !== undefined && ts.isNamedImports(nb) ? nb.elements : [];
        if (
          (n.importClause.name !== undefined &&
            (have?.has('default') === true || have?.has(ANY) === true)) ||
          named.some(
            (e) =>
              !e.isTypeOnly &&
              (have?.has((e.propertyName ?? e.name).text) === true || have?.has(ANY) === true),
          )
        ) {
          escapes.push(`${rel}#re-export-chain:${moduleBase(n.moduleSpecifier.text)}`);
          return;
        }
      }
      // 解构:取走入口并导出(`export const { runHint } = await import(...)`,第一跳)、或带剩余元素把其余入口带出(`const { a, ...rest } = ns`)
      if (ts.isVariableDeclaration(n) && n.initializer !== undefined) {
        const init = unparen(n.initializer);
        const dynBase = isDynamicImport(init) ? moduleBase(specOf(init) ?? '') : undefined;
        const base = ts.isIdentifier(init) ? entryNs.get(init.text) : dynBase;
        const have = base === undefined ? undefined : carried.get(base);
        // 说明符不是字面量的动态导入 + 剩余元素:来源不可知,保守拒绝
        const unknownDyn =
          hasRestBinding(n.name) &&
          ((isDynamicImport(init) && specOf(init) === undefined) ||
            (ts.isIdentifier(init) && unknownNs.has(init.text)));
        if (unknownDyn || (have !== undefined && restHoldsEntries(n.name, have))) {
          escapes.push(`${rel}#namespace:rest-destructure`);
          return;
        }
        // 说明符不是字面量的动态导入被导出(`export const ns = await import(spec)`):下游拿到的命名空间来源不可知,
        // 不会被识别为受审命名空间,所以在第一跳就拒(否则可绕过 re-export 链与剩余解构两项检查)
        if (isDynamicImport(init) && specOf(init) === undefined && isExportedStatement(n)) {
          escapes.push(`${rel}#namespace:exported-unknown`);
          return;
        }
        // 导出的初始化器里含来源不可知的动态导入(`export const b = import(spec)['then'](cb)` / `.then` / 模板键 / 包进别的调用),
        // 或引用了被传染的局部:同一规则,第一跳报,不依赖下游能否识别来源或回调的数据流
        if (isExportedStatement(n) && taints(n.initializer)) {
          escapes.push(`${rel}#namespace:exported-unknown`);
          return;
        }
        // 携带入口 / 来源不可知的存档 Promise 经 `.catch` / `.finally`(含 `['catch']` / 括号 / 无替换模板键)派生后直接导出:
        // 审计已知该绑定仍携带命名空间(`derivedFrom`),导出就是第一跳逸出,不等下游碰巧再 `.then`
        if (isExportedStatement(n)) {
          const d = derivedFrom(n.initializer);
          if (
            d !== undefined &&
            promiseNs.has(d.root) &&
            (entryNs.has(d.root) || unknownNs.has(d.root))
          ) {
            escapes.push(`${rel}#namespace:exported-unknown`);
            return;
          }
        }
        if (have !== undefined && isExportedStatement(n) && explicitHoldsEntries(n.name, have)) {
          escapes.push(`${rel}#namespace:export-destructure`);
          return;
        }
        // 导出的动态导入命名空间(`export const ns = await import(...)`):第一跳直接逸出
        if (
          dynBase !== undefined &&
          entryModules.has(dynBase) &&
          ts.isIdentifier(n.name) &&
          isExportedStatement(n)
        ) {
          escapes.push(`${rel}#namespace:exported`);
          return;
        }
      }
      // 直接用的动态导入(无中间变量):`use(await import('./hint.js'))`、`import('./hint.js').then(...)`、返回 / 赋值 = 命名空间整体逸出
      if (
        ts.isCallExpression(n) &&
        n.expression.kind === ts.SyntaxKind.ImportKeyword &&
        // 说明符不是字面量:来源不可知,按「携带入口」同一规则(fail-closed)
        (specOf(n) === undefined || entryModules.has(moduleBase(specOf(n) ?? '')))
      ) {
        let node: ts.Node = n;
        while (
          (ts.isAwaitExpression(node.parent) || ts.isParenthesizedExpression(node.parent)) &&
          node.parent !== undefined
        ) {
          node = node.parent;
        }
        const q = node.parent;
        const ok =
          (ts.isVariableDeclaration(q) &&
            q.initializer === node &&
            !hasComputedBindingKey(q.name)) ||
          // `['then']` / `[`then`]` 与 `.then` 同一规则:回调会拿到整个命名空间(可经剩余解构带出入口);
          // `.catch` / `.finally` 返回的新 Promise 仍解析为该命名空间,接着再 `.then` 同样拿到,所以一并按逸出处理
          (ts.isElementAccessExpression(q) &&
            q.expression === node &&
            !PROMISE_CARRIERS.has(literalText(q.argumentExpression) ?? '')) ||
          (ts.isPropertyAccessExpression(q) &&
            q.expression === node &&
            !PROMISE_CARRIERS.has(q.name.text));
        if (!ok) {
          escapes.push(`${rel}#namespace:inline-import-escape`);
          return;
        }
      }
      // 先存进局部再导出(`const ns = await import(spec); export { ns }` / `export default ns`),或直接默认导出含不可知导入的表达式
      // (`export default await import(spec)` / `export default import(spec).then(cb)`):同一规则
      if (
        (ts.isExportSpecifier(n) &&
          !n.isTypeOnly &&
          !n.parent.parent.isTypeOnly &&
          n.parent.parent.moduleSpecifier === undefined &&
          taintLocals.has((n.propertyName ?? n.name).text)) ||
        (ts.isExportAssignment(n) && taints(n.expression))
      ) {
        escapes.push(`${rel}#namespace:exported-unknown`);
        return;
      }
      // 受审命名空间(入口模块)与来源不可知的命名空间走同一套值使用判定(`const ns = await import(spec); return ns` 与
      // `const { [k]: f } = ns` 不因来源不可知而放行);属性名 / 键位置的同名标识符不是该局部的引用
      if (ts.isIdentifier(n) && (entryNs.has(n.text) || unknownNs.has(n.text)) && !isNameOnly(n)) {
        const p = n.parent;
        const isDecl =
          (ts.isNamespaceImport(p) && p.name === n) ||
          (ts.isVariableDeclaration(p) && p.name === n) ||
          // `const { a, b } = ns`:无剩余元素、无计算键的具名解构不带走命名空间(取到入口名的情形由解构规则 / 改名规则另报)
          (ts.isVariableDeclaration(p) &&
            p.initializer === n &&
            ts.isObjectBindingPattern(p.name) &&
            (!hasRestBinding(p.name) ||
              !restHoldsEntries(p.name, carried.get(entryNs.get(n.text) ?? '') ?? new Set())) &&
            // 导出的解构也放行:取走入口的情形已由上面的 export-destructure / rest-destructure 报,只导出无关成员(`export const { helper } = ns`)不逸出命名空间
            !hasComputedBindingKey(p.name));
        const accessed =
          (ts.isPropertyAccessExpression(p) && p.expression === n) ||
          (ts.isElementAccessExpression(p) && p.expression === n);
        // 带非字面量计算键的访问由下面的 computed-key 分支报;字面量键 / 点号访问不逸出;
        // 纯类型位置(`typeof h` / `typeof h.x` / `h.T` 类型引用)不产生运行时引用
        if (!isDecl && !accessed && !inTypePosition(n)) {
          escapes.push(`${rel}#namespace:escapes-as-value:${n.text}`);
          return;
        }
        // 存档的 Promise:`.then` / `['then']`,或 `.catch` / `.finally` 的结果再被 `.then`(新 Promise 仍携带命名空间)
        if (promiseNs.has(n.text) && promiseCarrierUse(n)) {
          escapes.push(`${rel}#namespace:promise-then:${n.text}`);
          return;
        }
      }
      if (ts.isElementAccessExpression(n)) {
        const obj = unparen(n.expression);
        const arg = unparen(n.argumentExpression);
        const onNamespace =
          (ts.isIdentifier(obj) && namespaces.has(obj.text)) || isDynamicImport(obj);
        if (onNamespace && !ts.isStringLiteral(arg) && !ts.isNoSubstitutionTemplateLiteral(arg)) {
          escapes.push(`${rel}#namespace:computed-key`);
          return;
        }
      }
      if (
        (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) &&
        entries.includes(n.text)
      ) {
        // 入口名以字符串出现(`obj['x']`、`const { 'x': y } = obj`、`const { ['x']: y } = obj`、`Reflect.get(obj, 'x')` 等)= 按字符串键取函数,一律逃逸
        escapes.push(`${rel}#${n.text}:string-key`);
        return;
      }
      if (!ts.isIdentifier(n) || !entries.includes(n.text)) return;
      const name = n.text;
      const p = n.parent;
      // 声明名;`typeof name`(只在类型层引用,不产生运行期引用)
      if (ts.isFunctionDeclaration(p) && p.name === n) return;
      if (ts.isTypeQueryNode(p) || (ts.isQualifiedName(p) && inTypePosition(p))) return;
      // import { name } —— 无改名才放行;`name as alias` / `other as name` 都是逃逸
      if (ts.isImportSpecifier(p)) {
        // `import type { x as y }` / `import { type x as y }` 不产生运行时绑定
        if (p.propertyName === undefined || p.isTypeOnly || p.parent.parent.isTypeOnly) return;
        escapes.push(`${rel}#${name}:import-alias`);
        return;
      }
      // const { name } = await import('…')(动态导入的解构,无改名才放行)
      if (ts.isBindingElement(p)) {
        if (p.propertyName === undefined && p.name === n) return;
        escapes.push(`${rel}#${name}:binding-rename`);
        return;
      }
      if (ts.isExportSpecifier(p)) {
        // `export type { x }` / `export { type x }` 不产生运行时导出
        if (p.isTypeOnly || p.parent.parent.isTypeOnly) return;
        escapes.push(`${rel}#${name}:re-export`);
        return;
      }
      // 直接调用 name(...) 或命名空间调用 ns.name(...)
      let callee: ts.Node = n;
      if (ts.isPropertyAccessExpression(p) && p.name === n) callee = p;
      const call = callee.parent;
      if (ts.isCallExpression(call) && call.expression === callee) {
        const args = call.arguments.map((a) => {
          const u = unparen(a);
          return ts.isObjectLiteralExpression(u) ? summarizeObject(u, sf) : render(a, sf);
        });
        sites.push({ key: `${rel}#${name}(${args.join(', ')})`, fn: name, args });
        return;
      }
      escapes.push(`${rel}#${name}:value(${ts.SyntaxKind[p.kind]})`);
    });
    USES_MEMO.set(rel, text, ctx, {
      sites: structuredClone(sites.slice(sites0)),
      escapes: escapes.slice(escapes0),
    });
  }
  return {
    sites: sites.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
    escapes: escapes.sort(),
  };
}

/** 缺省取值常量 → 唯一权威的契约模块(模块名,无扩展名) */
const CANONICAL_MODULE: Readonly<Record<string, string>> = {
  BUILT_PHASE: 'rsi',
  RSI_PRODUCTION_WIRED_CAPS: 'rsi-phase-caps',
};
const DEFAULT_CONSTS = Object.keys(CANONICAL_MODULE);

/**
 * 缺省取值的两类位置(登记表与封闭规则共用同一次遍历,封闭规则不是对登记键文本的正则):
 *   - `??` / `||` 链:拍平后任一操作数是缝读取(名字匹配 /phase|wired/i 的属性读取,字面量计算键同口径)或缺省常量
 *     (`BUILT_PHASE` / `RSI_PRODUCTION_WIRED_CAPS`)就登记,键 = `文件#规范化原文`;`??=` / `||=` / `&&=` 的左侧是缝读取同样登记;
 *   - 缝声明的缺省值(参数、类属性、解构元素):键 = `文件#外层声明.名字=缺省原文`。
 * 封闭 = 在 AST 上核对整条链 / 整个初始化器的形状(见 {@link defaultViolations}),所以 `override ?? BUILT_PHASE`、
 * `a ?? b ?? BUILT_PHASE`、`cond ? 9 : d.phase ?? BUILT_PHASE`、`d.phase ?? 1 ?? BUILT_PHASE` 都不能靠末尾那个合法常量混过去。
 */
interface DefaultSite {
  /** 登记键 */
  key: string;
  /** 违规描述(合法 = `undefined`);形状违规 = 登记键,上下文违规 = 登记键 + `[上下文:…]` */
  bad?: string;
}

const isConstDefault = (e: ts.Expression): boolean =>
  ts.isIdentifier(e) && DEFAULT_CONSTS.includes(e.text);
const isSeamRead = (e: ts.Expression): boolean => {
  const r = staticRead(e);
  return r !== undefined && SEAM_NAME.test(r.key);
};
/** 允许的缺省右操作数:权威常量、`null`、`{}` */
const isClosedRhs = (e: ts.Expression): boolean => {
  const x = unparen(e);
  return (
    isConstDefault(x) ||
    x.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isObjectLiteralExpression(x) && x.properties.length === 0)
  );
};

/** 把 `??` / `||` 链(含括号包裹的子链)拍平成操作数与运算符 */
function flattenLogical(e: ts.Expression, ops: ts.SyntaxKind[] = []): ts.Expression[] {
  const x = stripParens(e);
  if (!isLogical(x)) return [x];
  const left = flattenLogical(x.left, ops);
  ops.push(x.operatorToken.kind);
  return [...left, ...flattenLogical(x.right, ops)];
}

const chainTriggered = (operands: readonly ts.Expression[]): boolean =>
  operands.some((o) => isConstDefault(unparen(o)) || isSeamRead(o));

/**
 * 缺省链的取值位置白名单(越过括号与 `as` / `satisfies` / `!` 这类不改变运行值的包装后看直接父节点):
 * 变量声明 / 属性赋值 / 参数、类属性、解构元素的初始化器 / `return` / 箭头函数体 / 赋值与比较的操作数 / **入口函数**的实参。
 * 其余一律违规——条件表达式(含条件位置:`(d.phase ?? BUILT_PHASE) ? 2 : 1`)、算术 / 逻辑运算、一元运算、别的调用的实参
 * (`Math.max(2, d.phase ?? BUILT_PHASE)`)、展开、模板、`await` 等:结果不再只来自缺省链。返回违规的父节点种类。
 */
function badChainContext(root: ts.Node, entries: readonly string[]): ts.SyntaxKind | undefined {
  let c: ts.Node = root;
  while (
    ts.isParenthesizedExpression(c.parent) ||
    ts.isAsExpression(c.parent) ||
    ts.isSatisfiesExpression(c.parent) ||
    ts.isNonNullExpression(c.parent)
  ) {
    c = c.parent;
  }
  const par = c.parent;
  if (
    ((ts.isVariableDeclaration(par) ||
      ts.isPropertyAssignment(par) ||
      ts.isParameter(par) ||
      ts.isPropertyDeclaration(par) ||
      ts.isBindingElement(par)) &&
      par.initializer === c) ||
    ts.isReturnStatement(par) ||
    (ts.isArrowFunction(par) && par.body === c)
  ) {
    return undefined;
  }
  if (ts.isBinaryExpression(par)) {
    const k = par.operatorToken.kind;
    const compare =
      k === ts.SyntaxKind.EqualsEqualsToken ||
      k === ts.SyntaxKind.EqualsEqualsEqualsToken ||
      k === ts.SyntaxKind.ExclamationEqualsToken ||
      k === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
      k === ts.SyntaxKind.LessThanToken ||
      k === ts.SyntaxKind.LessThanEqualsToken ||
      k === ts.SyntaxKind.GreaterThanToken ||
      k === ts.SyntaxKind.GreaterThanEqualsToken;
    // 赋值只认普通 `=`(`phase += chain` 是算术写回);比较不产生相位值
    return (par.operatorToken.kind === ts.SyntaxKind.EqualsToken && par.right === c) || compare
      ? undefined
      : par.kind;
  }
  if (ts.isCallExpression(par) && par.arguments.some((a) => a === c)) {
    const callee = par.expression;
    const name = ts.isIdentifier(callee)
      ? callee.text
      : ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : undefined;
    if (name !== undefined && entries.includes(name)) return undefined;
  }
  return par.kind;
}

const DEFAULTS_MEMO = new FileMemo<DefaultSite[]>();
function collectDefaults(sources: Sources, entries: readonly string[]): DefaultSite[] {
  const out: DefaultSite[] = [];
  const ctx = entries.join('\u0000');
  for (const [rel, text] of sources) {
    const hit = DEFAULTS_MEMO.get(rel, text, ctx);
    if (hit !== undefined) {
      out.push(...hit);
      continue;
    }
    const out0 = out.length;
    const sf = parse(rel, text);
    visitAll(sf, (n) => {
      if (isLogical(n)) {
        // 只在链的根上判一次(父节点——越过括号——不再是 `??` / `||`)
        let p: ts.Node = n.parent;
        while (ts.isParenthesizedExpression(p)) p = p.parent;
        if (isLogical(p)) return;
        const ops: ts.SyntaxKind[] = [];
        const operands = flattenLogical(n, ops);
        if (!chainTriggered(operands)) return;
        const shape =
          operands.length === 2 &&
          ops.every((k) => k === ts.SyntaxKind.QuestionQuestionToken) &&
          isSeamRead(operands[0] as ts.Expression) &&
          isClosedRhs(operands[1] as ts.Expression);
        const ctx = shape ? badChainContext(n, entries) : undefined;
        const key = `${rel}#${render(n, sf)}`;
        out.push({
          key,
          bad: !shape
            ? key
            : ctx === undefined
              ? undefined
              : `${key} [上下文:${ts.SyntaxKind[ctx]}]`,
        });
      } else if (
        ts.isBinaryExpression(n) &&
        (n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken ||
          n.operatorToken.kind === ts.SyntaxKind.BarBarEqualsToken ||
          n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken) &&
        isSeamRead(n.left)
      ) {
        const key = `${rel}#${squash(n.getText(sf))}`;
        const ok =
          n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken &&
          isConstDefault(unparen(n.right));
        out.push({ key, bad: ok ? undefined : key });
      } else if (
        (ts.isParameter(n) || ts.isPropertyDeclaration(n) || ts.isBindingElement(n)) &&
        n.initializer !== undefined
      ) {
        const name = ts.isBindingElement(n)
          ? [propName(n.propertyName), propName(n.name)].find(
              (x) => x !== undefined && SEAM_NAME.test(x),
            )
          : SEAM_NAME.test(propName(n.name) ?? '')
            ? propName(n.name)
            : undefined;
        if (name === undefined) return;
        if (!ts.isBindingElement(n)) {
          const typeText = n.type?.getText(sf);
          if (typeText !== undefined && !CARRIER_TYPE.test(typeText)) return;
        }
        const init = stripParens(n.initializer);
        // 链形的初始化器由上面的链检查判形状;只在它没有被登记(没有缝读取 / 常量操作数)时由这里判违规
        const ok = isLogical(init) ? chainTriggered(flattenLogical(init)) : isConstDefault(init);
        const key = `${rel}#${ownerOf(n)}.${name}=${render(n.initializer, sf)}`;
        out.push({ key, bad: ok ? undefined : key });
      }
    });
    DEFAULTS_MEMO.set(rel, text, ctx, out.slice(out0));
  }
  return out;
}

/** 登记用的缺省取值键(排序) */
export function defaultExprs(sources: Sources): string[] {
  return collectDefaults(sources, [])
    .map((d) => d.key)
    .sort();
}

/**
 * 缺省取值封闭:在 AST 上校验整条链 / 整个初始化器。合法形状只有一种:
 *   `<缝读取> ?? <BUILT_PHASE | RSI_PRODUCTION_WIRED_CAPS | null | {}>`(恰两个操作数、运算符只有 `??`,左边是缝读取),
 * 且这条链的取值位置在白名单内(见 {@link badChainContext};别的调用的实参、条件、算术、一元运算都不行,`entries` = 允许直接收链值的入口函数名);缝声明(参数 / 类属性 / 解构元素)的缺省值只能是权威常量标识符,
 * 或上面那种链。`||`、多于两个操作数、左边不是缝读取(`override ?? BUILT_PHASE`)、右边是字面量 / 别的常量 / 调用,
 * 以及 `??=` 以外的复合赋值,一律违规。返回违规键(与 {@link defaultExprs} 同一套键,链违规可带 `[上下文:…]` 后缀)。
 */
export function defaultViolations(sources: Sources, entries: readonly string[]): string[] {
  return collectDefaults(sources, entries)
    .flatMap((d) => (d.bad === undefined ? [] : [d.bad]))
    .sort();
}

/** 把相对说明符按所在文件目录解析成 `src/...ts` 形式的仓库路径(不碰文件系统);非相对说明符返回原文 */
function resolveSpec(fromRel: string, spec: string): string {
  if (!spec.startsWith('.')) return spec;
  const parts = fromRel.split('/').slice(0, -1);
  for (const seg of spec.split('/')) {
    if (seg === '..') parts.pop();
    else if (seg !== '.' && seg !== '') parts.push(seg);
  }
  return parts.join('/').replace(/\.[cm]?js$/, '.ts');
}

/**
 * 缺省取值常量的绑定:每个用到 `BUILT_PHASE` / `RSI_PRODUCTION_WIRED_CAPS` 的文件(契约目录自身除外)必须
 * 从 `contracts/` 模块导入该名字,且文件内不得有同名的本地声明(变量 / 参数 / 函数 / 解构 / 类)遮蔽它。
 * 只验拼写不够:`const BUILT_PHASE = 2;` 放在函数里,`?? BUILT_PHASE` 字面上仍对。
 */
export function defaultBindingViolations(sources: Sources): string[] {
  const out: string[] = [];
  // 权威声明:每个常量在 src/contracts/ 里恰有一处声明,且就在权威模块(同名第二处声明 = 契约目录内的错绑)
  for (const name of DEFAULT_CONSTS) {
    const decls: string[] = [];
    for (const [rel, text] of sources) {
      if (!rel.startsWith('src/contracts/')) continue;
      visitAll(parse(rel, text), (n) => {
        // 声明 / 解构声明 / 带改名的导出(`export { x as NAME }`)都算一处声明
        if (
          (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === name) ||
          (ts.isBindingElement(n) && ts.isIdentifier(n.name) && n.name.text === name) ||
          (ts.isExportSpecifier(n) && n.name.text === name)
        ) {
          decls.push(rel);
        }
      });
    }
    decls.sort();
    if (decls.length !== 1 || decls[0] !== `src/contracts/${CANONICAL_MODULE[name]}.ts`) {
      out.push(`contracts#${name}:declarations=${decls.join(',')}`);
    }
  }
  for (const [rel, text] of sources) {
    if (rel.startsWith('src/contracts/')) continue;
    const sf = parse(rel, text);
    const imported = new Set<string>();
    const used = new Set<string>();
    const shadowed = new Set<string>();
    visitAll(sf, (n) => {
      if (ts.isImportSpecifier(n)) {
        const decl = n.parent.parent.parent;
        if (
          ts.isStringLiteral(decl.moduleSpecifier) &&
          n.propertyName === undefined &&
          resolveSpec(rel, decl.moduleSpecifier.text) ===
            `src/contracts/${CANONICAL_MODULE[n.name.text]}.ts`
        ) {
          imported.add(n.name.text);
        }
        return;
      }
      if (!ts.isIdentifier(n) || !DEFAULT_CONSTS.includes(n.text)) return;
      const p = n.parent;
      const isLocalDecl =
        (ts.isVariableDeclaration(p) ||
          ts.isParameter(p) ||
          ts.isFunctionDeclaration(p) ||
          ts.isClassDeclaration(p) ||
          ts.isBindingElement(p)) &&
        p.name === n;
      if (isLocalDecl) shadowed.add(n.text);
      else used.add(n.text);
    });
    for (const name of used) {
      if (!imported.has(name)) out.push(`${rel}#${name}:not-imported-from-contracts`);
    }
    for (const name of shadowed) out.push(`${rel}#${name}:shadowed`);
  }
  return out.sort();
}

const RAW_STRING = /RSI_AUTO_PHASE(?![A-Z_])|KIT_RSI_PHASE|RSI_PHASE(?![A-Z_])/;

/**
 * `RSI_AUTO_PHASE`(精确标识符,不含 `_ORDER` / `_SENTINEL`)的每处出现,以及字符串 / 模板里的相位环境变量名。
 * 键 = `文件#名字:父节点种类`;`src/contracts/rsi.ts` 是唯一允许出现的文件,允许的出现由调用方登记。
 */
export function rawPhaseRefs(sources: Sources): string[] {
  const out: string[] = [];
  for (const [rel, text] of sources) {
    const sf = parse(rel, text);
    visitAll(sf, (n) => {
      if (ts.isIdentifier(n) && n.text === 'RSI_AUTO_PHASE') {
        out.push(`${rel}#RSI_AUTO_PHASE:${ts.SyntaxKind[n.parent.kind]}`);
      } else if (ts.isIdentifier(n) && n.text === 'RSI_PHASE') {
        // `process.env.RSI_PHASE` 点号读法与字符串键同口径记账
        out.push(`${rel}#RSI_PHASE:${ts.SyntaxKind[n.parent.kind]}`);
      } else if (ts.isIdentifier(n) && n.text === 'KIT_RSI_PHASE') {
        out.push(`${rel}#KIT_RSI_PHASE:${ts.SyntaxKind[n.parent.kind]}`);
      } else if (
        (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) &&
        RAW_STRING.test(n.text)
      ) {
        out.push(`${rel}#string:${ts.SyntaxKind[n.parent.kind]}:${n.text}`);
      } else if (
        (ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) &&
        RAW_STRING.test(n.text)
      ) {
        out.push(`${rel}#template:${ts.SyntaxKind[n.kind]}`);
      }
    });
  }
  return out.sort();
}

/** `src/contracts/rsi.ts` 里 `RSI_AUTO_PHASE` 的允许出现(声明、哨兵模板头与插值、builtPhaseOf 实参) */
export const ALLOWED_RAW_PHASE_REFS: readonly string[] = [
  `${PHASE_FILE}#RSI_AUTO_PHASE:TemplateSpan`,
  `${PHASE_FILE}#RSI_AUTO_PHASE:VariableDeclaration`,
  `${PHASE_FILE}#RSI_AUTO_PHASE:CallExpression`,
  `${PHASE_FILE}#template:TemplateHead`,
].sort();

/** 登记表:键 + 期望出现次数(同一键在源码里合法地出现多次时显式写次数,而不是重复列键) */
export type Registry = readonly (readonly [key: string, count: number])[];

/** 登记表自身的问题:重复键、次数不是正整数 */
export function registryProblems(reg: Registry): string[] {
  const out = duplicates(reg.map(([k]) => k)).map((k) => `重复键 ${k}`);
  for (const [k, n] of reg) if (!Number.isInteger(n) || n < 1) out.push(`次数非法 ${k} = ${n}`);
  return out;
}

/** 按次数展开成多重集清单 */
export function expandRegistry(reg: Registry): string[] {
  return reg.flatMap(([k, n]) => Array.from({ length: n }, () => k));
}

/** 重复键清单(登记表必须唯一键) */
export function duplicates(keys: readonly string[]): string[] {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const k of keys) {
    if (seen.has(k)) dup.add(k);
    seen.add(k);
  }
  return [...dup].sort();
}

/** 两个多重集的差异:`missing` = 登记里有、实际没有;`extra` = 实际有、登记里没有(按出现次数) */
export function multisetDiff(
  actual: readonly string[],
  registered: readonly string[],
): { missing: string[]; extra: string[] } {
  const count = (xs: readonly string[]): Map<string, number> => {
    const m = new Map<string, number>();
    for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
    return m;
  };
  const a = count(actual);
  const r = count(registered);
  const missing: string[] = [];
  const extra: string[] = [];
  for (const k of new Set([...a.keys(), ...r.keys()])) {
    const d = (a.get(k) ?? 0) - (r.get(k) ?? 0);
    for (let i = 0; i < Math.abs(d); i++) (d > 0 ? extra : missing).push(k);
  }
  return { missing: missing.sort(), extra: extra.sort() };
}

/**
 * 供值表达式封闭:给入口函数供「相位 / 能力集合」的只能是另一个缝的读取(`x.phase` / `phase` / `wired`),
 * 或同样加 `?? BUILT_PHASE` 的缺省;字面量、调用、展开、计算键、简写、方法一律违规。返回违规描述。
 */
const CLOSED_SUPPLY = /^(?:[A-Za-z_$][\w$]*\.)?(?:phase|wired)(?: \?\? BUILT_PHASE)?$/;
/** 相位值以位置实参传入的入口:函数名 → 下标 */
export const POSITIONAL_SEAM_ARGS: Readonly<Record<string, number>> = {
  isAutoLoopEffective: 2,
  offAutoKeys: 0,
  resolveWiredGitPath: 0,
  consumersFor: 0,
};

export function supplyViolations(sites: readonly Site[]): string[] {
  const bad: string[] = [];
  for (const s of sites) {
    s.args.forEach((a, i) => {
      if (POSITIONAL_SEAM_ARGS[s.fn] === i) {
        // 位置缝先判:对象字面量(含 `{ … } as T` 被摘要成 `{}`)不是合法的相位 / 能力集合供值
        if (!CLOSED_SUPPLY.test(a)) bad.push(`${s.key}: 位置实参 ${i} = ${a}`);
      } else if (a.startsWith('{') && a.endsWith('}')) {
        const inner = a.slice(1, -1).trim();
        if (inner === '') return;
        // 对象字面量摘要:`k: v, ...x, [c], k(shorthand), k(method)`;按 ', ' 切分,值里含逗号的一律视为不合格
        for (const part of inner.split(', ')) {
          const m = /^(\w*(?:[Pp]hase|[Ww]ired)\w*): (.+)$/.exec(part);
          if (m === null || !CLOSED_SUPPLY.test(m[2] ?? '')) {
            bad.push(`${s.key}: 实参 ${i} 的 ${part}`);
          }
        }
      }
    });
  }
  return bad;
}
