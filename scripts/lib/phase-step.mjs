/**
 * 「一 PR 一级」(R21-0.2,W0-44)的纯函数:无 I/O、永不抛异常;缺参 / 不可解析 = 拒。
 *
 * 相位提升(差值 +1)的 PR 只许改常量那一行:
 *   - `src/contracts/rsi.ts` 除常量行外逐字不变;
 *   - 改动路径只允许该文件与 `test/`、`docs/`(`package.json`、锁文件、根配置、`packages/`、`scripts/`、`.github/` 与其它 `src/` 一律拒)。
 * 稳定码:PHASE_STEP_UNPARSEABLE / _LEVEL / _SCOPE(I/O 壳另有 _BASE_UNRESOLVED / _SHALLOW / _GIT_FAILED)。
 * 如实边界:本检查只按规则拒绝;谁能改规则(受保护的必过检查与评审)属仓库设置,不在代码里。
 */

export const PHASE_FILE = 'src/contracts/rsi.ts';
export const STEP_ALLOWED_PREFIXES = Object.freeze(['test/', 'docs/']);

const LINE_RE = /^export const RSI_AUTO_PHASE = (0|[1-9][0-9]{0,8});$/gm;

/** 解析 `export const RSI_AUTO_PHASE = <n>;`:必须恰好一行匹配,否则 undefined */
export function parsePhaseConstant(text) {
  if (typeof text !== 'string') return undefined;
  const all = [...text.matchAll(LINE_RE)];
  if (all.length !== 1) return undefined;
  return Number(all[0][1]);
}

function normalized(text) {
  return text.replace(LINE_RE, 'export const RSI_AUTO_PHASE = <N>;');
}

function pathAllowed(p) {
  if (typeof p !== 'string' || p === '' || p.split('/').includes('..')) return false;
  if (p === PHASE_FILE) return true;
  return STEP_ALLOWED_PREFIXES.some((x) => p.startsWith(x));
}

export function phaseStepViolations(input) {
  const unparseable = (why) => [`PHASE_STEP_UNPARSEABLE: ${why}(不可解析 = 拒)`];
  if (input === null || typeof input !== 'object') return unparseable('缺输入');
  const { baseText, headText, changed } = input;
  if (!Array.isArray(changed) || changed.some((p) => typeof p !== 'string')) {
    return unparseable('改动路径清单缺失或类型错');
  }
  const base = parsePhaseConstant(baseText);
  const head = parsePhaseConstant(headText);
  if (base === undefined) return unparseable('基线的 RSI_AUTO_PHASE 常量行读不到或不唯一');
  if (head === undefined) return unparseable('待检提交的 RSI_AUTO_PHASE 常量行读不到或不唯一');
  const diff = head - base;
  if (diff !== 0 && diff !== 1) {
    return [`PHASE_STEP_LEVEL: 相位 ${base} → ${head},一个 PR 只许提升一级(0 或 +1)`];
  }
  if (diff === 0) return [];
  const out = [];
  for (const p of changed) {
    if (!pathAllowed(p)) {
      out.push(
        `PHASE_STEP_SCOPE: 相位提升 PR 不得改动 ${p}(只允许常量行与 ${STEP_ALLOWED_PREFIXES.join('、')})`,
      );
    }
  }
  if (normalized(baseText) !== normalized(headText)) {
    out.push(`PHASE_STEP_SCOPE: ${PHASE_FILE} 除 RSI_AUTO_PHASE 常量行外还有改动`);
  }
  return out;
}
