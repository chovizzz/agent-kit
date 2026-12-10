import { KwError } from '../ports/errors.js';

export type PageScan = {
  anchors: string[];
  links: Array<{ target: string; anchor?: string }>;
  /** 无法按链接语法解析的 `](` 个数(非 0 = 拒绝发布:不能让看不懂的链接绕过核对)。 */
  unparsable: number;
};

const FENCE = /^ {0,3}(`{3,})\s*$/;

const LINK_START = /\[(?:[^\]\\]|\\.)*\]\(/g;
const isWs = (c: string | undefined): boolean => c === ' ' || c === '\t';

/**
 * 解析 `](` 之后的 `dest [title] )`;成功返回目标原文与结束下标,失败 null。
 * dest = `<...>` 或不含空白 / `)` 的连续字符;title = `"..."` / `'...'` / `(...)`,与 dest 之间须有空白。
 */
function parseDest(line: string, from: number): { raw: string; end: number } | null {
  let i = from;
  while (isWs(line[i])) i++;
  let raw: string;
  if (line[i] === '<') {
    const j = line.indexOf('>', i);
    if (j < 0) return null;
    raw = line.slice(i + 1, j);
    i = j + 1;
  } else {
    let j = i;
    while (j < line.length && !/[\s)]/.test(line[j] as string)) j++;
    raw = line.slice(i, j);
    i = j;
  }
  const gap = i;
  while (isWs(line[i])) i++;
  if (line[i] === ')') return { raw, end: i + 1 };
  if (i === gap) return null; // 标题必须与目标隔开
  const open = line[i];
  const close = open === '(' ? ')' : open;
  if (open !== '"' && open !== "'" && open !== '(') return null;
  let j = i + 1;
  for (; j < line.length && line[j] !== close; j++) if (line[j] === '\\') j++;
  if (j >= line.length) return null;
  i = j + 1;
  while (isWs(line[i])) i++;
  return line[i] === ')' ? { raw, end: i + 1 } : null;
}

/** 收集一行里的全部内联链接,返回「已解析链接抹成空格」之后的行(剩下的 `](` 都是看不懂的)。 */
function scanLinks(line: string, out: PageScan['links']): string {
  let masked = line;
  for (const m of line.matchAll(LINK_START)) {
    const start = m.index as number;
    const r = parseDest(line, start + m[0].length);
    if (r === null) continue;
    const i = r.raw.indexOf('#');
    out.push(i < 0 ? { target: r.raw } : { target: r.raw.slice(0, i), anchor: r.raw.slice(i + 1) });
    masked = masked.slice(0, start) + ' '.repeat(r.end - start) + masked.slice(r.end);
  }
  return masked;
}

/** 重新解析最终页面文本:围栏代码块内的内容不算锚点也不算链接(引文只在围栏里,是数据)。 */
export function scanPage(text: string): PageScan {
  const anchors: string[] = [];
  const links: PageScan['links'] = [];
  let unparsable = 0;
  let open = 0;
  for (const line of text.split('\n')) {
    const m = FENCE.exec(line);
    if (open > 0) {
      if (m && (m[1] as string).length >= open) open = 0;
      continue;
    }
    if (m) {
      open = (m[1] as string).length;
      continue;
    }
    for (const a of line.matchAll(/<a id="([^"]+)"><\/a>/g)) anchors.push(a[1] as string);
    const masked = scanLinks(line, links);
    unparsable += (masked.match(/\]\(/g) ?? []).length;
  }
  return { anchors, links, unparsable };
}

function resolve(fromPage: string, target: string): string {
  const parts = fromPage.split('/').slice(0, -1);
  for (const seg of target.split('/')) {
    if (seg === '..') parts.pop();
    else if (seg !== '.' && seg !== '') parts.push(seg);
  }
  return parts.join('/');
}

/**
 * 链接核对 L2(§10.3):对**最终页面文本**重新解析;每个内部链接的目标页面存在、锚点存在于目标页;
 * 锚点在全发布内唯一。不符 -> E_RENDER_DANGLING_LINK(退出码 5)。
 * 变异锚点 M-RENDER-LINKS(1b 新增)落在本函数:变异后不再核对。
 */
export function checkLinks(pages: ReadonlyMap<string, string>): void {
  // MUTATION-ANCHOR: M-RENDER-LINKS
  const scans = new Map<string, PageScan>();
  const seen = new Map<string, string>();
  for (const [path, text] of pages) {
    if (!path.endsWith('.md')) continue;
    const s = scanPage(text);
    scans.set(path, s);
    for (const a of s.anchors) {
      const prior = seen.get(a);
      if (prior !== undefined)
        throw new KwError('E_RENDER_DANGLING_LINK', { reason: 'duplicate_anchor', page: path });
      seen.set(a, path);
    }
  }
  for (const [path, s] of scans) {
    if (s.unparsable > 0)
      throw new KwError('E_RENDER_DANGLING_LINK', { reason: 'unparsable_link', page: path });
    for (const l of s.links) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(l.target)) continue; // 外部(本块页面不生成)
      const to = l.target === '' ? path : resolve(path, l.target);
      const t = scans.get(to);
      if (!t) throw new KwError('E_RENDER_DANGLING_LINK', { reason: 'missing_page', page: path });
      if (l.anchor !== undefined && !t.anchors.includes(l.anchor))
        throw new KwError('E_RENDER_DANGLING_LINK', { reason: 'missing_anchor', page: path });
    }
  }
}
