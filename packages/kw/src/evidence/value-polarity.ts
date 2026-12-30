import type { Span } from '../ports/types.js';
import type { GuardWindow } from './guard-window.js';
import { isSentenceEnd, sentenceAround } from './guard-window.js';
import {
  CHANGE,
  foldText,
  hasNegation,
  hasPlainNegation,
  hitsLexicon,
  limitsBack,
  maskSymbolCode,
  negatesBackward,
  negatesEffect,
  negatesForward,
  negatesOtherNoun,
  REFUTE,
  STALE,
  startsWithNegation,
  turnsBack,
} from './hedge.js';

/** 值与原文的关系(CONTRACT §24,只用于 `stated` 来源):是否布尔类、是否逐字出现、是否被否定或标为旧值。纯函数。 */

const BOOL_EN =
  /^(?:true|false|yes|no|y|n|t|f|on|off|enabled?|disabled?|active|inactive|allow(?:ed)?|den(?:y|ied)|forbidden|required?|optional|mandatory|(?:un)?supported|(?:un)?available|present|absent|none|null|nil|na)$/;
/** 「turned off」「switched on」「set to off」一类多词开关写法(已去掉空格)。 */
const BOOL_SWITCH =
  /^(?:turned|switched|set|to|currently|now|is|always|default){1,3}(?:on|off|active|inactive)$/;
const BOOL_ZH_BASE =
  '是|否|有|无|真|假|对|错|开|关|开启|开通|关闭|打开|启用|停用|禁用|允许|禁止|支持|需要|需|必须|必填|必选|可选|选填|可以|可用|可|能|会|要|存在|具备|生效|有效|激活|适用|通过|成立';
const BOOL_ZH = new RegExp(
  `^(?:不|未|无|没有?|非|已经?|均|都|默认|仍|再|尚|应|是){0,4}(?:${BOOL_ZH_BASE})(?:的|了|中|着|过)?$`,
  'u',
);
/** 值里独立出现即按布尔类处理的词。 */
const BOOL_TOKENS = new Set([
  'true',
  'false',
  'yes',
  'no',
  'none',
  'null',
  'nil',
  'off',
  'not',
  'never',
  'required',
  'mandatory',
  'optional',
  'enabled',
  'disabled',
  'allow',
  'allowed',
  'disallowed',
  'deny',
  'denied',
  'forbidden',
  'prohibited',
  'supported',
  'unsupported',
  '是',
  '否',
  '有',
  '无',
  '\u2713',
  '\u2714',
  '\u2717',
  '\u2718',
  '\u2705',
  '\u274c',
  '\u2611',
  '\u2716',
  '\u221a',
  '\u00d7',
]);
const NEG_HEAD = /^[不未无非没否勿莫]/u;
const SHORT_POLAR = 6;

export function isBooleanValue(value: string): boolean {
  const folded = foldText(value).trim();
  // 变体选择符(U+FE0F)会贴在勾叉符号后面
  const tokens = folded
    .replace(/\ufe0f/gu, '')
    .split(/[^\p{L}\p{N}\p{So}\p{Sm}]+/u)
    .filter((t) => t.length > 0);
  const compact = tokens.join('');
  const n = [...compact].length;
  return (
    BOOL_EN.test(compact) ||
    BOOL_SWITCH.test(compact) ||
    BOOL_ZH.test(compact) ||
    tokens.some((t) => BOOL_TOKENS.has(t)) ||
    (NEG_HEAD.test(compact) && n <= SHORT_POLAR && !/\p{N}/u.test(compact))
  );
}

const isCjk = (c: string): boolean =>
  /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]/u.test(c);
/** 有词边界的文字(字母与数字;中日韩文字没有词边界,判断不了)。 */
const isWord = (c: string): boolean => /[\p{L}\p{N}_]/u.test(c) && !isCjk(c);
const isDigit = (c: string): boolean => /\p{Nd}/u.test(c);
const isZhNumeral = (c: string): boolean => /[〇零一二两三四五六七八九十百千万亿半]/u.test(c);

const cpBefore = (t: string, i: number): string => {
  if (i <= 0) return '';
  const c = t.codePointAt(i - 2);
  return i >= 2 && c !== undefined && c > 0xffff ? String.fromCodePoint(c) : (t[i - 1] as string);
};
const cpAt = (t: string, i: number): string => {
  const c = t.codePointAt(i);
  return c === undefined ? '' : String.fromCodePoint(c);
};

/** 值的一侧是不是边界。`near` 紧邻字符,`far` 再外一个字符。 */
function edgeOk(edge: string, near: string, far: string, side: 'before' | 'after'): boolean {
  if (near === '') return true;
  // MUTATION-ANCHOR: M-CUR-VALUE-INVISIBLE(放过不可见字符 -> 被零宽字符隔开的 `1` 与 `5` 里算出现了 `5`)
  if (/[\p{M}\p{Cf}]/u.test(near)) return false;
  if (isWord(edge) && isWord(near)) return false;
  if (isZhNumeral(edge) && isZhNumeral(near)) return false;
  // 全角的点、斜线、逗号折成半角再看
  const mark = near.normalize('NFKC');
  if (isWord(edge) && /[-._/@\u2010-\u2015\u2212\u2044]/u.test(mark) && isWord(far)) return false;
  if (!isDigit(edge)) return true;
  if (/[\p{Sc}~+\u00b1]/u.test(mark)) return false;
  if (/[,:'\u2019\u00b7\u066b\u066c\u301c]/u.test(mark) && isDigit(far)) return false;
  return side === 'after'
    ? !/[十百千万亿%\uff05\u2030\u00b0\u2103]/u.test(near)
    : !/^[-.<>=\u2212\u2010-\u2015\u2264\u2265\u2248\u2260]$/u.test(mark) ||
        (mark === '=' && !/[<>!~=]/u.test(far.normalize('NFKC')));
}

/** 越过空白、不可见字符与强调符(不越过空行:下一段的数字与这个值无关)。`dir=1` 返回其后第一个可见位置,`-1` 返回其前的边界。 */
function skipSpace(text: string, from: number, dir: 1 | -1): number {
  let i = from;
  let breaks = 0;
  for (;;) {
    const c = text[dir === 1 ? i : i - 1];
    if (c === undefined || !/[\s\p{Cf}*`]/u.test(c)) return i;
    // 后面跟着空白的星号是列表符或乘号,不是强调符
    if (dir === -1 && c === '*' && /\s/u.test(text[i] ?? '')) return i;
    if (c === '\n' && ++breaks > 1) return from;
    i += dir;
  }
}

/** 数值前后要看的长度:符号、单位与区间写法都很短。 */
const NEAR_UNITS = 24;
const plain = (t: string): string => t.normalize('NFKC').replace(/[\p{Cf}*`]/gu, '');
const DASH = '[-~\u2010-\u2015\u2212\u301c]';
const RANGE_AFTER = new RegExp(`^${DASH}\\s*\\d`, 'u');
// 数字与横线之间换了行的,横线是列表符
const RANGE_BEFORE = new RegExp(`\\d[^\\S\\n]*${DASH}$`, 'u');

/** 数值后面(隔着空白也算)是单位、千位分隔的下一段,或区间的另一端。 */
function extendsAfter(text: string, end: number): boolean {
  const next = skipSpace(text, end, 1);
  const tail = plain(text.slice(next, next + NEAR_UNITS));
  if (next > end && isDigit(tail[0] ?? '')) return true;
  if (/^[十百千万亿%\u2030\u00b0]/u.test(tail)) return true;
  // 换到下一行的横线是列表符
  return !text.slice(end, next).includes('\n') && RANGE_AFTER.test(tail);
}

/** 数值前面(隔着空白也算)是千位分隔的上一段、比较符、货币符号;值以数字开头时还有区间的另一端与正负号。 */
function extendsBefore(text: string, at: number, numeric: boolean): boolean {
  const prior = skipSpace(text, at, -1);
  const lead = plain(text.slice(Math.max(0, prior - NEAR_UNITS), prior));
  if (prior < at && isDigit(lead[lead.length - 1] ?? '')) return true;
  if (/(?:[<>~\u2264\u2265\u2248\u2260\u00b1\p{Sc}]|[<>!~=]=)$/u.test(lead)) return true;
  if (!numeric) return false; // 「Model - gpt-5」里的横线只是分隔
  if (RANGE_BEFORE.test(lead)) return true;
  if (!/[-+\u2010-\u2013\u2212]$/u.test(lead)) return false;
  // 行首的横线、加号是列表符;别处的分不清是负号还是分隔,按不是逐字出现
  let i = prior - 1;
  while (i > 0 && /[ \t>]/.test(text[i - 1] as string)) i--;
  return i > 0 && text[i - 1] !== '\n';
}

/** 引文里值的全部逐字出现位置(码位相等,两侧是边界)。`5` 不算出现在 `15`、`5.5`、`5%`、`5 万`、`≤5` 里。 */
export function boundedOccurrences(text: string, within: Span, value: string): number[] {
  const out: number[] = [];
  const cps = [...value];
  const first = cps[0];
  const last = cps[cps.length - 1];
  if (first === undefined || last === undefined) return out;
  // 只在引文里找:整份文件可能很长,候选可能很多
  const quote = text.slice(within.start, within.end);
  for (let i = quote.indexOf(value); i !== -1; i = quote.indexOf(value, i + 1)) {
    const at = within.start + i;
    const end = at + value.length;
    const pre = cpBefore(text, at);
    const post = cpAt(text, end);
    // MUTATION-ANCHOR: M-CUR-VALUE-LITERAL(去掉边界判断 -> `5` 命中 `15`)
    if (
      edgeOk(first, pre, cpBefore(text, at - pre.length), 'before') &&
      edgeOk(last, post, cpAt(text, end + post.length), 'after') &&
      !(isDigit(last) && extendsAfter(text, end)) &&
      !((isDigit(first) || isDigit(last)) && extendsBefore(text, at, isDigit(first)))
    )
      out.push(at);
  }
  return out;
}

/** 分句边界:句读、冒号、括号、表格竖线、破折号;数字中间的逗号和冒号不切。 */
function isClauseCut(text: string, i: number): boolean {
  const c = text[i] as string;
  if (/[,:]/.test(c)) return !(/\d/.test(text[i - 1] ?? '') && /\d/.test(text[i + 1] ?? ''));
  return /[;()[\]{}|\uff0c\uff1b\uff1a\u3001\uff08\uff09\u3010\u3011\u2014\u3002!?\uff01\uff1f\u2026]/u.test(
    c,
  );
}

/** 逐处检查的出现次数上限:超过按取不到窗口处理,避免对同一长句反复扫描。 */
export const MAX_VALUE_HITS = 32;

export type ValueSignals = {
  /** 出现次数超过上限,没有逐处查完。 */
  truncated: boolean;
  /** 引文里至少有一处边界合格的逐字出现。 */
  literal: boolean;
  /** 任一处出现被确定地否定:分句内值之前有否定词,或值之后紧跟否定词。 */
  negated: boolean;
  /** 有否定词,但代码分不清否定的是不是这个值。 */
  negationUnclear: boolean;
  /** 任一处出现所在分句有旧值标记,或同句里值后面跟着改动动词。 */
  staleValue: boolean;
  /** 同一单元里、值所在句之后出现改动动词(「为 5。后改为 6。」):说不清改的是不是它。 */
  changedLater: boolean;
};

export function valueSignals(w: GuardWindow, value: string): ValueSignals {
  const { text } = w;
  const all = boundedOccurrences(text, w.quote, value);
  // MUTATION-ANCHOR: M-CUR-HIT-CAP(去掉上限 -> 大量重复的值逐处全扫)
  const hits = all.slice(0, MAX_VALUE_HITS);
  let negated = false;
  // 没逐处查完的部分可能正写着「此前」:按旧值处理,保住同值阻断
  let staleValue = all.length > hits.length;
  for (const at of hits) {
    const end = at + value.length;
    // 按值自己所在的句子判断:引文多带一句不能改变结论
    const o = w.own.find((x) => at >= x.start && at < x.end);
    const s = o === undefined ? w.quote : sentenceAround(text, o, at, end);
    let from = at;
    while (from > s.start && !isClauseCut(text, from - 1)) from--;
    let to = end;
    while (to < s.end && !isClauseCut(text, to)) to++;
    const before = text.slice(from, at);
    const after = text.slice(end, Math.max(end, to));
    // MUTATION-ANCHOR: M-CUR-NEGATION(去掉任一半 -> 「不是 5」或「5 已不允许」照常签发)
    if (hasPlainNegation(before) || startsWithNegation(after)) negated = true;
    const rest = text.slice(end, Math.max(end, s.end));
    // MUTATION-ANCHOR: M-CUR-STALE(去掉 -> 「此前为 5」「由 5 改为 6」的 5 失去同值阻断)
    if (
      hitsLexicon(before, STALE) ||
      hitsLexicon(after, STALE) ||
      hitsLexicon(rest, CHANGE) ||
      (/(?:^|[^a-z])from\s*$/iu.test(before) && hitsLexicon(sliceOf(text, s), CHANGE))
    )
      staleValue = true;
  }
  // MUTATION-ANCHOR: M-CUR-NEG-UNCLEAR(去掉任一项 -> 否定对象不明的陈述被提升)
  const negationUnclear =
    w.sentences.some((s, i) =>
      sentenceNegates(
        clausesOf(
          sliceOf(text, s),
          w.own[i]?.lineBound === true,
          hits.map((at) => at - s.start),
          value,
        ),
      ),
    ) ||
    w.governing.some(governingNegates) ||
    [...w.own.map((o) => sliceOf(text, o)), ...w.context].some((t) => hitsLexicon(t, REFUTE));
  const firstHit = hits[0];
  const after = firstHit === undefined ? Infinity : firstHit + value.length;
  const changedLater = w.own.some(
    (o) => o.end > after && hitsLexicon(text.slice(Math.max(o.start, after), o.end), CHANGE),
  );
  return {
    truncated: all.length > hits.length,
    literal: hits.length > 0,
    negated,
    negationUnclear,
    staleValue,
    changedLater,
  };
}

const sliceOf = (text: string, s: Span): string => text.slice(s.start, s.end);

/** 一个分句。`text` 里值的每处出现换成 `\0`:值本身可以含否定字(「磁盘未挂载」),也可以含分句符。 */
type Clause = {
  text: string;
  /** 收尾的切点字符;最后一个分句没有收尾时为空串。 */
  cut: string;
  /** 切点是句末。 */
  ends: boolean;
  /** 值在这个分句里。 */
  hit: boolean;
  /** 值是一个数(各分句相同)。 */
  numeric: boolean;
};

function clausesOf(
  raw: string,
  lineBound: boolean,
  hits: readonly number[] = [],
  value = '',
): Clause[] {
  const text = maskSymbolCode(raw);
  const numeric = isNumeric(value);
  const out: Clause[] = [];
  const starts = hits.filter((at) => at >= 0 && at < text.length);
  let next = 0;
  let buf = '';
  let from = 0;
  let hit = false;
  for (let i = 0; i < text.length;) {
    const at = starts[next];
    if (at !== undefined && at <= i) {
      next++;
      // 与上一处重叠的出现不重复遮
      if (at < i) continue;
      buf += text.slice(from, i) + '\u0000';
      hit = true;
      i = at + value.length;
      from = i;
      continue;
    }
    const ends = isSentenceEnd(text, i, lineBound);
    if (ends || isClauseCut(text, i)) {
      out.push({ text: buf + text.slice(from, i), cut: text[i] as string, ends, hit, numeric });
      buf = '';
      hit = false;
      from = i + 1;
    }
    i++;
  }
  out.push({ text: buf + text.slice(from), cut: '', ends: true, hit, numeric });
  return out;
}

/** 值后面至多还有一个短词:量词、单位列不全,按长度认(「24 批(」「24 requests (」)。 */
const isUnitOnly = (t: string): boolean =>
  /^[^\p{L}\p{N}]*(?:(?:\p{Script=Han}{1,4}|[a-z]+)[^\p{L}\p{N}]*)?$/u.test(foldText(t));

const HAN_DIGITS = '〇零一二两三四五六七八九十百千万亿半';
const NUMBER_HEAD = new RegExp(`^(?:\\p{Nd}[\\p{Nd}.,:]*|[${HAN_DIGITS}]+)`, 'u');
/** 值是一个数,可带单位。 */
const isNumeric = (value: string): boolean =>
  NUMBER_HEAD.test(value) && isUnitOnly(value.replace(NUMBER_HEAD, ''));

const SHORT_UNIT = /^(?:\p{Script=Han}{1,2}|[a-z]+)$/u;
/** 只是枚举里的一项(「6」「6 批」「or 6」):自己没有谓语,要连着前后的分句看。数与紧跟着的单位不计,其余(含值)至多一个词。 */
function isListItem({ text, numeric }: Clause): boolean {
  return foldText(text)
    .replace(/ ?\/ ?/gu, '')
    .replace(/或者|以及|[或和及与第&]|(?<![a-z])(?:or|and|nor|plus|per)(?![a-z])/gu, '\u0001')
    .split('\u0001')
    .every((part) => {
      const tokens = part.match(/\0|\p{Script=Han}+|[^\s\0\p{P}\p{Script=Han}]+/gu) ?? [];
      const isDigits = (t: string): boolean => /^\p{Nd}+$/u.test(t);
      const words = tokens.filter((t, i) => {
        const prev = tokens[i - 1] ?? '';
        // MUTATION-ANCHOR: M-CURN-LIST-ITEM(不看 numeric -> 「没有 16 批, 24 批」里的 24 照常提升)
        const unit = isDigits(prev) || (numeric && prev === '\u0000');
        return !isDigits(t) && !(unit && SHORT_UNIT.test(t));
      });
      return words.length <= 1;
    });
}
const LEADING_NUMBER = new RegExp(
  `^[^\\p{L}\\p{N}\\0]*(?:第[^\\p{L}\\p{N}\\0]*)?(?:\\0|\\p{Nd}[\\p{Nd}.]*|[${HAN_DIGITS}]+)`,
  'u',
);
const UPTO_DIGIT = /^[\s\S]*[\p{Nd}\0]/u;
const UPTO_HAN_DIGIT = new RegExp(`^[\\s\\S]*[${HAN_DIGITS}]`, 'u');
/** 逗号两边是并列的数:后一个只是「数 + 单位」,或两个数后面跟着同样的词(「16 批, 24 批都没有」)。 */
function sameSeries(a: Clause, b: Clause): boolean {
  if (!a.numeric || !/[,;\uff0c\uff1b]/u.test(a.cut)) return false;
  // 汉字数字只在没有别的数时才看:「16 个统一批次」里的「一」不是数
  // MUTATION-ANCHOR: M-CURN-HAN-SERIES(只认阿拉伯数字 -> 「可选的十六批,二十四批都没有写进配置」里的十六照常提升)
  const upto = [UPTO_DIGIT, UPTO_HAN_DIGIT].find((re) => re.test(a.text));
  if (!LEADING_NUMBER.test(b.text) || upto === undefined) return false;
  const rest = foldText(b.text).replace(LEADING_NUMBER, '').trim();
  const unit = foldText(a.text.replace(upto, '')).trim();
  // MUTATION-ANCHOR: M-CURN-SERIES(去掉 -> 「16 批, 24 批都没有写进配置」里的 16 照常提升)
  return isUnitOnly(rest) || (unit !== '' && rest.startsWith(unit));
}

const OPENS = /[([{\uff08\u3010]/u;
const CLOSES = /[)\]}\uff09\u3011]/u;
/** 切在这里时话还没说完,前面那个分句统领后面:冒号、开括号、破折号、顿号。 */
const LEADS_ON = /[:\uff1a([{\uff08\u3010\u2014\u3001]/u;

/** 与值算作同一分句的各分句下标(CONTRACT §28 第 2 条)。竖线与句末一律不越过。 */
function valueClause(cs: readonly Clause[], k: number): number[] {
  const at = (i: number): Clause => cs[i] as Clause;
  let lo = k;
  while (lo > 0) {
    const { cut, ends } = at(lo - 1);
    if (ends || cut === '|') break;
    // MUTATION-ANCHOR: M-CURN-LEAD-ON(去掉 -> 「没有写进配置的值:24」「未提到 5、6」里的 6 照常提升)
    if (!LEADS_ON.test(cut) && !sameSeries(at(lo - 1), at(lo)) && !isListItem(at(lo))) break;
    lo--;
  }
  let hi = k;
  while (hi < cs.length - 1) {
    const { cut, ends, text } = at(hi);
    if (ends || cut === '|') break;
    // 紧贴着值的括注、破折号说的就是这个值
    const attached =
      hi === k &&
      (OPENS.test(cut) || cut === '\u2014') &&
      isUnitOnly(text.slice(text.lastIndexOf('\u0000') + 1));
    const item = (!/[:\uff1a]/u.test(cut) && isListItem(at(hi))) || sameSeries(at(hi), at(hi + 1));
    // MUTATION-ANCHOR: M-CURN-ATTACHED(去掉 -> 「上限为 24(不含备用)」照常提升)
    if (cut !== '\u3001' && !attached && !item) break;
    hi++;
    if (attached && OPENS.test(cut)) hi = closeOf(cs, hi);
  }
  const out = Array.from({ length: hi - lo + 1 }, (_x, i) => lo + i);
  // 值在括号里:括号前的那个分句统领整个括注,中间隔着逗号也算
  for (let i = k - 1, depth = 0; i >= 0; i--) {
    const { cut, ends } = at(i);
    if (ends || cut === '|') break;
    if (CLOSES.test(cut)) depth++;
    else if (OPENS.test(cut) && depth-- === 0) {
      out.push(i);
      depth = 0;
    }
  }
  return out;
}
/** 括注从分句 `from` 开始,到配对的收尾括号为止;没有收尾就到句末或竖线。 */
function closeOf(cs: readonly Clause[], from: number): number {
  let i = from;
  for (let depth = 1; i < cs.length - 1; i++) {
    const { cut, ends } = cs[i] as Clause;
    if (ends || cut === '|') break;
    if (OPENS.test(cut)) depth++;
    else if (CLOSES.test(cut) && --depth === 0) break;
  }
  return i;
}
/** 左右括号是不是同一类;全角半角混用算同类。 */
const isPair = (open: string, close: string): boolean =>
  ['()', '[]', '{}', '\u3010\u3011'].includes((open + close).normalize('NFKC'));
/** `sure`:这一段里到此为止的括号都配得上。配不上时说不清哪段是括注,重接前后两种读法都要查。 */
type Rejoined = { text: string; sure: boolean };
/** 括注不切断它前后的文字:去掉括注后重新接上的整段,按起头分句的下标存。 */
function rejoined(cs: readonly Clause[]): Map<number, Rejoined> {
  const out = new Map<number, Rejoined>();
  const headOf = new Map<number, number>();
  let opens: number[] = [];
  let sure = true;
  cs.forEach(({ cut, ends }, i) => {
    if (ends || cut === '|') {
      opens = [];
      sure = true;
    } else if (OPENS.test(cut)) opens.push(i);
    else if (CLOSES.test(cut)) {
      const open = opens.pop();
      // MUTATION-ANCHOR: M-CURN-MISPAIR(一律当作配得上 -> 标题「Do not (even in tests] continue」不拦)
      if (open !== undefined && !isPair((cs[open] as Clause).cut, cut)) sure = false;
      const next = cs[i + 1];
      if (open === undefined || next === undefined) return;
      const head = headOf.get(open) ?? open;
      headOf.set(i + 1, head);
      const before = out.get(head)?.text ?? (cs[head] as Clause).text;
      out.set(head, { text: `${before} ${next.text}`, sure });
    }
  });
  return out;
}

/** 引文所在句(可能不止一句)里有没有拦得住这个值的否定。 */
function sentenceNegates(cs: readonly Clause[]): boolean {
  // 引文里没有逐字出现的值:没有「所在分句」可言,任何否定都算
  if (!cs.some((c) => c.hit)) return cs.some((c) => hasNegation(c.text));
  const own = new Set<number>();
  cs.forEach((c, k) => {
    if (!c.hit) return;
    for (const i of valueClause(cs, k)) own.add(i);
  });
  const joined = rejoined(cs);
  let after = false; // 已经越过值
  let limited = false; // 值之后出现过转折或限定词
  return cs.some((c, i) => {
    // MUTATION-ANCHOR: M-CURN-ASIDE(去掉 -> 「24 个(按请求统计)并没有保留」「不(再)支持」照常提升)
    const whole = joined.get(i);
    const texts = whole === undefined ? [c.text] : [c.text, whole.text];
    const last = (t: string): boolean => t === texts.at(-1) || whole?.sure === false;
    // MUTATION-ANCHOR: M-CURN-OWN-CLAUSE(去掉 -> 值所在分句里对象不明的否定被放过)
    if (texts.some((t) => (own.has(i) || t.includes('\u0000')) && hasNegation(t))) return true;
    // 从第一处值往后看:引文多带一处同样的值,不能让它前面的「但」不算
    const tail = after ? c.text : c.text.slice(c.text.indexOf('\u0000') + 1);
    after ||= c.hit;
    limited ||= after && limitsBack(tail);
    const open = !c.ends && c.cut !== '|';
    const bad =
      !own.has(i) &&
      // MUTATION-ANCHOR: M-CURN-REST-EFFECT(去掉 -> 「为 5,但不要使用」「为 5,尚无人确认」照常提升)
      (texts.some((t) => negatesEffect(t, open && last(t)) || negatesBackward(t)) ||
        // MUTATION-ANCHOR: M-CURN-LIMITED(去掉 -> 「为 5,但重启后没有保留」照常提升)
        (limited && hasNegation(c.text)));
    if (c.ends || c.cut === '|') after = limited = false;
    return bad;
  });
}

/** 统领文字里一句话往后最多看这么多个分句;更长的按分不清。 */
const MAX_REST = 8;
/** 分句 `i` 之后同一句(同一格)里的话;太长为 null。 */
function restOf(cs: readonly Clause[], i: number): string | null {
  const len = cs.slice(i, i + MAX_REST + 1).findIndex((c) => c.ends || c.cut === '|');
  if (len < 0) return null;
  const rest = cs.slice(i + 1, i + 1 + len);
  return rest.map((c) => c.text).join(' ');
}

/** 统领文字(标题、表头、上级项、引导段末句)里的否定管不管得到后面的值。 */
function governingNegates(text: string): boolean {
  const cs = clausesOf(text, false);
  const joined = rejoined(cs);
  let turned = false;
  return cs.some((c, i) => {
    turned ||= turnsBack(c.text);
    const whole = joined.get(i);
    const bad = (whole === undefined ? [c.text] : [c.text, whole.text]).some((t) => {
      if (negatesForward(t) || (turned && hasNegation(t))) return true;
      // MUTATION-ANCHOR: M-CURN-GOVERNING(去掉 -> 「勿用的参数」标题、「以下取值禁止采用」下面的值照常提升)
      if (!negatesEffect(t, t === (whole?.text ?? c.text) || whole?.sure === false)) return false;
      const more = restOf(cs, i);
      return more === null || !negatesOtherNoun(t, more);
    });
    if (c.ends) turned = false;
    return bad;
  });
}
