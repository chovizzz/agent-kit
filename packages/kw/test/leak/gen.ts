/**
 * 变体生成器(测试侧,**独立于产品代码**:不 import `src/leakscan/`):把一个词写成各种合法的编码形态,供「植入必被报出」使用。
 */
export type VariantName = 'raw' | 'json' | 'pct' | 'b64' | 'b64url' | 'hex';
export const VARIANTS: readonly VariantName[] = ['raw', 'json', 'pct', 'b64', 'b64url', 'hex'];

export type Rnd = () => number;
/** 由整数种子得到确定的伪随机序列(mulberry32)。 */
export function rndOf(seed: number): Rnd {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(r: Rnd, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
/** 只改 ASCII 字母的大小写(与「ASCII 不分大小写」同口径;非 ASCII 字符不动)。 */
const flipCase = (r: Rnd, s: string): string =>
  s.replace(/[A-Za-z]/g, (c) => (r() < 0.5 ? c.toUpperCase() : c.toLowerCase()));
const hexCase = (r: Rnd, s: string): string =>
  Array.from(s, (c) => (r() < 0.5 ? c.toUpperCase() : c.toLowerCase())).join('');
const h2 = (n: number): string => n.toString(16).padStart(2, '0');
const h4 = (n: number): string => n.toString(16).padStart(4, '0');

function jsonForm(r: Rnd, ch: string): string {
  const cp = ch.codePointAt(0) as number;
  const short: Record<number, string> = {
    34: '\\"',
    92: '\\\\',
    8: '\\b',
    12: '\\f',
    10: '\\n',
    13: '\\r',
    9: '\\t',
  };
  const forms: string[] = [];
  if (!(cp === 34 || cp === 92 || cp < 32)) forms.push(ch);
  if (cp === 47) forms.push('\\/');
  if (short[cp] !== undefined) forms.push(short[cp] as string);
  if (cp < 0x10000) forms.push('\\u' + hexCase(r, h4(cp)));
  else {
    const v = cp - 0x10000;
    forms.push(
      '\\u' + hexCase(r, h4(0xd800 + (v >> 10))) + '\\u' + hexCase(r, h4(0xdc00 + (v & 1023))),
    );
  }
  return pick(r, forms);
}

function pctForm(r: Rnd, ch: string): string {
  return Array.from(Buffer.from(ch, 'utf8'), (b) => {
    // 非 ASCII 字节的「原样」是单个原始字节,这里只给转义写法(原样由 raw 变体覆盖)
    const forms = ['%' + hexCase(r, h2(b))];
    if (b < 128) forms.push(String.fromCharCode(b));
    if (b === 32) forms.push('+');
    return pick(r, forms);
  }).join('');
}

/** 植入用字节:`fold` 为真时(域名 / origin / 样本词)raw / json / pct 随机改大小写。 */
export function plant(word: string, variant: VariantName, r: Rnd, fold: boolean): Buffer {
  const w =
    fold && (variant === 'raw' || variant === 'json' || variant === 'pct')
      ? flipCase(r, word)
      : word;
  switch (variant) {
    case 'raw':
      return Buffer.from(w, 'utf8');
    case 'json':
      return Buffer.from(Array.from(w, (c) => jsonForm(r, c)).join(''), 'utf8');
    case 'pct':
      return Buffer.from(Array.from(w, (c) => pctForm(r, c)).join(''), 'latin1');
    case 'b64':
    case 'b64url': {
      const pre = Buffer.from(
        Array.from({ length: Math.floor(r() * 3) }, () => Math.floor(r() * 256)),
      );
      const post = Buffer.from(
        Array.from({ length: Math.floor(r() * 3) }, () => Math.floor(r() * 256)),
      );
      return Buffer.from(
        Buffer.concat([pre, Buffer.from(word, 'utf8'), post]).toString(
          variant === 'b64' ? 'base64' : 'base64url',
        ),
      );
    }
    case 'hex':
      return Buffer.from(hexCase(r, Buffer.from(word, 'utf8').toString('hex')));
  }
}
