/**
 * tarball 摘要绑定(W0-44 G6)的纯函数:发布前把「检查过的那个文件」与「登记的摘要」按 sha256 绑在一起。
 * 永不抛异常;期望值缺失 / 格式不对 / 字节读不到 / 不等,一律 `REL_DIGEST_MISMATCH`(fail-closed)。
 * 保证的边界:Pack 之后、Publish 之前复核同一路径的字节;不声称消除复核与 `npm publish` 打开文件之间的窗口。
 */
import { createHash } from 'node:crypto';

/** 64 位小写十六进制 */
export function isSha256Hex(s) {
  return typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
}

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** @returns {string[]} 空 = 相等;否则恰一条 `REL_DIGEST_MISMATCH: …` */
export function digestViolations(expected, bytes) {
  if (!isSha256Hex(expected)) {
    return ['REL_DIGEST_MISMATCH: 期望摘要缺失或不是 64 位小写十六进制(未提供 = 拒)'];
  }
  if (!(bytes instanceof Uint8Array)) {
    return ['REL_DIGEST_MISMATCH: 读不到待核对的 tarball 字节'];
  }
  const actual = sha256Hex(bytes);
  if (actual !== expected) {
    return [
      `REL_DIGEST_MISMATCH: tarball 摘要 ${actual} 与登记的 ${expected} 不一致(检查与发布不是同一个文件)`,
    ];
  }
  return [];
}
