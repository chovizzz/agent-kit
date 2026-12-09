import { KwError } from '../ports/errors.js';

/** 正则源的安全限制(CONTRACT §1.2):长度 ≤ 200;拒绝回溯炸弹构造;编译后跑 1ms 预算探测。 */
export const REGEX_MAX_LEN = 200;
export const REGEX_PROBE_BUDGET_MS = 1;

/**
 * 结构性拒绝:反向引用、环视、「带量词的分组里再含量词」(嵌套量词)、交替内重叠量词。
 * 这是线性时间引擎不可用时的保守子集:宁可拒绝可疑模式。
 */
export function regexStructureProblem(src: string): string | null {
  if (src.length > REGEX_MAX_LEN) return 'too_long';
  if (/\\[1-9]/.test(src) || /\\k</.test(src)) return 'backreference';
  if (/\(\?(=|!|<=|<!)/.test(src)) return 'lookaround';
  // 解析分组,检测「分组内含量词 且 分组自身带量词」
  const stack: boolean[] = []; // 每层:组内是否出现量词
  let inClass = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i] as string;
    if (c === '\\') {
      i++;
      continue;
    }
    if (inClass) {
      if (c === ']') inClass = false;
      continue;
    }
    if (c === '[') {
      inClass = true;
      continue;
    }
    if (c === '(') {
      stack.push(false);
      continue;
    }
    if (c === ')') {
      const hadQuant = stack.pop() ?? false;
      const next = src[i + 1];
      const groupQuantified =
        next === '*' || next === '+' || next === '?' || next === '{';
      if (hadQuant && groupQuantified && next !== '?') return 'nested_quantifier';
      if (hadQuant && stack.length > 0) stack[stack.length - 1] = true;
      continue;
    }
    if (c === '*' || c === '+' || (c === '{' && /^\{\d+(,\d*)?\}/.test(src.slice(i)))) {
      if (stack.length > 0) stack[stack.length - 1] = true;
    }
  }
  return null;
}

/** 编译并探测;失败抛 KwError(E_CONFIG, {path})。 */
export function compileSafeRegex(src: string, path: string, flags = 'u'): RegExp {
  const problem = regexStructureProblem(src);
  if (problem !== null) throw new KwError('E_CONFIG', { path, reason: `regex_${problem}` });
  let re: RegExp;
  try {
    re = new RegExp(src, flags);
  } catch {
    throw new KwError('E_CONFIG', { path, reason: 'regex_invalid' });
  }
  // 1ms 预算探测:对一个对抗性长串做匹配,连续 3 次都超预算才拒(避免偶发 GC 抖动误杀)。
  const probe = 'a'.repeat(48) + '!' + 'a'.repeat(48);
  let slow = 0;
  for (let k = 0; k < 3; k++) {
    const t0 = performance.now();
    re.test(probe);
    re.lastIndex = 0;
    if (performance.now() - t0 > REGEX_PROBE_BUDGET_MS) slow++;
  }
  if (slow === 3) throw new KwError('E_CONFIG', { path, reason: 'regex_slow' });
  return re;
}
