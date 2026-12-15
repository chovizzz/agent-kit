/**
 * 从固定提交出发、沿**已校验的树对象**解析白名单条目(CONTRACT §19.13):
 * 不读工作树、不读索引、不信任端口的路径归属——每个对象字节都用对象号复核,路径只由「提交 -> 根树 -> 子树」的哈希链给出。
 */
import { KwError } from '../ports/errors.js';
import { decodeStrict } from '../util/hash.js';
import { GitObjectError } from './git-port.js';
import type { GitObjects, GitObjectType } from './git-port.js';
import { gitOid } from './oid.js';
import { KW5_WHITELIST_V1 } from './whitelist.js';

export type TreeEntry = { mode: string; name: string; oid: string };
export type ResolvedFile = { path: string; oid: string };

/** 读取预算(防资源耗尽;超出一律拒,不是截断)。 */
export const MAX_COMMIT_BYTES = 64 * 1024;
export const MAX_TREE_BYTES = 1024 * 1024;
export const MAX_FILE_BYTES = 256 * 1024;
export const MAX_TOTAL_BYTES = 2 * 1024 * 1024;

const gate = (reason: string): KwError => new KwError('E_REAL_CORPUS_GATE', { reason });
const HEX40 = /^[0-9a-f]{40}$/;

/** 取对象并**复核对象号**:端口返回的字节不被信任。 */
export async function readVerified(
  git: GitObjects,
  type: GitObjectType,
  oid: string,
  max: number,
): Promise<Uint8Array> {
  let bytes: Uint8Array;
  try {
    bytes = await git.readObject(type, oid, max);
  } catch (e) {
    if (e instanceof GitObjectError) throw gate(e.kind === 'too_large' ? 'too_large' : 'object');
    throw e;
  }
  if (bytes.length > max) throw gate('too_large');
  // 复制到本模块独占的缓冲区:校验、落盘、算摘要都用这一份,端口之后复用 / 改写它自己的缓冲区也影响不到
  const own = Uint8Array.from(bytes);
  // MUTATION-ANCHOR: M-RC-EXPORT-OID-VERIFY
  if (gitOid(type, own) !== oid) throw gate('object');
  return own;
}

export function parseCommitTree(bytes: Uint8Array): string {
  // 只看首行:提交说明可能不是 UTF-8,不整体解码
  const head = Buffer.from(bytes.subarray(0, 46)).toString('latin1');
  const m = /^tree ([0-9a-f]{40})\n/.exec(head);
  if (m === null) throw gate('commit_shape');
  return m[1] as string;
}

export function parseTree(bytes: Uint8Array): TreeEntry[] {
  const out: TreeEntry[] = [];
  const seen = new Set<string>();
  let i = 0;
  while (i < bytes.length) {
    const sp = bytes.indexOf(0x20, i);
    if (sp < 0) throw gate('tree_shape');
    const mode = Buffer.from(bytes.subarray(i, sp)).toString('latin1');
    if (!/^[0-7]{5,6}$/.test(mode)) throw gate('tree_shape');
    const nul = bytes.indexOf(0, sp + 1);
    if (nul < 0 || nul + 21 > bytes.length || nul === sp + 1) throw gate('tree_shape');
    // 名字按原始字节判定:非 UTF-8 的名字(合法的 git 名,多半在白名单外)用不可能与白名单组件相等或折叠相等的占位名
    // (含 NUL)表示,不使导出失败;重名判断仍按原始字节
    let name: string;
    const rawName = bytes.subarray(sp + 1, nul);
    // `/` 在原始字节上判(先于占位名替换):含 `/` 字节的畸形条目不能借非法 UTF-8 绕过
    if (rawName.includes(0x2f)) throw gate('tree_shape');
    try {
      name = decodeStrict(rawName);
    } catch {
      name = `\0raw:${Buffer.from(rawName).toString('hex')}`;
    }
    if (seen.has(name)) throw gate('entry_ambiguous');
    seen.add(name);
    out.push({ mode, name, oid: Buffer.from(bytes.subarray(nul + 1, nul + 21)).toString('hex') });
    i = nul + 21;
  }
  return out;
}

/** 大小写 / Unicode 折叠键(NFKC + 先升后降大小写,近似完整 case folding:`ſ`→`s`、`ß`→`ss`、全角→半角):同一折叠键下的另一个名字 = 变体(大小写不敏感文件系统会把它们折叠成同一个文件)。 */
const fold = (s: string): string =>
  s.normalize('NFKC').toUpperCase().toLowerCase().normalize('NFC');

export async function resolveWhitelist(git: GitObjects, commit: string): Promise<ResolvedFile[]> {
  if (!HEX40.test(commit)) throw gate('commit');
  const commitBytes = await readVerified(git, 'commit', commit, MAX_COMMIT_BYTES);
  const rootOid = parseCommitTree(commitBytes);
  const trees = new Map<string, TreeEntry[]>();
  const treeOf = async (oid: string): Promise<TreeEntry[]> => {
    const hit = trees.get(oid);
    if (hit !== undefined) return hit;
    const parsed = parseTree(await readVerified(git, 'tree', oid, MAX_TREE_BYTES));
    trees.set(oid, parsed);
    return parsed;
  };
  const out: ResolvedFile[] = [];
  for (const path of KW5_WHITELIST_V1) {
    const comps = path.split('/');
    let oid = rootOid;
    for (let k = 0; k < comps.length; k++) {
      const comp = comps[k] as string;
      const entries = await treeOf(oid);
      // 同级里除自己之外还有折叠后相同的名字 -> 变体(含白名单路径本身存在的情形)
      // MUTATION-ANCHOR: M-RC-EXPORT-CASE-VARIANT
      if (entries.some((e) => e.name !== comp && fold(e.name) === fold(comp)))
        throw gate('case_variant');
      const hit = entries.find((e) => e.name === comp);
      if (hit === undefined) throw gate('entry_missing');
      const leaf = k === comps.length - 1;
      // MUTATION-ANCHOR: M-RC-EXPORT-ENTRY-MODE
      // 只收普通文件(100644);可执行位 / 符号链接 / 子模块 / 目录一律拒;中间组件必须是目录
      if (hit.mode !== (leaf ? '100644' : '40000')) throw gate('entry_kind');
      oid = hit.oid;
    }
    out.push({ path, oid });
  }
  return out;
}
