import { createHash } from 'node:crypto';
import { identityOf } from '../ports/fs.js';
import { enumerateIndependent } from './enumerate.js';
import { EntryQuota, contentDigest, type EntryMeta } from './entries.js';
import { isFsNotFound } from './errid.js';
import { CHUNK, type SealFs } from './fsio.js';
import type { FileRec } from './records.js';
import { leakFail, mapIo, type ChannelId } from './types.js';

/**
 * 冻结:把适用可写面**复制**进新建的私有快照目录(0700,在控制目录里,不在任何面内),复制时边读边算逐文件 sha 与 size。
 * 名单取自独立枚举(与扫描遍历是两段代码);文件 `create_excl` 0600 流式写、写完 chmod 0400 再 fsync;目录 0700;
 * 符号链接 -> `unsupported_kind`(端口没有建链接能力,kw 自身也不产生链接)。读源端的失败按 `surface_*` 归类,写快照的失败是 `seal_io`。
 */
export type FreezeRoot = { readonly channel_id: ChannelId; readonly root: string };
export type FrozenChannel = {
  readonly channel_id: ChannelId;
  readonly shape: 'dir' | 'file';
  readonly basename: string;
  readonly files: readonly FileRec[];
  /** 由本次复制得到的清单算出的内容摘要(与活跃面扫描、快照扫描的 `content_sha256` 比较)。 */
  readonly content_sha256: string;
};

const readSide = async <T>(f: () => Promise<T>): Promise<T> => {
  try {
    return await f();
  } catch (e) {
    throw isFsNotFound(e) ? leakFail('surface_changed') : mapIo(e, 'surface_unreadable');
  }
};
const writeSide = async <T>(f: () => Promise<T>): Promise<T> => {
  try {
    return await f();
  } catch (e) {
    throw mapIo(e, 'seal_io');
  }
};

async function copyFile(
  fs: SealFs,
  src: string,
  dst: string,
  meta: EntryMeta,
): Promise<{ size: number; sha: string }> {
  const sfd = await readSide(() => fs.open(src, 'read'));
  let dfd: number | null = null;
  let out: { size: number; sha: string } | null = null;
  let failed = false;
  let err: unknown = undefined;
  try {
    const pre = await readSide(() => fs.fstat(sfd));
    if (
      pre.kind !== 'file' ||
      identityOf(pre) !== `${meta.dev}:${meta.ino}` ||
      pre.size !== meta.size
    )
      throw leakFail('surface_changed');
    // MUTATION-ANCHOR: M-SEAL-COPY-EXCL(快照文件只能独占创建:已存在的快照文件不被覆盖或复用)
    dfd = await writeSide(() => fs.open(dst, 'create_excl', 0o600));
    const h = createHash('sha256');
    let total = 0;
    for (;;) {
      const c = await readSide(() => fs.read(sfd, CHUNK));
      if (c.length === 0) break;
      total += c.length;
      if (total > pre.size) throw leakFail('surface_changed');
      h.update(c);
      const wfd = dfd;
      await writeSide(() => fs.write(wfd, c));
    }
    // MUTATION-ANCHOR: M-SEAL-COPY-STABLE(复制时源端读前后身份 / size / mtime / 字节数一致,否则 surface_changed)
    const post = await readSide(() => fs.fstat(sfd));
    if (
      identityOf(post) !== identityOf(pre) ||
      post.size !== pre.size ||
      post.mtimeNs !== pre.mtimeNs ||
      total !== pre.size
    )
      throw leakFail('surface_changed');
    // MUTATION-ANCHOR: M-SEAL-COPY-CHMOD(顺序 = write → chmod 0400 → fsync:mode 与数据一起持久化)
    // 顺序 = write → chmod 0400 → fsync:mode 与数据一起持久化
    await writeSide(() => fs.chmod(dst, 0o400));
    const wfd = dfd;
    await writeSide(() => fs.fsync(wfd));
    out = { size: total, sha: h.digest('hex') };
  } catch (e) {
    failed = true;
    err = e;
  }
  for (const fd of [dfd, sfd]) {
    if (fd === null) continue;
    try {
      await fs.close(fd);
    } catch (e) {
      if (!failed) {
        failed = true;
        err = e;
      }
    }
  }
  if (failed) throw mapIo(err, 'seal_io');
  return out as { size: number; sha: string };
}

export async function freezeWritable(
  fs: SealFs,
  sealDir: string,
  roots: readonly FreezeRoot[],
  maxEntries: number,
  bytes: { readonly fileBytes: number; readonly totalBytes: number },
): Promise<FrozenChannel[]> {
  const snap = `${sealDir}/snapshot`;
  await writeSide(() => fs.mkdir(snap, 0o700));
  const quota = new EntryQuota(maxEntries);
  const out: FrozenChannel[] = [];
  let totalBytes = 0;
  for (const r of roots) {
    const wrap = `${snap}/${r.channel_id}`;
    await writeSide(() => fs.mkdir(wrap, 0o700));
    const st = await readSide(() => fs.lstat(r.root));
    if (st.kind !== 'dir' && st.kind !== 'file') throw leakFail('unsupported_kind');
    const cut = r.root.lastIndexOf('/');
    const basename = r.root.slice(cut + 1);
    const shape = st.kind === 'dir' ? 'dir' : 'file';
    const list =
      shape === 'dir'
        ? await enumerateIndependent(fs, r.root, '', quota)
        : await enumerateIndependent(fs, r.root.slice(0, cut), basename, quota);
    const dest = `${wrap}/${basename}`;
    const files: FileRec[] = [];
    const dirs: string[] = [];
    for (const e of list) {
      const rel = e.rel.toString('utf8');
      const to = shape === 'dir' && rel !== '' ? `${dest}/${rel}` : dest;
      const from = shape === 'dir' && rel !== '' ? `${r.root}/${rel}` : r.root;
      if (e.kind === 'symlink') throw leakFail('unsupported_kind');
      if (e.kind === 'dir') {
        await writeSide(() => fs.mkdir(to, 0o700));
        dirs.push(to);
        files.push({ channel_id: r.channel_id, rel, kind: 'dir', size: 0, sha256: null });
        continue;
      }
      // 字节预算:与扫描同一套(收紧后的)单文件 / 跨面总额度,读写之前预检,超出 -> limit
      // MUTATION-ANCHOR: M-SEAL-COPY-BYTE-CAP(复制前按枚举大小预检单文件与跨面总字节上限;超出 -> limit 且不写该文件)
      totalBytes += e.size;
      if (e.size > bytes.fileBytes || totalBytes > bytes.totalBytes) throw leakFail('limit');
      const c = await copyFile(fs, from, to, e);
      files.push({ channel_id: r.channel_id, rel, kind: 'file', size: c.size, sha256: c.sha });
    }
    // 自底向上同步目录项:面内目录 → 包装目录
    for (const d of dirs.reverse()) await writeSide(() => fs.fsyncDir(d));
    await writeSide(() => fs.fsyncDir(wrap));
    out.push({
      channel_id: r.channel_id,
      shape,
      basename,
      files,
      content_sha256: contentDigest(
        files.map((f) => ({
          rel: Buffer.from(f.rel, 'utf8'),
          kind: f.kind,
          size: f.size,
          sha: f.sha256,
        })),
      ),
    });
  }
  // MUTATION-ANCHOR: M-SEAL-FSYNC-TREE(快照目录树自底向上同步到 snapshot/;link 之前全部完成)
  await writeSide(() => fs.fsyncDir(snap));
  return out;
}
