import { mdBlocks } from '../chunk/markdown.js';
import { decodeWithTable } from '../parse/bytes.js';
import type { EvidenceLocator, Format, Span } from '../ports/types.js';
import { foldText } from './hedge.js';

/**
 * 护栏窗口(CONTRACT §24):`stated` 来源判断「能否提升」时要看的原文范围。
 * 全部由代码从冻结字节算出,不用模型给的边界,也不按抽取块截断。纯函数,无 IO。
 */

/** 窗口总长(UTF-16 单元)上限;超过按「取不到窗口」处理,不把截断结果当完整窗口。 */
export const MAX_WINDOW_UNITS = 200_000;
/** 文件开头:元数据之后最多看这么多个非空行。 */
export const HEAD_LINES = 10;

type UnitKind = 'heading' | 'paragraph' | 'item' | 'row' | 'fence';
type Unit = Span & {
  kind: UnitKind;
  /** 去掉引用符之后的缩进宽度(制表符按 4 计)。 */
  indent: number;
  /** 表格行所属表头在 `units` 里的下标(表头行指向自己)。 */
  header?: number;
  /** 上一级列表项的下标:往前最近的、缩进更小的列表项。 */
  parent?: number;
  /** 往前最近的段落的下标。 */
  lead?: number;
  /** 后一个单元的下标;表格行与列表项越过同类的后续行、项。 */
  after?: number;
};
type Section = Span & { headings: readonly string[]; units: readonly Unit[] };

/** 一份冻结文件的结构索引:每个文件建一次,供该文件的全部候选共用。下标都是 UTF-16 单元。 */
export type GuardIndex = {
  text: string;
  /** UTF-16 下标 -> 字节偏移(长度 = text.length + 1)。 */
  table: Uint32Array;
  sections: readonly Section[];
  head: string;
};

export type GuardWindow = {
  /** 窗口取全了、且引文与定位一致。false 时只剩引文本身,一律不得提升。 */
  complete: boolean;
  /** 坐标所在的全文(取不到窗口时 = 引文)。 */
  text: string;
  quote: Span;
  /** 引文触及的单元,整个取。`lineBound`:换行也算句末(代码块与表格行)。 */
  own: ReadonlyArray<Span & { lineBound: boolean }>;
  /** 引文触及的句子:每个触及的单元一段。 */
  sentences: readonly Span[];
  /** 前一单元、引导段、统领项、表头、标题路径,以及回指前文的后一段的原文。 */
  context: readonly string[];
  /** 直接统领引文的结构文字:标题、表头、上级项、引导段(或以冒号收尾的前一段)的末句。 */
  governing: readonly string[];
  /** 文件开头(元数据 + 前几行)。 */
  head: string;
};

type Line = Span & { text: string; indent: number; blank: boolean; quoted: string };

const HEADING_LINE = /^ {0,3}#{1,6}(?=[ \t]|$)/;
const FENCE_OPEN = /^[ \t]*(`{3,}|~{3,})/;
const ITEM =
  /^(?:[-*+\u2022][ \t]+|\d{1,9}[.)][ \t]+|\d{1,9}\u3001|[一二三四五六七八九十]{1,3}[\u3001.]|[(\uff08](?:\d{1,3}|[一二三四五六七八九十]{1,3})[)\uff09])/;
const DELIMITER_ROW = /^[ \t]*[|:-][ \t|:-]*$/;

function linesOf(text: string, from: number, to: number): Line[] {
  const out: Line[] = [];
  let i = from;
  while (i < to) {
    const nl = text.indexOf('\n', i);
    const end = nl === -1 || nl >= to ? to : nl + 1;
    const raw = text.slice(i, end).replace(/\r?\n$/, '');
    const quoted = raw.replace(/^[ \t]*(?:>[ \t]?)+/, '');
    const lead = /^[ \t]*/.exec(quoted)?.[0] ?? '';
    out.push({
      start: i,
      end,
      text: raw,
      quoted: quoted.slice(lead.length),
      indent: [...lead].reduce((n, c) => n + (c === '\t' ? 4 : 1), 0),
      blank: quoted.trim().length === 0,
    });
    i = end;
  }
  return out;
}

const isDelimiter = (l: Line | undefined): boolean =>
  l !== undefined &&
  l.quoted.includes('|') &&
  l.quoted.includes('-') &&
  DELIMITER_ROW.test(l.quoted);

/** 把一节切成结构单元。`headed`:节的第一行是标题行。 */
function unitsOf(text: string, from: number, to: number, headed: boolean): Unit[] {
  const lines = linesOf(text, from, to);
  const units: Unit[] = [];
  let open: Unit | null = null; // 还能续行的段落或列表项
  let i = 0;
  if (headed && lines[0] !== undefined && HEADING_LINE.test(lines[0].text)) {
    units.push({ start: lines[0].start, end: lines[0].end, kind: 'heading', indent: 0 });
    i = 1;
  }
  while (i < lines.length) {
    const l = lines[i] as Line;
    if (l.blank) {
      open = null;
      i++;
      continue;
    }
    const fence = FENCE_OPEN.exec(l.quoted);
    if (fence) {
      const mark = fence[1] as string;
      let j = i + 1;
      while (j < lines.length) {
        const c = /^(`{3,}|~{3,})[ \t]*$/.exec((lines[j] as Line).quoted)?.[1];
        j++;
        if (c !== undefined && c[0] === mark[0] && c.length >= mark.length) break;
      }
      units.push({
        start: l.start,
        end: (lines[j - 1] as Line).end,
        kind: 'fence',
        indent: l.indent,
      });
      open = null;
      i = j;
      continue;
    }
    // 有分隔行才算表格;只是以竖线开头的几行按普通段落整个取
    if (l.quoted.includes('|') && isDelimiter(lines[i + 1])) {
      const header = units.length;
      let j = i;
      while (j < lines.length) {
        const r = lines[j] as Line;
        if (r.blank || !r.quoted.includes('|')) break;
        if (!isDelimiter(r))
          units.push({ start: r.start, end: r.end, kind: 'row', indent: r.indent, header });
        j++;
      }
      open = null;
      i = Math.max(j, i + 1);
      continue;
    }
    if (ITEM.test(l.quoted)) {
      open = { start: l.start, end: l.end, kind: 'item', indent: l.indent };
      units.push(open);
    } else if (open !== null) open.end = l.end;
    else {
      open = { start: l.start, end: l.end, kind: 'paragraph', indent: l.indent };
      units.push(open);
    }
    i++;
  }
  link(units);
  return units;
}

/** 来回各一趟,补上每个单元的上级项、引导段与后一个单元,取窗口时不必再逐个扫。 */
function link(units: Unit[]): void {
  const items: number[] = []; // 缩进严格递增的列表项
  let lead: number | undefined;
  units.forEach((u, i) => {
    const at = (n: number): Unit => units[n] as Unit;
    let k = items.length - 1;
    while (k >= 0 && at(items[k] as number).indent >= u.indent) k--;
    if (k >= 0) u.parent = items[k] as number;
    if (lead !== undefined) u.lead = lead;
    if (u.kind === 'item') items.splice(k + 1, Infinity, i);
    if (u.kind === 'paragraph') lead = i;
  });
  for (let i = units.length - 2; i >= 0; i--) {
    const u = units[i] as Unit;
    const next = units[i + 1] as Unit;
    const sibling = (u.kind === 'item' || u.kind === 'row') && next.kind === u.kind;
    const after = sibling ? next.after : i + 1;
    if (after !== undefined) u.after = after;
  }
}

/** 只看这么长的开头:注记的标签与「以上」一类回指都写在最前面。 */
const NOTE_UNITS = 200;
const NOTE_LABEL =
  /^[\s\-_>([【:]*(?:(?:注意?|备注|附注|说明|补充(?:说明)?|更正|勘误)(?=[\s\d\p{P}]|$)|(?:notes?|n\.?b\.?|caveats?|disclaimer|update|correction)(?![a-z]))/u;
const BACK_REF =
  /以上|上述|上表|上文|上面|前述|如上|(?<![a-z])(?:above|aforementioned|preceding|foregoing)(?![a-z])/u;

/** 后面这一段是在说明前文:以注记标签开头,或开头处回指前文。 */
function refersBack(s: string): boolean {
  const t = foldText(s.slice(0, NOTE_UNITS));
  return NOTE_LABEL.test(t) || BACK_REF.test(t);
}

/** 文件头元数据全文 + 其后的前几个非空行,到第二个标题为止。`draft: false` 一行不算标记。 */
export function headOf(text: string, markdown = true): string {
  const body = text.replace(/^\uFEFF/, '');
  const lines = body.split(/\r?\n/);
  let out: string[] = [];
  let i = 0;
  const mark = (lines[0] ?? '').trimEnd();
  if (mark === '---' || mark === '+++') {
    const close = lines.findIndex(
      (l, n) => n > 0 && (l.trimEnd() === mark || l.trimEnd() === '...'),
    );
    if (close > 0) {
      out = lines.slice(1, close);
      i = close + 1;
    }
  }
  let headings = 0;
  let fence: string | null = null;
  for (let n = 0; i < lines.length && n < HEAD_LINES; i++) {
    const l = lines[i] as string;
    if (l.trim().length === 0) continue;
    // text 格式与代码块里的 # 是普通文字,不能据此提前收尾
    const ticks = markdown ? FENCE_OPEN.exec(l)?.[1] : undefined;
    if (fence === null && ticks !== undefined) fence = ticks;
    else if (fence !== null && ticks?.startsWith(fence) === true) fence = null;
    else if (markdown && fence === null && HEADING_LINE.test(l) && ++headings > 1) break;
    out.push(l);
    n++;
  }
  return out.filter((l) => !/^\s*draft\s*[:=]\s*["']?(?:false|no)["']?\s*$/i.test(l)).join('\n');
}

const EFFECTIVE_LINE =
  /effective(?!ly)|(?:valid|active)[ _-]?(?:from|since)|(?:start|launch|release)[ _-]?date|go[ _-]?live|生效|施行|实施|启用|上线|(?:执行|开始|起始|发布)(?:日期|时间)/i;

/** 文件开头里写明生效时间的行(「生效」「effective_from」等键或标签);值写在下一行的连同下一行。 */
export function headEffectiveLines(head: string): string[] {
  const lines = head.split('\n');
  return lines.flatMap((l, i) => {
    if (!EFFECTIVE_LINE.test(l)) return [];
    if (!/[:\uff1a=][\s>|-]*$/.test(l)) return [l];
    let next = i + 1;
    while (next < lines.length && lines[next]?.trim() === '') next++;
    return [`${l} ${lines[next] ?? ''}`];
  });
}

/** 建索引;字节不是合法 UTF-8 → null(调用方按取不到窗口处理)。 */
export function indexGuardFile(
  bytes: Uint8Array,
  format: Extract<Format, 'markdown' | 'text'>,
): GuardIndex | null {
  let decoded: { text: string; table: Uint32Array };
  try {
    decoded = decodeWithTable(bytes);
  } catch (e) {
    if (e instanceof TypeError) return null;
    throw e;
  }
  const { text, table } = decoded;
  // 超长节被切成的若干子块并回同一节:切点不影响窗口
  const merged: Array<Span & { headings: readonly string[]; key: string }> = [];
  for (const b of mdBlocks(text, format === 'markdown')) {
    const key = `${b.headings.join('\u001f')}#${b.occurrence}`;
    const last = merged[merged.length - 1];
    if (last !== undefined && last.key === key && last.end === b.start) last.end = b.end;
    else merged.push({ start: b.start, end: b.end, headings: b.headings, key });
  }
  return {
    text,
    table,
    sections: merged.map((s) => ({
      start: s.start,
      end: s.end,
      headings: s.headings,
      units: unitsOf(text, s.start, s.end, s.headings.length > 0),
    })),
    head: headOf(text, format === 'markdown'),
  };
}

/** 字节偏移 → UTF-16 下标;不落在字符边界上 → null。 */
function unitAt(table: Uint32Array, byte: number): number | null {
  let lo = 0;
  let hi = table.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((table[mid] as number) < byte) lo = mid + 1;
    else hi = mid;
  }
  return table[lo] === byte ? lo : null;
}

/** 句末位置(不含):`。!?` 及其半角写法;半角句点要求后面是空白或结尾;行式单元里换行也算。 */
export function isSentenceEnd(text: string, i: number, lineBound: boolean): boolean {
  const c = text[i] as string;
  if ('\u3002!?\uff01\uff1f\u2026'.includes(c)) return true;
  if (c === '\n') return lineBound;
  if (c !== '.') return false;
  if (i + 1 >= text.length) return true;
  if (!/\s/u.test(text[i + 1] as string)) return false;
  // 句点后面接小写字母,多半是缩写(「5 sec. changed to」):不当句末
  let j = i + 1;
  while (j < text.length && /\s/u.test(text[j] as string)) j++;
  return !/[a-z]/.test(text[j] ?? '');
}

export function sentenceAround(
  text: string,
  unit: Span & { lineBound: boolean },
  from: number,
  to: number,
): Span {
  const { lineBound } = unit;
  let start = from;
  while (start > unit.start && !isSentenceEnd(text, start - 1, lineBound)) start--;
  let end = Math.max(to, from + 1);
  while (end < unit.end && !isSentenceEnd(text, end - 1, lineBound)) end++;
  return { start, end: Math.min(end, unit.end) };
}

/** 末句(去掉尾部空白与句末符号后,最后一个句末符号之后的部分)。 */
function lastSentence(s: string): string {
  let end = s.trimEnd().length;
  while (end > 0 && isSentenceEnd(s, end - 1, false)) end--;
  let start = end;
  while (start > 0 && !isSentenceEnd(s, start - 1, false)) start--;
  return s.slice(start, end);
}

/** 末句的长度(汉字算 1,英文单词与数字串算 2)不超过它,就只是个标签(「详情如下:」「Details:」),再往前带一句。 */
const LABEL_SIZE = 24;
const sizeOf = (s: string): number =>
  (s.match(/\p{Script=Han}/gu) ?? []).length + 2 * (s.match(/[a-z0-9]+/giu) ?? []).length;
/** 最多往前带这么多句;还凑不够就整段都算,避免逐句回扫很长的碎句。 */
const LABEL_SENTENCES = 6;
/** 统领后文的末句。末句只是标签时连同前面的句子,否则「禁止使用下列参数。详情如下:」只剩后半。 */
function governingTail(s: string): string {
  const last = lastSentence(s);
  let at = s.lastIndexOf(last);
  const end = at + last.length;
  for (let n = 0; n < LABEL_SENTENCES; n++) {
    // MUTATION-ANCHOR: M-CUR-GOVERNING-LABEL(只取末句 -> 标签句前面的「禁止」「Do not use」丢掉)
    if (sizeOf(s.slice(at, end)) > LABEL_SIZE) break;
    const before = lastSentence(s.slice(0, at));
    if (before.length === 0) break;
    at = s.lastIndexOf(before, at - before.length);
    if (n === LABEL_SENTENCES - 1) at = 0;
  }
  return s.slice(at, end);
}

const sliceOf = (text: string, s: Span): string => text.slice(s.start, s.end);

/** 从末尾往回看一趟:最后一个文字或数字之后有没有句末标点。 */
function endsSentence(s: string): boolean {
  for (let i = s.length - 1; i >= 0; i--) {
    const c = s[i] as string;
    if ('\u3002.!?\uff01\uff1f\u2026'.includes(c)) return true;
    if (/[\p{L}\p{N}]/u.test(c)) return false;
  }
  return false;
}

/** 升序且互不重叠的区间里,第一个 `end > pos` 的下标。 */
function firstAfter(spans: readonly Span[], pos: number): number {
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((spans[mid] as Span).end > pos) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

function quoteOnly(quote: string, head: string): GuardWindow {
  const all = { start: 0, end: quote.length, lineBound: false };
  return {
    complete: false,
    text: quote,
    quote: all,
    own: [all],
    sentences: [all],
    context: [],
    governing: [],
    head,
  };
}

/** 每个触及的单元各自展开上下文,取并集。 */
export function guardWindowOf(
  idx: GuardIndex | null,
  locator: EvidenceLocator,
  quote: string,
): GuardWindow {
  if (idx === null) return quoteOnly(quote, '');
  const fail = quoteOnly(quote, idx.head);
  if (locator.kind !== 'md' || quote.length === 0) return fail;
  const start = unitAt(idx.table, locator.start);
  const end = unitAt(idx.table, locator.end);
  // MUTATION-ANCHOR: M-CUR-WINDOW-MATCH(去掉核对 -> 定位与引文不一致时拿别处的窗口判断)
  if (start === null || end === null || idx.text.slice(start, end) !== quote) return fail;
  const sec = idx.sections[firstAfter(idx.sections, start)];
  if (sec === undefined || start < sec.start || end > sec.end) return fail;
  const touched: number[] = [];
  for (let i = firstAfter(sec.units, start); i < sec.units.length; i++) {
    if ((sec.units[i] as Unit).start >= end) break;
    touched.push(i);
  }
  if (touched.length === 0) return fail;

  const { text } = idx;
  const own = touched.map((i) => sec.units[i] as Unit);
  const context = new Set<Unit>();
  const governing = new Set<string>(sec.headings);
  for (const i of touched) {
    const u = sec.units[i] as Unit;
    const prev = sec.units[i - 1];
    if (prev !== undefined) context.add(prev);
    if (u.kind === 'paragraph' && prev?.kind === 'paragraph') {
      // 「以下写法不可用:」「禁止」一类单独成段的短语没有句末标点,统领后面的段落
      if (!endsSentence(sliceOf(text, prev))) governing.add(governingTail(sliceOf(text, prev)));
    }
    if (u.header !== undefined) {
      const h = sec.units[u.header] as Unit;
      context.add(h);
      governing.add(sliceOf(text, h));
    }
    // 统领项:逐级往上
    for (let p = u.parent; p !== undefined; p = sec.units[p]?.parent) {
      const item = sec.units[p] as Unit;
      context.add(item);
      governing.add(sliceOf(text, item));
    }
    if (u.lead !== undefined && u.kind !== 'paragraph') {
      const lead = sec.units[u.lead] as Unit;
      context.add(lead);
      governing.add(governingTail(sliceOf(text, lead)));
    }
    // MUTATION-ANCHOR: M-CUR-TRAILING-NOTE(去掉 -> 表格、段落后面的「注:以上为草案」漏掉)
    for (const n of [i + 1, u.after]) {
      const later = n === undefined ? undefined : sec.units[n];
      const child = n === i + 1 && later?.kind === 'item' && later.parent === i;
      if (later !== undefined && (child || later.kind === 'paragraph'))
        if (refersBack(sliceOf(text, later))) context.add(later);
    }
  }
  for (const u of own) context.delete(u);
  const contextTexts = [...sec.headings, ...[...context].map((u) => sliceOf(text, u))];
  const size =
    own.reduce((n, u) => n + (u.end - u.start), 0) +
    contextTexts.reduce((n, t) => n + t.length, 0) +
    idx.head.length;
  // MUTATION-ANCHOR: M-CUR-WINDOW-CAP(去掉上限 -> 超长窗口照常判断)
  if (size > MAX_WINDOW_UNITS) return fail;
  const ownSpans = own.map((u) => ({
    start: u.start,
    end: u.end,
    lineBound: u.kind === 'fence' || u.kind === 'row',
  }));
  return {
    complete: true,
    text,
    quote: { start, end },
    own: ownSpans,
    sentences: ownSpans.map((u) =>
      sentenceAround(text, u, Math.max(start, u.start), Math.min(end, u.end)),
    ),
    context: contextTexts,
    governing: [...governing],
    head: idx.head,
  };
}
