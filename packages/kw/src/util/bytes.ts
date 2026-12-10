/**
 * 追加式文件(账本 / journal)的字节层切分(KW1h #5)。
 * 偏移与撕裂尾部一律按**原始字节**计算,不经解码 / 重编码:BOM、尾部落在多字节字符中间都不会让偏移漂移。
 */
export type SplitBytes = {
  /** 最后一个 0x0A(含)之前的字节;无换行则空。 */
  complete: Uint8Array;
  /** 最后一个 0x0A 之后的字节(撕裂尾部,可能是半个 UTF-8 字符)。 */
  tail: Uint8Array;
};

export function splitComplete(bytes: Uint8Array): SplitBytes {
  const cut = bytes.lastIndexOf(0x0a);
  return { complete: bytes.subarray(0, cut + 1), tail: bytes.subarray(cut + 1) };
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
