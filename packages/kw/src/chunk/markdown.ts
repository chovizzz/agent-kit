import { cpLength } from '../util/hash.js';

export const MAX_CHUNK_CHARS = 6000;

export type MdBlock = {
  headings: string[]; // 祖先标题文本路径(含自身);前言块为 []
  start: number; // UTF-16 下标,半开
  end: number;
  occurrence: number; // 同标题路径内的出现序号
  sub?: number; // 超长再切后的子块序号
};

type Line = { start: number; end: number; contentEnd: number }; // end 含换行;contentEnd 不含 \r\n

function splitLines(text: string): Line[] {
  const lines: Line[] = [];
  let i = 0;
  while (i < text.length) {
    let j = text.indexOf('\n', i);
    const end = j === -1 ? text.length : j + 1;
    j = j === -1 ? text.length : j;
    let contentEnd = j;
    if (contentEnd > i && text[contentEnd - 1] === '\r') contentEnd--;
    lines.push({ start: i, end, contentEnd });
    i = end;
  }
  return lines;
}

const HEADING_RE = /^ {0,3}(#{1,6})(?=[ \t]|$)(.*)$/;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

/** 行级状态:每行是否在围栏内(含开闭围栏行)。 */
function fenceMask(text: string, lines: Line[]): boolean[] {
  const mask: boolean[] = [];
  let open: { ch: string; len: number } | null = null;
  for (const l of lines) {
    const content = text.slice(l.start, l.contentEnd);
    if (open) {
      mask.push(true);
      const m = FENCE_CLOSE_RE.exec(content);
      if (m && (m[1] as string)[0] === open.ch && (m[1] as string).length >= open.len) open = null;
    } else {
      const m = FENCE_OPEN_RE.exec(content);
      if (m) {
        open = { ch: (m[1] as string)[0] as string, len: (m[1] as string).length };
        mask.push(true);
      } else mask.push(false);
    }
  }
  return mask;
}

function headingText(rest: string): string {
  return rest
    .trim()
    .replace(/[ \t]+#+[ \t]*$/, '')
    .replace(/^#+[ \t]*$/, '')
    .trim();
}

/** 按 ATX 标题切(§4.2)。`withHeadings=false`(text 格式):整个文件是一个无标题文档。 */
export function mdBlocks(text: string, withHeadings: boolean): MdBlock[] {
  const lines = splitLines(text);
  const blocks: Array<{ headings: string[]; start: number; end: number }> = [];
  if (!withHeadings) {
    if (text.trim().length > 0) blocks.push({ headings: [], start: 0, end: text.length });
  } else {
    const mask = fenceMask(text, lines);
    const stack: Array<{ level: number; text: string }> = [];
    let curStart = 0;
    let curHeadings: string[] = [];
    let first = true;
    const flush = (end: number): void => {
      if (end > curStart && (!first || text.slice(curStart, end).trim().length > 0)) {
        blocks.push({ headings: curHeadings, start: curStart, end });
      }
    };
    lines.forEach((l, idx) => {
      if (mask[idx]) return;
      const m = HEADING_RE.exec(text.slice(l.start, l.contentEnd));
      if (!m) return;
      flush(l.start);
      first = false;
      const level = (m[1] as string).length;
      while (stack.length > 0 && (stack[stack.length - 1] as { level: number }).level >= level)
        stack.pop();
      stack.push({ level, text: headingText(m[2] as string) });
      curHeadings = stack.map((s) => s.text);
      curStart = l.start;
    });
    flush(text.length);
  }
  // 超长再切 + 出现序号
  const occ = new Map<string, number>();
  const out: MdBlock[] = [];
  for (const b of blocks) {
    const key = b.headings.join('\x1f');
    const o = occ.get(key) ?? 0;
    occ.set(key, o + 1);
    const slice = text.slice(b.start, b.end);
    if (cpLength(slice) <= MAX_CHUNK_CHARS) {
      out.push({ headings: b.headings, start: b.start, end: b.end, occurrence: o });
    } else {
      splitOversize(text, b.start, b.end).forEach(([s, e], sub) => {
        out.push({ headings: b.headings, start: s, end: e, occurrence: o, sub });
      });
    }
  }
  return out;
}

/** 在 [start,end) 内切成 ≤ MAX_CHUNK_CHARS 的连续子区间:段落贪心 -> 行贪心 -> code point 硬切;围栏整体保留。 */
function splitOversize(text: string, start: number, end: number): Array<[number, number]> {
  const sub = text.slice(start, end);
  const lines = splitLines(sub);
  const mask = fenceMask(sub, lines);
  // 段落单元(围栏整体、空行并入前一段落)
  const units: Array<[number, number]> = [];
  let uStart = 0;
  let idx = 0;
  while (idx < lines.length) {
    // 吞一个段落
    let j = idx;
    while (j < lines.length) {
      const l = lines[j] as Line;
      if (mask[j]) {
        // 围栏整体
        while (j < lines.length && mask[j]) j++;
        continue;
      }
      j++;
      if (sub.slice(l.start, l.contentEnd).trim().length === 0) {
        // 空行:并入后继续吞后续空行
        while (
          j < lines.length &&
          !mask[j] &&
          sub.slice((lines[j] as Line).start, (lines[j] as Line).contentEnd).trim().length === 0
        )
          j++;
        break;
      }
    }
    const endU = j >= lines.length ? sub.length : (lines[j] as Line).start;
    units.push([uStart, endU]);
    uStart = endU;
    idx = j;
  }
  const len = (a: number, b: number): number => cpLength(sub.slice(a, b));
  const ranges: Array<[number, number]> = [];
  let curS = 0;
  let curE = 0;
  let curLen = 0;
  const flush = (): void => {
    if (curE > curS) ranges.push([curS, curE]);
    curS = curE;
    curLen = 0;
  };
  const addAtom = (a: number, b: number, atomLen: number): void => {
    if (curLen + atomLen > MAX_CHUNK_CHARS) flush();
    if (curLen === 0) curS = a;
    curE = b;
    curLen += atomLen;
  };
  for (const [ua, ub] of units) {
    const ul = len(ua, ub);
    if (ul <= MAX_CHUNK_CHARS) {
      addAtom(ua, ub, ul);
      continue;
    }
    // 单元过大:先收尾,再按行
    flush();
    curS = curE = ua;
    for (const l of lines) {
      if (l.start < ua || l.end > ub) continue;
      const ll = len(l.start, l.end);
      if (ll <= MAX_CHUNK_CHARS) addAtom(l.start, l.end, ll);
      else {
        flush();
        // code point 硬切
        let p = l.start;
        while (p < l.end) {
          let q = p;
          let n = 0;
          while (q < l.end && n < MAX_CHUNK_CHARS) {
            const c = sub.charCodeAt(q);
            q += c >= 0xd800 && c <= 0xdbff && q + 1 < l.end ? 2 : 1;
            n++;
          }
          curS = p;
          curE = q;
          curLen = n;
          flush();
          p = q;
        }
        curS = curE = l.end;
      }
    }
    flush();
  }
  flush();
  return ranges.map(([a, b]) => [start + a, start + b]);
}
