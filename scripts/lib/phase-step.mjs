/**
 * 「一 PR 一级」(R21-0.2,W0-44)的纯函数:无 I/O、永不抛异常;缺参 / 不可解析 = 拒。
 *
 * 相位提升(差值 +1)的 PR 只许改常量那一行:
 *   - `src/contracts/rsi.ts` 除常量行外逐字不变,且 git mode 前后一致(普通文件);
 *   - 改动路径只允许该文件与 `test/`、`docs/`(`package.json`、锁文件、根配置、`packages/`、`scripts/`、`.github/` 与其它 `src/` 一律拒)。
 * 稳定码:PHASE_STEP_UNPARSEABLE / _LEVEL / _SCOPE(I/O 壳另有 _BASE_UNRESOLVED / _SHALLOW / _GIT_FAILED)。
 * 如实边界:本检查只按规则拒绝;谁能改规则(受保护的必过检查与评审)属仓库设置,不在代码里。
 */

import ts from 'typescript';

export const PHASE_FILE = 'src/contracts/rsi.ts';
export const STEP_ALLOWED_PREFIXES = Object.freeze(['test/', 'docs/']);

const NAME = 'RSI_AUTO_PHASE';
const CANONICAL_INT = /^(?:0|[1-9][0-9]{0,8})$/;

function bindsName(node) {
  if (ts.isIdentifier(node)) return node.text === NAME;
  if (ts.isObjectBindingPattern(node) || ts.isArrayBindingPattern(node)) {
    return node.elements.some((e) => !ts.isOmittedExpression(e) && bindsName(e.name));
  }
  return false;
}

/**
 * 在 TS 语法树里定位 `export const RSI_AUTO_PHASE = <规范整数字面量>;`(只看顶层语句,注释 / 字符串 / 模板里的同形文本不算)。
 * 文本有任何语法诊断(`parseDiagnostics` 非空,或取不到该数组)一律 undefined;
 * 顶层里与该名字相关的声明(含非导出、`export { x as NAME }`、import、解构、函数 / 类 / 枚举)总数必须恰为 1,且就是上述形状
 * (`const`、已导出、单个声明、无类型标注、无 `declare`、初始化器是写法规范的十进制整数字面量);否则 undefined。
 */
function locate(text) {
  if (typeof text !== 'string') return undefined;
  let sf;
  try {
    sf = ts.createSourceFile(PHASE_FILE, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  } catch {
    return undefined;
  }
  // 语法诊断:TS 解析器对有语法错的文本仍会「恢复」出语句,恢复结果不是参与构建的源码——有任何诊断 = 不可解析;
  // 取不到诊断数组(内部字段形态变了)同样拒(fail-closed),由「真实 rsi.ts 零诊断」用例钉住该字段仍可用
  const diags = sf.parseDiagnostics;
  if (!Array.isArray(diags) || diags.length > 0) return undefined;
  let count = 0;
  let found;
  for (const st of sf.statements) {
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (bindsName(d.name)) {
          count++;
          found = { st, d };
        }
      }
    } else if (ts.isExportDeclaration(st)) {
      const c = st.exportClause;
      if (c !== undefined && ts.isNamedExports(c) && c.elements.some((e) => e.name.text === NAME)) {
        count++;
        found = undefined;
      }
    } else if (ts.isImportDeclaration(st)) {
      const b = st.importClause;
      if (b !== undefined) {
        if (b.name?.text === NAME) count++;
        const nb = b.namedBindings;
        if (nb !== undefined) {
          if (ts.isNamespaceImport(nb) && nb.name.text === NAME) count++;
          if (ts.isNamedImports(nb) && nb.elements.some((e) => e.name.text === NAME)) count++;
        }
      }
    } else if (st.name !== undefined && ts.isIdentifier(st.name) && st.name.text === NAME) {
      count++;
    }
  }
  if (count !== 1 || found === undefined) return undefined;
  const { st, d } = found;
  const mods = st.modifiers ?? [];
  if (!mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) return undefined;
  if (mods.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)) return undefined;
  if ((st.declarationList.flags & ts.NodeFlags.Const) === 0) return undefined;
  if (st.declarationList.declarations.length !== 1) return undefined;
  if (!ts.isIdentifier(d.name) || d.type !== undefined || d.exclamationToken !== undefined) {
    return undefined;
  }
  const init = d.initializer;
  if (init === undefined || !ts.isNumericLiteral(init)) return undefined;
  const start = init.getStart(sf);
  const raw = text.slice(start, init.end);
  if (!CANONICAL_INT.test(raw)) return undefined;
  return { value: Number(raw), start, end: init.end };
}

/** 解析顶层 `export const RSI_AUTO_PHASE = <n>;`(语法树定位,见 locate);形状不符 / 不唯一 / 读不到 → undefined */
export function parsePhaseConstant(text) {
  return locate(text)?.value;
}

/** 把常量的字面量换成占位符后的全文:除常量取值外两份文本必须逐字相同 */
function normalized(text) {
  const loc = locate(text);
  return loc === undefined ? undefined : `${text.slice(0, loc.start)}<N>${text.slice(loc.end)}`;
}

/** 单行诊断里的路径:JSON 转义 + 显式转义 U+2028 / U+2029(`JSON.stringify` 保留这两个字符的字面值,日志查看器会当换行) */
function quotePath(p) {
  return JSON.stringify(p)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function pathAllowed(p) {
  if (typeof p !== 'string' || p === '' || p.split('/').includes('..')) return false;
  if (p === PHASE_FILE) return true;
  return STEP_ALLOWED_PREFIXES.some((x) => p.startsWith(x));
}

export function phaseStepViolations(input) {
  const unparseable = (why) => [`PHASE_STEP_UNPARSEABLE: ${why}(不可解析 = 拒)`];
  if (input === null || typeof input !== 'object') return unparseable('缺输入');
  const { baseText, headText, changed, baseMode, headMode } = input;
  if (!Array.isArray(changed) || changed.some((p) => typeof p !== 'string')) {
    return unparseable('改动路径清单缺失或类型错');
  }
  // 任何比较之前:两端条目都必须是普通文件(符号链接 / 子模块的 `git show` 读到的是链接目标文本,不是参与构建的源码)
  const REGULAR = ['100644', '100755'];
  if (!REGULAR.includes(baseMode) || !REGULAR.includes(headMode)) {
    return [
      `PHASE_STEP_SCOPE: ${PHASE_FILE} 的两端都必须是普通文件(基点 ${String(baseMode)} → 待检 ${String(headMode)})`,
    ];
  }
  const base = parsePhaseConstant(baseText);
  const head = parsePhaseConstant(headText);
  if (base === undefined)
    return unparseable('基线的 RSI_AUTO_PHASE 常量行读不到、不唯一或文本有语法错误');
  if (head === undefined)
    return unparseable('待检提交的 RSI_AUTO_PHASE 常量行读不到、不唯一或文本有语法错误');
  const diff = head - base;
  if (diff !== 0 && diff !== 1) {
    return [`PHASE_STEP_LEVEL: 相位 ${base} → ${head},一个 PR 只许提升一级(0 或 +1)`];
  }
  if (diff === 0) return [];
  const out = [];
  for (const p of changed) {
    if (!pathAllowed(p)) {
      out.push(
        `PHASE_STEP_SCOPE: 相位提升 PR 不得改动 ${quotePath(p)}(只允许常量行与 ${STEP_ALLOWED_PREFIXES.join('、')})`,
      );
    }
  }
  // 文件 mode 也是「只改常量」的一部分:+1 时 mode 还必须前后不变(普通文件性已在比较前核过)
  if (baseMode !== headMode) {
    out.push(
      `PHASE_STEP_SCOPE: ${PHASE_FILE} 的 git mode 必须前后一致(基点 ${String(baseMode)} → 待检 ${String(headMode)})`,
    );
  }
  if (normalized(baseText) !== normalized(headText)) {
    out.push(`PHASE_STEP_SCOPE: ${PHASE_FILE} 除 RSI_AUTO_PHASE 常量行外还有改动`);
  }
  return out;
}
