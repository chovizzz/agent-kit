import { createHash } from 'node:crypto';

export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json | undefined };

/**
 * 规范 JSON(CONTRACT §0):键按 UTF-16 码元序排序、无多余空白。
 * 对象里值为 `undefined` 的成员被省略(与 JSON.stringify 一致);数组里的 `undefined` 序列化为 `null`;
 * 非有限数字 / 函数 / symbol / bigint 抛 TypeError。数字按 JSON.stringify 输出。
 */
export function canonicalJson(v: unknown): string {
  if (v === null) return 'null';
  switch (typeof v) {
    case 'boolean':
      return v ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(v)) throw new TypeError('canonicalJson: non-finite number');
      return JSON.stringify(v);
    case 'string':
      return JSON.stringify(v);
    case 'object': {
      if (Array.isArray(v)) {
        return '[' + v.map((x) => canonicalJson(x === undefined ? null : x)).join(',') + ']';
      }
      const o = v as Record<string, unknown>;
      const keys = Object.keys(o)
        .filter((k) => o[k] !== undefined)
        .sort();
      return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(o[k])).join(',') + '}';
    }
    default:
      throw new TypeError(`canonicalJson: unsupported type ${typeof v}`);
  }
}

export function sha256Canonical(v: unknown): string {
  return sha256Hex(canonicalJson(v));
}

const enc = new TextEncoder();
export function utf8(s: string): Uint8Array {
  return enc.encode(s);
}

/**
 * 字符串经规范 JSON 序列化后的内容字节数(UTF-8,含转义,不含两侧引号)。
 * 控制字符展开为 `\u00XX`(6 字节)、`"` `\` 为 2 字节:判定请求 / 整理摘要的字段上限按它计量(KW1h #9)。
 */
export function jsonBytes(s: string): number {
  return enc.encode(JSON.stringify(s)).length - 2;
}

/** 严格 UTF-8 解码(保留 BOM 为 U+FEFF);非法序列抛 TypeError。 */
const strictDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export function decodeStrict(bytes: Uint8Array): string {
  return strictDecoder.decode(bytes);
}

/** code point 数(Unicode 标量值个数)。 */
export function cpLength(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
    }
    n++;
  }
  return n;
}
