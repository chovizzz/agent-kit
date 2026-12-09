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
  // 解析分组:组自身带 * + {..} 量词时,组内出现量词、交替 `|` 或可选 `?` 都可能产生歧义重叠 -> 拒绝。
  // 这是保守子集(宁可误拒,不放过):例如 (x|x)+$ / (x?x)+$ / (\d|\d)+$。
  type Frame = { quant: boolean; alt: boolean; opt: boolean };
  const stack: Frame[] = [];
  const mark = (k: keyof Frame): void => {
    const top = stack[stack.length - 1];
    if (top) top[k] = true;
  };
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
      stack.push({ quant: false, alt: false, opt: false });
      // `(?:` / `(?<name>` 的 `?` 是分组语法,不是量词
      if (src[i + 1] === '?') i++;
      continue;
    }
    if (c === ')') {
      const f = stack.pop() ?? { quant: false, alt: false, opt: false };
      const next = src[i + 1];
      const repeated = next === '*' || next === '+' || (next === '{' && isRepeatBrace(src, i + 1));
      if (repeated && (f.quant || f.alt || f.opt)) return 'nested_quantifier';
      // 内层组的内容对外层同样有效(((x|x))+ 等):逐层上传
      const top = stack[stack.length - 1];
      if (top) {
        if (f.quant || repeated) top.quant = true;
        if (f.alt) top.alt = true;
        if (f.opt) top.opt = true;
      }
      continue;
    }
    if (c === '|') {
      mark('alt');
      continue;
    }
    if (c === '?') {
      mark('opt');
      continue;
    }
    if (c === '*' || c === '+' || (c === '{' && isRepeatBrace(src, i))) mark('quant');
  }
  return null;
}

function isRepeatBrace(src: string, i: number): boolean {
  return /^\{\d+(,\d*)?\}/.test(src.slice(i));
}

/** 探测用字符:模式里的字面字母数字、转义类(\d \w \s)对应的代表字符,外加 'a' '1' ' ';至多 8 个。 */
function probeChars(src: string): string[] {
  const out = new Set<string>(['a', '1', ' ']);
  for (let i = 0; i < src.length && out.size < 8; i++) {
    const c = src[i] as string;
    if (c === '\\') {
      const n = src[i + 1];
      if (n === 'd') out.add('1');
      else if (n === 'w') out.add('_');
      else if (n === 's') out.add('\t');
      i++;
    } else if (/[A-Za-z0-9]/.test(c)) out.add(c);
  }
  return [...out];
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
  // 1ms 预算探测:对一组对抗性长串做匹配。探测串不能只有 'a':按模式里出现的字面字符 / 转义类各造一条,
  // 连续 3 次都超预算才拒(避免偶发 GC 抖动误杀)。
  for (const ch of probeChars(src)) {
    const probe = ch.repeat(48) + '!' + ch.repeat(48);
    let slow = 0;
    for (let k = 0; k < 3; k++) {
      const t0 = performance.now();
      re.test(probe);
      re.lastIndex = 0;
      if (performance.now() - t0 > REGEX_PROBE_BUDGET_MS) slow++;
    }
    if (slow === 3) throw new KwError('E_CONFIG', { path, reason: 'regex_slow' });
  }
  return re;
}
