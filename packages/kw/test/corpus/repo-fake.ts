/**
 * 内存对象库假件:按真实对象格式(SHA-1 对象号、树对象二进制布局)构造提交 / 树 / blob。
 * 假件遵守端口契约(`GitObjects`):超过 maxBytes 抛 too_large、对象不存在抛 missing;
 * 另提供「说谎」开关(返回哈希不符的字节),用来证明调用方没有信任端口。
 */
import { createHash } from 'node:crypto';
import { GitObjectError } from '../../src/corpus/git-port.js';
import type { GitObjects, GitObjectType } from '../../src/corpus/git-port.js';
import { KW5_WHITELIST_V1 } from '../../src/corpus/whitelist.js';

/** 提交里的作者标识(运行时拼装,避免字面邮箱形状)。 */
const WHO = ['t', 'example.invalid'].join('@');

export type FakeEntry = {
  path: string;
  /** 缺省 100644;120000 = 符号链接(内容为目标);160000 = 子模块(oid 用 `gitlinkOid`);40000 = 目录占位(不常用)。 */
  mode?: string;
  content?: string | Uint8Array;
  gitlinkOid?: string;
};

export const sha1 = (type: string, b: Uint8Array): string =>
  createHash('sha1').update(`${type} ${b.length}\0`).update(b).digest('hex');
const enc = (s: string | Uint8Array): Uint8Array =>
  typeof s === 'string' ? new TextEncoder().encode(s) : s;

type Node = { files: Array<{ name: string; mode: string; oid: string }>; dirs: Map<string, Node> };

export type FakeRepo = {
  commit: string;
  git: GitObjects;
  /** 每次 readObject 的 (type, oid) 记录。 */
  reads: Array<{ type: GitObjectType; oid: string; max: number }>;
  objects: Map<string, { type: GitObjectType; bytes: Uint8Array }>;
  /** 路径 -> blob 对象号(仅 blob / 符号链接条目)。 */
  oidOf: Map<string, string>;
  /** 让某个对象号返回另一份字节(哈希不符)。 */
  lie(oid: string, bytes: Uint8Array): void;
  /** 让某个对象号读取时抛 GitObjectError。 */
  fail(oid: string, kind: 'missing' | 'too_large' | 'failed'): void;
};

export const standardContent = (path: string): string =>
  `# ${path}\n\n这是公开仓库里的文档 ${path},仅用于测试。\n`;

export const standardEntries = (): FakeEntry[] =>
  KW5_WHITELIST_V1.map((p) => ({ path: p, content: standardContent(p) }));

function treeBytes(n: Node, put: (type: GitObjectType, b: Uint8Array) => string): Uint8Array {
  type Item = { name: string; mode: string; oid: string };
  const items: Item[] = [...n.files];
  for (const [name, child] of n.dirs) items.push({ name, mode: '40000', oid: build(child, put) });
  items.sort((a, b) => {
    const ka = a.mode === '40000' ? a.name + '/' : a.name;
    const kb = b.mode === '40000' ? b.name + '/' : b.name;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  const parts: Uint8Array[] = [];
  for (const it of items) {
    parts.push(enc(`${it.mode} ${it.name}\0`), Uint8Array.from(Buffer.from(it.oid, 'hex')));
  }
  return Buffer.concat(parts);
}
function build(n: Node, put: (type: GitObjectType, b: Uint8Array) => string): string {
  return put('tree', treeBytes(n, put));
}

/** 用平铺条目建一个仓库(允许重复路径,用来构造歧义树)。 */
export function buildRepo(entries: readonly FakeEntry[]): FakeRepo {
  const objects = new Map<string, { type: GitObjectType; bytes: Uint8Array }>();
  const put = (type: GitObjectType, bytes: Uint8Array): string => {
    const oid = sha1(type, bytes);
    objects.set(oid, { type, bytes });
    return oid;
  };
  const root: Node = { files: [], dirs: new Map() };
  const oidOf = new Map<string, string>();
  for (const e of entries) {
    const comps = e.path.split('/');
    const name = comps.pop() as string;
    let cur = root;
    for (const c of comps) {
      let nx = cur.dirs.get(c);
      if (nx === undefined) {
        nx = { files: [], dirs: new Map() };
        cur.dirs.set(c, nx);
      }
      cur = nx;
    }
    const mode = e.mode ?? '100644';
    const oid =
      mode === '160000'
        ? (e.gitlinkOid ?? 'c'.repeat(40))
        : put('blob', enc(e.content ?? `x ${e.path}\n`));
    if (mode !== '160000') oidOf.set(e.path, oid);
    cur.files.push({ name, mode, oid });
  }
  const treeOid = build(root, put);
  const commit = put(
    'commit',
    enc(`tree ${treeOid}\nauthor t <${WHO}> 0 +0000\ncommitter t <${WHO}> 0 +0000\n\nm\n`),
  );
  const lies = new Map<string, Uint8Array>();
  const fails = new Map<string, 'missing' | 'too_large' | 'failed'>();
  const reads: FakeRepo['reads'] = [];
  const git: GitObjects = {
    readObject(type, oid, maxBytes) {
      reads.push({ type, oid, max: maxBytes });
      const f = fails.get(oid);
      if (f !== undefined) return Promise.reject(new GitObjectError(f));
      const o = objects.get(oid);
      if (o === undefined || o.type !== type) return Promise.reject(new GitObjectError('missing'));
      const bytes = lies.get(oid) ?? o.bytes;
      if (bytes.length > maxBytes) return Promise.reject(new GitObjectError('too_large'));
      return Promise.resolve(bytes.slice());
    },
  };
  return {
    commit,
    git,
    reads,
    objects,
    oidOf,
    lie: (oid, bytes) => void lies.set(oid, bytes),
    fail: (oid, kind) => void fails.set(oid, kind),
  };
}
