import { isProxy } from 'node:util/types';
import { FsExistsError, FsNotFoundError } from '../ports/fs.js';
import { DirTooLargeError } from '../ports/leak-fs.js';

/**
 * 端口抛出的值的类别判别,**不触发任何调用方可覆盖的陷阱**:`instanceof` 会对 Proxy(或原型链上含 Proxy 的对象)
 * 调用 `getPrototypeOf` 陷阱,所以这里手工沿原型链走,每一步先用 `isProxy`(不触发陷阱)排除 Proxy,
 * 再用 `Object.getPrototypeOf`(对非 Proxy 的普通对象不执行用户代码)取下一级。
 * 遇到 Proxy 一律当作「不认识」(调用方按各自的兜底 reason 分类),从不读取它的任何成员。
 */
// MUTATION-ANCHOR: M-LEAK-NO-TRAP(捕获路径的类别判别不得对 Proxy 触发陷阱;改回 instanceof 即触发)
function inChain(e: unknown, proto: object): boolean {
  if (typeof e !== 'object' || e === null) return false;
  if (isProxy(e)) return false;
  let o: object | null = Object.getPrototypeOf(e) as object | null;
  for (let n = 0; o !== null && n < 128; n++) {
    if (isProxy(o)) return false;
    if (o === proto) return true;
    o = Object.getPrototypeOf(o) as object | null;
  }
  return false;
}

export const isFsNotFound = (e: unknown): boolean => inChain(e, FsNotFoundError.prototype);
export const isDirTooLarge = (e: unknown): boolean => inChain(e, DirTooLargeError.prototype);
export const isFsExists = (e: unknown): boolean => inChain(e, FsExistsError.prototype);
