import { decodeStrict } from '../util/hash.js';

/** UTF-16 下标 -> UTF-8 字节偏移(含 BOM)。长度 = s.length + 1;代理对的后一单元沿用前一单元的偏移。 */
export function byteTable(s: string): Uint32Array {
  const t = new Uint32Array(s.length + 1);
  let off = 0;
  for (let i = 0; i < s.length; i++) {
    t[i] = off;
    const c = s.charCodeAt(i);
    if (c < 0x80) off += 1;
    else if (c < 0x800) off += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        t[i + 1] = off;
        off += 4;
        i++;
      } else off += 3;
    } else off += 3;
  }
  t[s.length] = off;
  return t;
}

export type Decoded = { text: string; table: Uint32Array };

/** 严格 UTF-8 解码并建表;非法序列抛 TypeError(调用方映射为 file_invalid_utf8)。 */
export function decodeWithTable(bytes: Uint8Array): Decoded {
  const text = decodeStrict(bytes);
  return { text, table: byteTable(text) };
}

/** code point 下标 <-> UTF-16 下标(用于 dec 区间)。 */
export function cpToUnit(s: string, cp: number): number {
  let u = 0;
  for (let k = 0; k < cp && u < s.length; k++) {
    const c = s.charCodeAt(u);
    u += c >= 0xd800 && c <= 0xdbff && u + 1 < s.length ? 2 : 1;
  }
  return u;
}
export function unitToCp(s: string, unit: number): number {
  let cp = 0;
  for (let u = 0; u < unit && u < s.length; ) {
    const c = s.charCodeAt(u);
    u += c >= 0xd800 && c <= 0xdbff && u + 1 < s.length ? 2 : 1;
    cp++;
  }
  return cp;
}
