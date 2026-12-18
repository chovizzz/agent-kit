import { createHash } from 'node:crypto';
import type { StatLite } from '../ports/fs.js';
import { leakFail } from './types.js';

/**
 * 面条目的类型、名字校验、比较器与根摘要口径(扫描遍历与独立枚举**只共享这里**,不共享遍历代码)。
 * 路径以字节(Buffer)表示;条目 = {rel_bytes, kind, dev, ino, mode, nlink, size, mtimeNs, link_target_bytes, content_sha256}。
 */
export type EntryKind = 'file' | 'dir' | 'symlink';

export type EntryMeta = {
  readonly rel: Buffer;
  readonly kind: EntryKind;
  readonly dev: string;
  readonly ino: string;
  readonly mode: number;
  readonly nlink: number;
  readonly size: number;
  readonly mtimeNs: bigint;
  /** 仅独立枚举在调用方要求时填(工作树见证);不进 `treeDigest` / 扫描清单。 */
  readonly ctimeNs?: bigint;
  readonly link: Buffer | null;
};
/** 扫描遍历产出的条目:另带「扫描实际读到的字节」的摘要(目录为 null)。 */
export type Entry = EntryMeta & { readonly sha: string | null };

export function metaOf(rel: Buffer, kind: EntryKind, st: StatLite, link: Buffer | null): EntryMeta {
  return {
    rel,
    kind,
    dev: st.dev,
    ino: st.ino,
    mode: st.mode,
    nlink: st.nlink ?? 0,
    size: st.size,
    mtimeNs: st.mtimeNs,
    link,
  };
}

/**
 * 条目额度(发现时预占):目录列出名单后**立刻**按名单长度预占(待访问的也算),所以内存里同时持有的「已发现未访问」条目数
 * 永远不超过额度;扫描侧与独立枚举侧各持一个实例,且**跨面累计**(不是每个面重新给满额)。
 */
export class EntryQuota {
  #used = 0;
  constructor(readonly max: number) {}
  get remaining(): number {
    return this.max - this.#used;
  }
  reserve(n: number): void {
    // MUTATION-ANCHOR: M-LEAK-QUOTA-RESERVE(发现时预占条目额度;超额即 limit,不访问后续条目)
    if (!(n <= this.max - this.#used)) throw leakFail('limit');
    this.#used += n;
  }
}

/** 元数据逐项相同(类型 / 身份 / 权限 / 属主 / 链接数 / 大小 / mtime):目录列出前后用它判「列出期间没有变化」。 */
export function sameStat(a: StatLite, b: StatLite): boolean {
  return (
    a.kind === b.kind &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mode === b.mode &&
    a.uid === b.uid &&
    (a.nlink ?? 0) === (b.nlink ?? 0) &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs
  );
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
export const isWellFormed = (s: string): boolean => !LONE_SURROGATE.test(s);

export function kindOf(k: StatLite['kind']): EntryKind {
  if (k === 'file' || k === 'dir' || k === 'symlink') return k;
  throw leakFail('unsupported_kind'); // FIFO / socket / 设备 / 其它:失败,不跳过
}

/** 端口以字符串给名字:不能无损往返 UTF-8(含非 UTF-8 文件名被替换成 U+FFFD)的名字 -> 失败,不跳过。 */
export function checkName(name: string): void {
  if (
    name.length === 0 ||
    name === '.' ||
    name === '..' ||
    name.includes('/') ||
    // MUTATION-ANCHOR: M-LEAK-NAME-ROUNDTRIP(不能无损往返的名字必须失败,不跳过)
    name.includes('\0') ||
    name.includes('�') ||
    !isWellFormed(name)
  )
    throw leakFail('surface_unreadable');
}

/** 一个路径分量能无损往返 UTF-8(无 NUL / U+FFFD / 孤立代理项,非空,不是 `.` `..`)。 */
const losslessComponent = (c: string): boolean =>
  c.length > 0 &&
  c !== '.' &&
  c !== '..' &&
  !c.includes('\0') &&
  !c.includes('\uFFFD') &&
  isWellFormed(c);

/** 绝对规范路径且**每个分量都能无损往返**(端口以字符串给路径,非 UTF-8 的分量会被替换成 U+FFFD):样本路径与其 realpath 同一口径。 */
export const isLosslessPath = (p: unknown): p is string =>
  isCanonicalPath(p) && p.split('/').slice(1).every(losslessComponent);

/** 绝对规范路径:以 `/` 开头、不是根本身、无空分量(`//`、结尾 `/`)、无 `.` `..` 段、无 NUL。扫描根与样本文件路径同一口径。 */
export const isCanonicalPath = (p: unknown): p is string =>
  typeof p === 'string' &&
  p.length > 1 &&
  p.startsWith('/') &&
  !p.includes('\0') &&
  p
    .split('/')
    .slice(1)
    .every((c) => c.length > 0 && c !== '.' && c !== '..');

export const relJoin = (parent: string, name: string): string =>
  parent === '' ? name : `${parent}/${name}`;
export const absJoin = (root: string, rel: string): string =>
  rel === '' ? root : `${root}/${rel}`;

export function sortEntries<T extends EntryMeta>(l: T[]): T[] {
  return l.sort((a, b) => Buffer.compare(a.rel, b.rel));
}

const sameBytes = (a: Buffer | null, b: Buffer | null): boolean =>
  a === null || b === null ? a === b : a.equals(b);

/**
 * 覆盖对账:两份已排序条目逐项比。路径集合或类型不同 -> `coverage_mismatch`;
 * 同一路径上 dev / ino / mode / nlink / size / mtime / 链接目标任一不同 -> `surface_changed`。
 */
export function compareEntries(
  scanned: readonly EntryMeta[],
  enumerated: readonly EntryMeta[],
): void {
  if (scanned.length !== enumerated.length) throw leakFail('coverage_mismatch');
  for (let i = 0; i < scanned.length; i++) {
    const a = scanned[i] as EntryMeta;
    const b = enumerated[i] as EntryMeta;
    if (!a.rel.equals(b.rel) || a.kind !== b.kind) throw leakFail('coverage_mismatch');
    if (
      a.dev !== b.dev ||
      a.ino !== b.ino ||
      a.mode !== b.mode ||
      a.nlink !== b.nlink ||
      a.size !== b.size ||
      a.mtimeNs !== b.mtimeNs ||
      !sameBytes(a.link, b.link)
    )
      throw leakFail('surface_changed');
  }
}

/** 面的根摘要:对按路径字节排序的全部条目(含目录与链接)逐字段做带长度前缀的 sha256。 */
export function treeDigest(entries: readonly Entry[]): string {
  const h = createHash('sha256');
  const put = (b: Buffer | string): void => {
    const x = typeof b === 'string' ? Buffer.from(b, 'utf8') : b;
    const n = Buffer.alloc(8);
    n.writeBigUInt64BE(BigInt(x.length));
    h.update(n);
    h.update(x);
  };
  put('leakscan-tree-v1');
  for (const e of entries) {
    put(e.rel);
    put(e.kind);
    put(e.dev);
    put(e.ino);
    put(String(e.mode));
    put(String(e.nlink));
    put(String(e.size));
    put(e.mtimeNs.toString());
    put(e.link ?? Buffer.alloc(0));
    put(e.sha ?? '');
  }
  return h.digest('hex');
}

/** 可移植内容摘要的输入项:`Entry` 与封存清单项都满足它。 */
export type ContentItem = {
  readonly rel: Buffer;
  readonly kind: EntryKind;
  readonly size: number;
  readonly sha: string | null;
};

/**
 * 可移植内容摘要(S5.5-b):按路径字节排序,对 `{rel, kind, size(目录记 0), sha(目录为空串)}` 做带长度前缀的 sha256,
 * 域分隔串 `leakscan-content-v1`;**不含** dev / ino / mode / nlink / mtime(同一内容在活跃面与快照里摘要相同)。
 * 文件根的 rel 即 basename,目录根的 rel 为空串。扫描与封存共用这一个函数。
 */
export function contentDigest(items: readonly ContentItem[]): string {
  const h = createHash('sha256');
  const put = (b: Buffer | string): void => {
    const x = typeof b === 'string' ? Buffer.from(b, 'utf8') : b;
    const n = Buffer.alloc(8);
    n.writeBigUInt64BE(BigInt(x.length));
    h.update(n);
    h.update(x);
  };
  put('leakscan-content-v1');
  const sorted = [...items].sort((a, b) => Buffer.compare(a.rel, b.rel));
  for (const e of sorted) {
    put(e.rel);
    put(e.kind);
    // MUTATION-ANCHOR: M-SEAL-CONTENT-DIGEST(摘要必须含类型、大小与内容摘要;目录大小记 0、摘要记空串;不含任何设备相关字段)
    put(String(e.kind === 'dir' ? 0 : e.size));
    put(e.kind === 'dir' ? '' : (e.sha ?? ''));
  }
  return h.digest('hex');
}
