import { sha256Hex } from '../util/hash.js';

/** 输出转义(§10.3):`| \ ` < > [ ] ( ) * _ #` 前加反斜杠,换行换成空格并以 ⏎ 标记(原值在 facts.json)。 */
export function esc(s: string): string {
  return s.replace(/\r\n|\r|\n/g, ' ⏎ ').replace(/[|\\`<>[\]()*_#]/g, (c) => `\\${c}`);
}

/** 围栏反引号数 = 引文中最长反引号序列 + 1,且 ≥ 3。 */
export function fenceOf(text: string): string {
  let longest = 0;
  for (const m of text.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  return '`'.repeat(Math.max(3, longest + 1));
}

/** 代码块:引文只出现在围栏块内,作为数据呈现。 */
export function fenced(text: string): string {
  const f = fenceOf(text);
  return `${f}\n${text}\n${f}`;
}

/** slugify:NFKC 小写,非 [a-z0-9] 一律换 `-`,折叠、去首尾 `-`,≤ 48 字符,空则 `x`。 */
export function slugify(s: string): string {
  const t = s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  return t === '' ? 'x' : t;
}

/** slug = slugify(entity_key_norm) + '-' + sha256(entity_type\0entity_key_norm) 的前 n 位。 */
export function slugOf(entityType: string, entityKeyNorm: string, hexLen = 8): string {
  return `${slugify(entityKeyNorm)}-${sha256Hex(`${entityType}\0${entityKeyNorm}`).slice(0, hexLen)}`;
}

/** 从页面 `from` 到页面 `to` 的相对路径(POSIX)。 */
export function relPath(from: string, to: string): string {
  const f = from.split('/').slice(0, -1);
  const t = to.split('/');
  let i = 0;
  while (i < f.length && i < t.length - 1 && f[i] === t[i]) i++;
  return [...Array(f.length - i).fill('..'), ...t.slice(i)].join('/');
}

export function utf8Len(s: string): number {
  return new TextEncoder().encode(s).length;
}

/** 链接构造器:链接只由它生成(§10.3)。target 是 `to` 页面路径;文本经转义。 */
export function link(fromPage: string, text: string, toPage: string, anchor?: string): string {
  return `[${esc(text)}](${relPath(fromPage, toPage)}${anchor !== undefined ? `#${anchor}` : ''})`;
}
