import { createHash } from 'node:crypto';
import type { GitObjectType } from './git-port.js';

/** 对象号(SHA-1 对象格式):`sha1("<type> <len>\0" + bytes)` 的小写 hex。 */
export function gitOid(type: GitObjectType, bytes: Uint8Array): string {
  const h = createHash('sha1');
  h.update(`${type} ${bytes.length}\0`);
  h.update(bytes);
  return h.digest('hex');
}
