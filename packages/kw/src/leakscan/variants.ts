import type { WordClass } from './types.js';

/**
 * 词 -> 变体表达式(CONTRACT §19.17「词与变体语义表」)。纯函数,不碰端口。
 * 表达式是小型的「字节串 / 序列 / 选择」树:选择点(百分号转义 vs 原样、JSON 的多种写法、十六进制数字大小写)
 * 在匹配自动机里以分支 + 汇合表达,**不枚举组合**。
 */
export type Expr =
  | { readonly t: 'lit'; readonly b: readonly number[] }
  | { readonly t: 'seq'; readonly items: readonly Expr[] }
  | { readonly t: 'alt'; readonly opts: readonly Expr[] };

export type PatternSpec = {
  readonly rule_id: string;
  /** true:匹配时输入按 ASCII 折叠为小写(模式本身已是小写);false:区分大小写。 */
  readonly fold: boolean;
  readonly expr: Expr;
};

const lit = (b: readonly number[]): Expr => ({ t: 'lit', b });
const seq = (items: readonly Expr[]): Expr => ({ t: 'seq', items });
const keyOf = (e: Expr): string => JSON.stringify(e);
const alt = (opts: readonly Expr[]): Expr => {
  const seen = new Set<string>();
  const out: Expr[] = [];
  for (const o of opts) {
    const k = keyOf(o);
    if (!seen.has(k)) {
      seen.add(k);
      out.push(o);
    }
  }
  return out.length === 1 ? (out[0] as Expr) : { t: 'alt', opts: out };
};

const HEX = '0123456789abcdef';
const code = (s: string): number[] => Array.from(s, (c) => c.charCodeAt(0));

/** 一个十六进制数字:字母位在 both 时大小写均认,否则只认小写。 */
function hexDigit(n: number, both: boolean): Expr {
  const c = HEX.charAt(n);
  const lower = lit(code(c));
  return both && n >= 10 ? alt([lower, lit(code(c.toUpperCase()))]) : lower;
}
const hexByte = (b: number, both: boolean): Expr =>
  seq([hexDigit(b >> 4, both), hexDigit(b & 15, both)]);

export function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}
const utf8 = (s: string): Buffer => Buffer.from(s, 'utf8');

function uEsc(v: number, both: boolean): Expr {
  return seq([
    lit([0x5c, 0x75]),
    hexDigit((v >> 12) & 15, both),
    hexDigit((v >> 8) & 15, both),
    hexDigit((v >> 4) & 15, both),
    hexDigit(v & 15, both),
  ]);
}

const isAsciiLetter = (c: number): boolean => (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);

const SHORT_ESC: Readonly<Record<number, number>> = {
  0x22: 0x22,
  0x5c: 0x5c,
  0x08: 0x62,
  0x0c: 0x66,
  0x0a: 0x6e,
  0x0d: 0x72,
  0x09: 0x74,
};

/** JSON 字符串内的写法:原样 UTF-8(`"` `\` 与控制符除外)、短转义、`\/`、`\uXXXX`(任意字符,大小写均认;非 BMP 为代理对)。 */
function jsonCp(cp: number, both: boolean, foldAscii: boolean): Expr {
  const opts: Expr[] = [];
  const ch = String.fromCodePoint(cp);
  if (!(cp === 0x22 || cp === 0x5c || cp < 0x20)) opts.push(lit([...utf8(ch)]));
  if (cp === 0x2f) opts.push(lit([0x5c, 0x2f]));
  const sh = SHORT_ESC[cp];
  if (sh !== undefined) opts.push(lit([0x5c, sh]));
  if (cp < 0x10000) {
    opts.push(uEsc(cp, both));
    // 折叠类:ASCII 字母的转义写法对另一种大小写同样认(`\u0041` 与 `\u0061` 都是同一个词的写法)
    if (foldAscii && isAsciiLetter(cp)) opts.push(uEsc(cp ^ 0x20, both));
  } else {
    const v = cp - 0x10000;
    opts.push(seq([uEsc(0xd800 + (v >> 10), both), uEsc(0xdc00 + (v & 0x3ff), both)]));
  }
  return alt(opts);
}
export function jsonExpr(text: string, both: boolean, foldAscii = false): Expr {
  return seq(Array.from(text, (c) => jsonCp(c.codePointAt(0) as number, both, foldAscii)));
}

/** 百分号编码:逐字节「原样」或「%XX(十六进制大小写均认)」二选一;空格另认 `+`。 */
export function pctExpr(text: string, both: boolean, foldAscii = false): Expr {
  return seq(
    [...utf8(text)].map((b) => {
      const opts: Expr[] = [lit([b]), seq([lit([0x25]), hexByte(b, both)])];
      if (foldAscii && isAsciiLetter(b)) opts.push(seq([lit([0x25]), hexByte(b ^ 0x20, both)]));
      if (b === 0x20) opts.push(lit([0x2b]));
      return alt(opts);
    }),
  );
}

export function hexExpr(bytes: Uint8Array): Expr {
  return seq([...bytes].map((b) => hexByte(b, true)));
}

/** 稳定内核最短长度:短于它的内核不生成,计入 `variants_skipped`。 */
export const MIN_B64_KERNEL = 8;

/**
 * base64 / base64url 三种对齐的稳定内核:前置 k(0,1,2)个字节后编码,去掉受前后相邻字节影响的首尾字符。
 * 内核 < MIN_B64_KERNEL 字符 -> 不生成并计数。
 */
export function b64Kernels(
  bytes: Uint8Array,
  url: boolean,
): { kernels: string[]; skipped: number } {
  const kernels: string[] = [];
  let skipped = 0;
  for (const k of [0, 1, 2]) {
    const padded = Buffer.concat([Buffer.alloc(k), bytes]);
    const enc = padded.toString(url ? 'base64url' : 'base64');
    // MUTATION-ANCHOR: M-LEAK-B64-ALIGN(三种对齐的稳定内核边界)
    const start = Math.ceil((8 * k) / 6);
    const end = Math.floor((8 * (k + bytes.length)) / 6);
    const kern = enc.slice(start, end);
    if (kern.length < MIN_B64_KERNEL) skipped++;
    else kernels.push(kern);
  }
  return { kernels, skipped };
}

function encodedVariants(
  bytes: Buffer,
  id: (v: string) => string,
): { specs: PatternSpec[]; skipped: number } {
  const specs: PatternSpec[] = [];
  let skipped = 0;
  for (const [name, url] of [
    ['b64', false],
    ['b64url', true],
  ] as const) {
    const r = b64Kernels(bytes, url);
    skipped += r.skipped;
    for (const k of r.kernels) specs.push({ rule_id: id(name), fold: false, expr: lit(code(k)) });
  }
  specs.push({ rule_id: id('hex'), fold: false, expr: hexExpr(bytes) });
  return { specs, skipped };
}

export function variantsFor(
  cls: WordClass,
  text: string,
): { specs: PatternSpec[]; skipped: number } {
  const rid = (v: string): string => `word:${cls}:${v}`;
  if (cls === 'synthetic_marker') {
    return {
      specs: [{ rule_id: rid('raw'), fold: false, expr: lit([...utf8(text)]) }],
      skipped: 0,
    };
  }
  if (cls === 'secret') {
    const bytes = utf8(text);
    const enc = encodedVariants(bytes, rid);
    return {
      specs: [
        { rule_id: rid('raw'), fold: false, expr: lit([...bytes]) },
        { rule_id: rid('json'), fold: false, expr: jsonExpr(text, true) },
        { rule_id: rid('pct'), fold: false, expr: pctExpr(text, true) },
        ...enc.specs,
      ],
      skipped: enc.skipped,
    };
  }
  // 域名 / origin / 样本词:源词折叠为小写,raw / json / pct 对输入折叠匹配;b64 / hex 区分大小写
  // MUTATION-ANCHOR: M-LEAK-FOLD-NOT-B64(折叠只作用于 raw / json / pct;b64 / hex 区分大小写)
  const lower = asciiLower(text);
  const specs: PatternSpec[] = [
    { rule_id: rid('raw'), fold: true, expr: lit([...utf8(lower)]) },
    { rule_id: rid('json'), fold: true, expr: jsonExpr(lower, false, true) },
    { rule_id: rid('pct'), fold: true, expr: pctExpr(lower, false, true) },
  ];
  let skipped = 0;
  const forms = cls === 'endpoint_host' || lower === text ? [lower] : [text, lower];
  for (const f of forms) {
    const enc = encodedVariants(utf8(f), rid);
    specs.push(...enc.specs);
    skipped += enc.skipped;
  }
  return { specs, skipped };
}
