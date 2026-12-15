/** 64 位小写十六进制 */
export function isSha256Hex(s: unknown): boolean;
export function sha256Hex(bytes: Uint8Array): string;
/** 期望摘要缺失 / 格式不对 / 字节读不到 / 不等 → 一条 `REL_DIGEST_MISMATCH: …`;相等 → 空数组。永不抛异常 */
export function digestViolations(expected: unknown, bytes: unknown): string[];
