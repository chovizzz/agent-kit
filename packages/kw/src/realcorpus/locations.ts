/**
 * G3 / G8 位置规则(CONTRACT §19.2):
 * - G3:`sources[].root` 的 realpath 在 `ToolRepoRoot` 之外、不在任何 git 工作树内(**不受 `allow_inside_git` 放宽**:
 *   语料必须是从固定提交导出的干净目录)、与 `data_dir` / `storage.local.root` 互不包含。
 * - G8:题集 / 标准答案 / 语料锁 / 受控记录 / 本配置文件均不在任何 `sources[].root` 之下。
 */
import { isInside, overlaps, PathGuard } from '../paths/guard.js';
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import { FsNotFoundError, identityOf } from '../ports/fs.js';
import { sha256Hex } from '../util/hash.js';

const gate = (reason: string, part?: string): KwError =>
  new KwError('E_REAL_CORPUS_GATE', part === undefined ? { reason } : { reason, part });

export async function assertRootLocation(i: {
  fs: FsPort;
  uid: number;
  toolRepoRoot: string;
  root: string;
  dataDir: string;
  storageRoot: string;
}): Promise<void> {
  // MUTATION-ANCHOR: M-RC-ROOT-OUTSIDE-TOOL-REPO(allowInsideGit 改 true / 去掉 checkOutput -> 工作树内的语料根放行)
  const guard = new PathGuard({
    fs: i.fs,
    uid: i.uid,
    toolRepoRoot: i.toolRepoRoot,
    allowInsideGit: false,
  });
  try {
    await guard.checkOutput(i.root);
  } catch (e) {
    if (e instanceof KwError) throw gate('root_location', 'tool_repo_or_git_tree');
    throw e;
  }
  if (overlaps(i.root, i.dataDir) || overlaps(i.root, i.storageRoot))
    throw gate('root_location', 'overlap');
}

/** 受控文件读取结果:缺失 / 不可读按调用方各自的口径报,位置违规则在本模块内直接抛。 */
export type ControlRead =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly why: 'missing' | 'unreadable' };

export type ControlFile = {
  role: string;
  path: string;
  /**
   * 给了上限 = 本函数在**同一处**完成位置检查与读取(打开后复核),返回字节;
   * 不给 = 该文件已按带外摘要读过(配置、语料锁、grant、验收记录),只做位置检查,字节的完整性由摘要保证。
   */
  maxBytes?: number;
  /**
   * 给了 = 该文件先前已按此带外摘要读过并核对;本函数在位置通过复核的 fd 上再读一次,字节摘要必须等于它,
   * 否则 `control_changed`(先前消费的字节与「位置已证明在根外」的字节是同一份)。
   */
  expectSha256?: string;
};

/** 测试钩子:位置检查通过之后、打开之前被调用(用来在两步之间切换目录链接)。生产不传。 */
export type ControlHooks = { betweenCheckAndOpen?: (role: string) => void | Promise<void> };

const insideRoot = (root: string, ...ps: string[]): boolean => ps.some((p) => isInside(p, root));

/**
 * 受控文件的位置规则 + 受控读取(§19.2 G8 / §19.14):字面路径与 realpath 都不得在语料根之下。
 * 读取是**打开后复核**:拿到 fd 后,`fstat(fd)` 的 dev/ino 必须等于重新解析出的 realpath 的 dev/ino,且该 realpath 不在根内,
 * 否则 `control_in_root`。位置检查与读取在同一个函数里,调用方拿不到「只检查、不读、之后再按原路径打开」的路径;
 * 读到的字节就是通过复核的那个 fd 的字节。按列表顺序处理,第一个违规即抛。
 */
export async function readControlledOutsideRoot(
  fs: FsPort,
  root: string,
  files: ReadonlyArray<ControlFile>,
  hooks: ControlHooks = {},
): Promise<ReadonlyMap<string, ControlRead>> {
  const out = new Map<string, ControlRead>();
  for (const f of files) {
    let real = f.path;
    try {
      real = await fs.realpath(f.path);
    } catch (e) {
      if (!(e instanceof FsNotFoundError)) throw e;
    }
    // MUTATION-ANCHOR: M-RC-CONTROL-OUTSIDE-ROOT(只比字面路径 / 去掉判定 -> 符号链接或根内放置的题集放行)
    if (insideRoot(root, f.path, real)) throw gate('control_in_root', f.role);
    if (f.maxBytes === undefined) continue;
    if (hooks.betweenCheckAndOpen !== undefined) await hooks.betweenCheckAndOpen(f.role);
    const r = await openAndRecheck(fs, root, f.role, f.path, f.maxBytes);
    // MUTATION-ANCHOR: M-RC-CONTROL-REREAD-PINNED(先读后查的文件不比摘要 -> 位置未证明的字节被消费)
    if (f.expectSha256 !== undefined && !(r.ok && sha256Hex(r.bytes) === f.expectSha256))
      throw gate('control_changed', f.role);
    out.set(f.role, r);
  }
  return out;
}

async function openAndRecheck(
  fs: FsPort,
  root: string,
  role: string,
  path: string,
  maxBytes: number,
): Promise<ControlRead> {
  let fd: number;
  try {
    const st = await fs.lstat(path);
    if (st.kind !== 'file') return { ok: false, why: 'unreadable' };
    fd = await fs.open(path, 'read');
  } catch (e) {
    if (e instanceof FsNotFoundError) return { ok: false, why: 'missing' };
    return { ok: false, why: 'unreadable' };
  }
  let res: ControlRead | 'violation';
  try {
    res = await recheckAndRead(fs, root, fd, path, maxBytes);
  } catch {
    res = { ok: false, why: 'unreadable' };
  }
  try {
    await fs.close(fd);
  } catch {
    /* 读取结果已定,close 失败不改变结论 */
  }
  if (res === 'violation') throw gate('control_in_root', role);
  return res;
}

async function recheckAndRead(
  fs: FsPort,
  root: string,
  fd: number,
  path: string,
  maxBytes: number,
): Promise<ControlRead | 'violation'> {
  const fst = await fs.fstat(fd);
  let real: string;
  let st2;
  try {
    real = await fs.realpath(path);
    st2 = await fs.lstat(real);
  } catch {
    // 打开之后路径已不可解析:无法证明打开的是根外的那个对象 -> 拒
    return 'violation';
  }
  // 复核内部的竞态:取 realpath 与 lstat(real) 之间某个祖先被换 -> lstat 沿新链接解析,拿到别的对象的身份;
  // 所以 lstat 之后再解析一次,两次 realpath 必须逐字相同(换过再换回的双重切换不在保证内,见 §19.14)
  let real2: string;
  try {
    real2 = await fs.realpath(path);
  } catch {
    return 'violation';
  }
  // MUTATION-ANCHOR: M-RC-CONTROL-RECHECK-AFTER-OPEN(去掉打开后复核 -> 检查与打开之间被换成根内对象仍被读取)
  if (
    insideRoot(root, path, real, real2) ||
    real2 !== real ||
    identityOf(fst) !== identityOf(st2)
  )
    return 'violation';
  if (fst.kind !== 'file' || fst.size > maxBytes) return { ok: false, why: 'unreadable' };
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const b = await fs.read(fd, Math.min(65536, maxBytes - n + 1));
    if (b.length === 0) break;
    n += b.length;
    if (n > maxBytes) return { ok: false, why: 'unreadable' };
    parts.push(b);
  }
  const bytes = new Uint8Array(n);
  let off = 0;
  for (const b of parts) {
    bytes.set(b, off);
    off += b.length;
  }
  return { ok: true, bytes };
}
