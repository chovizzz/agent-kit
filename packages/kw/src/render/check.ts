import { KwError } from '../ports/errors.js';

export type PageScan = { anchors: string[]; links: Array<{ target: string; anchor?: string }> };

const FENCE = /^ {0,3}(`{3,})\s*$/;

/** 重新解析最终页面文本:围栏代码块内的内容不算锚点也不算链接(引文只在围栏里,是数据)。 */
export function scanPage(text: string): PageScan {
  const anchors: string[] = [];
  const links: PageScan['links'] = [];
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
    for (const l of line.matchAll(/\[(?:[^\]\\]|\\.)*\]\(([^)\s]*)\)/g)) {
      const raw = l[1] as string;
      const i = raw.indexOf('#');
      links.push(i < 0 ? { target: raw } : { target: raw.slice(0, i), anchor: raw.slice(i + 1) });
    }
  }
  return { anchors, links };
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
