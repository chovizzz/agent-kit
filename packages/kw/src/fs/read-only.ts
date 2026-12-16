/**
 * 红提交骨架(S5.3b-1):类型正确、行为未实现。实现见绿提交。
 */
import type { FsPort } from '../ports/fs.js';

export type ReadOnlyFs = Pick<
  FsPort,
  'lstat' | 'realpath' | 'opendir' | 'open' | 'fstat' | 'read' | 'close'
>;

export function readOnlyFsOf(_base: ReadOnlyFs): ReadOnlyFs {
  throw new Error('not_implemented');
}

export function fsPortOfReadOnly(_ro: ReadOnlyFs): FsPort {
  throw new Error('not_implemented');
}
