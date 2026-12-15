/**
 * `kw corpus-export` 的编排(CONTRACT §19.4 / §19.13):从固定提交导出白名单文件到仓外目录并写锁。
 * 本模块只拿三个端口:`GitObjects`(读对象)、`FsPort`(写输出)、`OutputGuard`(落点检查);拿不到仓库路径、工作树或索引。
 *
 * 发布边界:所有产物先在**同级暂存目录**里写完并读回核对,再用一次 `rename` 发布到目标——目标要么不存在、要么完整
 * (不靠「最后写锁」表示完成);目标已存在时只可能是「与本次计划逐字节相等 -> 零写入成功」或「拒绝」,不删不覆盖。
 */
import { withClose, writeNewFile } from '../fs/util.js';
import { KwError } from '../ports/errors.js';
import { FsExistsError, FsNotFoundError } from '../ports/fs.js';
import type { FsPort, StatLite } from '../ports/fs.js';
import { decodeStrict } from '../util/hash.js';
import type { GitObjects } from './git-port.js';
import {
  assertLockInputShape,
  DIGEST_FILE_NAME,
  encodeLock,
  isCommitSha,
  LOCK_FILE_NAME,
} from './lock.js';
import { MAX_FILE_BYTES, MAX_TOTAL_BYTES, readVerified, resolveWhitelist } from './tree.js';
import { verifyExportDir } from './verify.js';

/** 输出落点检查端口(= `PathGuard.checkOutput` 的形状):返回 realpath 化的目标;在工具仓库 / 任一 git 树内抛错。 */
export interface OutputGuard {
  checkOutput(target: string): Promise<string>;
}

export type ExportInput = {
  commit: string;
  outDir: string;
  scope: string;
  repoId: string;
  category: string;
  namedBy: string;
  namedOn: string;
  /** 暂存目录名的一部分(调用方给,保证并发导出互不相撞);`[A-Za-z0-9]{8,64}`。 */
  nonce: string;
};

export type ExportResult = {
  /** false = 目标已存在且与本次计划逐字节相等,零写入。 */
  written: boolean;
  lockSha256: string;
  fileCount: number;
  totalBytes: number;
};

const gate = (reason: string): KwError => new KwError('E_REAL_CORPUS_GATE', { reason });
const NONCE = /^[A-Za-z0-9]{8,64}$/;
/** 暂存目录名的形状(大小写不敏感:大小写不敏感文件系统上的别名)。 */
const STAGING_SHAPE = /^\.kw-export-[a-z0-9]{8,64}$/i;
const dirnameOf = (p: string): string => p.slice(0, p.lastIndexOf('/')) || '/';

/** `--out` 的纯形状校验(CLI 与本模块共用):绝对、无空段 / `.` / `..`(含尾斜杠)。违反 -> `out_location`。 */
export function assertOutPathShape(p: string): void {
  if (
    !p.startsWith('/') ||
    p
      .split('/')
      .slice(1)
      .some((c) => c === '' || c === '.' || c === '..')
  )
    throw gate('out_location');
}

async function lstatOrNull(fs: FsPort, p: string): Promise<StatLite | null> {
  try {
    return await fs.lstat(p);
  } catch (e) {
    if (e instanceof FsNotFoundError) return null;
    throw e;
  }
}

async function listNames(fs: FsPort, dir: string): Promise<string[]> {
  const h = await fs.opendir(dir);
  return withClose(
    async () => (await h.readdir()).map((e) => e.name),
    () => h.close(),
  );
}

export async function exportCorpus(
  d: { git: GitObjects; fs: FsPort; guard: OutputGuard },
  i: ExportInput,
): Promise<ExportResult> {
  // 1) 纯入参校验:任何对象读取 / 文件系统动作之前
  // MUTATION-ANCHOR: M-RC-EXPORT-SCOPE
  if (i.scope !== 'public_only') throw gate('scope');
  if (!isCommitSha(i.commit)) throw gate('commit');
  assertLockInputShape({
    repoId: i.repoId,
    commitSha: i.commit,
    category: i.category,
    namedBy: i.namedBy,
    namedOn: i.namedOn,
  });
  if (!NONCE.test(i.nonce)) throw gate('nonce');
  // 2) 输出落点:工具仓库内 / 任一 git 树内 / 符号链接祖先指向树外 -> 拒(写入之前)
  // MUTATION-ANCHOR: M-RC-EXPORT-OUT-OF-REPO
  // 纯形状先于任何文件系统访问:绝对、无空段 / `.` / `..`(含尾斜杠:`/a/b/` 的 lstat 会跟随链接,绕过叶子检查)
  assertOutPathShape(i.outDir);
  // 叶子本身是符号链接 -> 拒(checkOutput 返回解析后的路径,链接会被悄悄跟随到另一个目录)
  if ((await lstatOrNull(d.fs, i.outDir))?.kind === 'symlink') throw gate('out_location');
  const out = await d.guard.checkOutput(i.outDir);
  const parent = dirnameOf(out);
  // 暂存名字空间保留给导出自己:目标路径的叶子不得落在其中(含大小写不敏感文件系统上的别名),否则「暂存」与「发布」会是同一个目录;
  // 暂存目录是同级 `.kw-export-<nonce>`,祖先组件命中不会造成这种碰撞(CONTRACT §19.13)
  const comps = out.split('/');
  if ((comps.pop() ?? '').toLowerCase().startsWith('.kw-export-')) throw gate('out_location');
  // 祖先里「暂存目录形状」(`.kw-export-<nonce 形状>`)的目录可能是另一场导出的活动暂存树:写进去会被那场导出的发布一并带走 -> 拒;
  // 其它以该前缀开头的祖先(如历史目录 `.kw-export-history`)照常放行
  // MUTATION-ANCHOR: M-RC-EXPORT-STAGING-SHAPE
  if (comps.some((c) => STAGING_SHAPE.test(c))) throw gate('out_location');
  const staging = `${parent === '/' ? '' : parent}/.kw-export-${i.nonce}`;
  await d.guard.checkOutput(staging);
  // 父目录须预先存在(不自动建多级祖先:新建目录项的持久性无从逐级确认);对象读取之前拒绝
  if ((await lstatOrNull(d.fs, parent))?.kind !== 'dir') throw gate('out_parent');
  // 3) 只读固定提交:提交 -> 根树 -> 子树 -> blob,逐级复核对象号;白名单外的条目不读
  const resolved = await resolveWhitelist(d.git, i.commit);
  const blobs: Array<{ path: string; bytes: Uint8Array }> = [];
  let total = 0;
  for (const r of resolved) {
    // 单次读取量 = min(单文件上限, 剩余总预算):总预算不会被最后一个文件超出
    const bytes = await readVerified(
      d.git,
      'blob',
      r.oid,
      Math.min(MAX_FILE_BYTES, MAX_TOTAL_BYTES - total),
    );
    try {
      decodeStrict(bytes);
    } catch {
      throw gate('content');
    }
    total += bytes.length;
    if (total > MAX_TOTAL_BYTES) throw gate('too_large');
    blobs.push({ path: r.path, bytes });
  }
  const enc = encodeLock({
    repoId: i.repoId,
    commitSha: i.commit,
    category: i.category,
    namedBy: i.namedBy,
    namedOn: i.namedOn,
    files: blobs,
  });
  const result = (written: boolean): ExportResult => ({
    written,
    lockSha256: enc.lockSha256,
    fileCount: enc.lock.file_count,
    totalBytes: enc.lock.total_bytes,
  });

  // 4) 目标已存在:空目录视为未使用;否则必须与本次计划逐字节相等(零写入)或拒绝
  const matchExisting = async (): Promise<ExportResult> => {
    try {
      // MUTATION-ANCHOR: M-RC-EXPORT-IDEMPOTENT
      await verifyExportDir({ fs: d.fs, outDir: out, pin: enc.lockSha256 });
    } catch (e) {
      if (e instanceof KwError && e.code === 'E_REAL_CORPUS_GATE')
        throw gate('export_exists_mismatch');
      throw e;
    }
    return result(false);
  };
  const existing = await lstatOrNull(d.fs, out);
  if (existing !== null) {
    if (existing.kind !== 'dir') throw gate('out_location');
    if ((await listNames(d.fs, out)).length > 0) return matchExisting();
  }

  // 5) 暂存 -> 读回核对 -> 一次 rename 发布
  if ((await lstatOrNull(d.fs, staging)) !== null) throw gate('staging_exists');
  const madeDirs: string[] = [];
  const madeFiles: string[] = [];
  const mkdir = async (p: string): Promise<void> => {
    try {
      await d.fs.mkdir(p, 0o700);
    } catch (e) {
      if (e instanceof FsExistsError) throw gate('staging_exists');
      throw e;
    }
    madeDirs.push(p);
  };
  const putFile = async (p: string, bytes: Uint8Array): Promise<void> => {
    // 先登记再写:O_EXCL 创建成功后写 / fsync 失败也要能被清理(创建失败时 unlink 无害)
    madeFiles.push(p);
    await writeNewFile(d.fs, p, bytes);
  };
  const cleanup = async (): Promise<void> => {
    for (const f of madeFiles.reverse()) await d.fs.unlink(f).catch(() => undefined);
    for (const p of madeDirs.reverse()) await d.fs.rmdir(p).catch(() => undefined);
  };
  try {
    await mkdir(staging);
    await mkdir(`${staging}/corpus`);
    const dirs = new Set<string>();
    for (const b of blobs) {
      const c = b.path.split('/');
      for (let k = 1; k < c.length; k++) dirs.add(c.slice(0, k).join('/'));
    }
    for (const rel of [...dirs].sort()) await mkdir(`${staging}/corpus/${rel}`);
    for (const b of blobs) await putFile(`${staging}/corpus/${b.path}`, b.bytes);
    await putFile(`${staging}/${LOCK_FILE_NAME}`, enc.lockBytes);
    await putFile(`${staging}/${DIGEST_FILE_NAME}`, new TextEncoder().encode(enc.digestFile));
    for (const p of [...madeDirs].reverse()) await d.fs.fsyncDir(p);
    // 读回核对:写进去的就是计划里的(不信任「写成功」)
    await verifyExportDir({ fs: d.fs, outDir: staging, pin: enc.lockSha256 });
  } catch (e) {
    await cleanup();
    throw e;
  }
  try {
    await d.fs.rename(staging, out);
  } catch (e) {
    await cleanup();
    // 并发导出者已先发布:此时目标已存在,按「已存在」规则核对
    let published: boolean;
    try {
      published = (await lstatOrNull(d.fs, out)) !== null;
    } catch {
      throw e; // 探测本身也失败:保留最初的错误
    }
    if (published) return matchExisting();
    throw e;
  }
  await d.fs.fsyncDir(parent);
  return result(true);
}
