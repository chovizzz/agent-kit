import { readSmallFile } from '../fs/util.js';
import type { FsPort } from '../ports/fs.js';
import { isSafeNonce } from './layout.js';
import type { Layout } from './layout.js';
import type { StoreEnv, TmpClass } from './types.js';

export type TmpArtifact = { name: string; kind: 'dir' | 'file'; nonce: string; cls: TmpClass };

async function ownerClass(
  fs: FsPort,
  path: string,
  env: Pick<StoreEnv, 'host' | 'isPidAlive'>,
): Promise<TmpClass> {
  let bytes: Uint8Array | null;
  try {
    bytes = await readSmallFile(fs, path);
  } catch {
    return 'unclassified';
  }
  if (bytes === null) return 'unclassified';
  try {
    const j = JSON.parse(new TextDecoder().decode(bytes)) as { pid?: unknown; host?: unknown };
    if (typeof j.pid !== 'number' || typeof j.host !== 'string') return 'unclassified';
    if (j.host !== env.host) return 'unclassified'; // 别的主机的进程无法判死
    return env.isPidAlive(j.pid) ? 'live' : 'dead';
  } catch {
    return 'unclassified';
  }
}

/**
 * 分类 S 下的暂存残留(§11.5 C0):仅当 owner 可解析、同主机且 pid 已死 -> dead(可删);
 * owner 缺失 / 不可解析 / 异主机 -> unclassified(不删,无年龄规则);pid 活着 -> live。
 */
export async function classifyTmp(
  fs: FsPort,
  l: Layout,
  env: Pick<StoreEnv, 'host' | 'isPidAlive'>,
): Promise<{ items: TmpArtifact[]; currentTmps: string[] }> {
  const dh = await fs.opendir(l.root);
  let ents;
  try {
    ents = await dh.readdir();
  } finally {
    await dh.close();
  }
  const names = new Set(ents.map((e) => e.name));
  const items: TmpArtifact[] = [];
  const currentTmps: string[] = [];
  for (const e of [...ents].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (e.name.startsWith('current.tmp-')) {
      currentTmps.push(e.name);
      continue;
    }
    let nonce: string;
    let kind: 'dir' | 'file';
    let ownerPath: string;
    if (e.name.startsWith('.ownertmp-')) {
      nonce = e.name.slice('.ownertmp-'.length);
      kind = 'file';
      ownerPath = `${l.root}/${e.name}`;
    } else if (e.name.startsWith('.tmp-') && e.name.endsWith('.owner')) {
      nonce = e.name.slice('.tmp-'.length, -'.owner'.length);
      kind = 'file';
      ownerPath = `${l.root}/${e.name}`;
    } else if (e.name.startsWith('.tmp-')) {
      nonce = e.name.slice('.tmp-'.length);
      kind = 'dir';
      ownerPath = `${l.root}/.tmp-${nonce}.owner`;
      if (!names.has(`.tmp-${nonce}.owner`)) {
        items.push({ name: e.name, kind, nonce, cls: 'unclassified' });
        continue;
      }
    } else continue;
    if (!isSafeNonce(nonce)) {
      items.push({ name: e.name, kind, nonce, cls: 'unclassified' });
      continue;
    }
    items.push({ name: e.name, kind, nonce, cls: await ownerClass(fs, ownerPath, env) });
  }
  return { items, currentTmps };
}

/** 递归删除(不跟随符号链接;目录先 chmod 回可写)。 */
export async function removeTree(fs: FsPort, path: string): Promise<void> {
  const st = await fs.lstat(path);
  // 符号链接按非目录处理:只删链接本身,不跟随(撤销清除的删除范围依赖这一点,§20.19 第 4 条)
  // MUTATION-ANCHOR: M-RP-NOFOLLOW
  if (st.kind !== 'dir') {
    await fs.unlink(path);
    return;
  }
  await fs.chmod(path, 0o700);
  const dh = await fs.opendir(path);
  let ents;
  try {
    ents = await dh.readdir();
  } finally {
    await dh.close();
  }
  for (const e of ents) await removeTree(fs, `${path}/${e.name}`);
  await fs.rmdir(path);
}
