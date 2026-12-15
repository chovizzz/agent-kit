/**
 * 对象库读取端口(CONTRACT §19.13):窄到只有「按类型与对象号取原始字节」。
 * 导出模块只拿这个端口与输出侧 FsPort,拿不到仓库路径、工作树或索引;
 * 端口返回的字节**不被信任**:调用方必须用 `gitOid` 复核(提交 / 树 / blob 各自的 SHA-1 对象号)。
 */
export type GitObjectType = 'commit' | 'tree' | 'blob';

export type GitObjectErrorKind = 'missing' | 'too_large' | 'failed';

/** 端口的失败语义:对象不存在 / 超过 `maxBytes` / 其它失败(退出码非 0、超时、无法启动)。不携带原始输出。 */
export class GitObjectError extends Error {
  constructor(readonly kind: GitObjectErrorKind) {
    super(`object ${kind}`);
    this.name = 'GitObjectError';
  }
}

export interface GitObjects {
  /** 读一个对象的原始字节(不含 `<type> <len>\0` 头);读取量超过 `maxBytes` 必须抛 `GitObjectError('too_large')`,不得先全量缓冲再检查。 */
  readObject(type: GitObjectType, oid: string, maxBytes: number): Promise<Uint8Array>;
}
