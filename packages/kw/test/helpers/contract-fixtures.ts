import { sealSnapshot, manifestDigest, snapshotIdOf } from '../../src/source/snapshot.js';
import type { Manifest } from '../../src/ports/types.js';
import type { World } from './world.js';

/**
 * 用任意 kw_contract 值把一个已封存快照重新封存(摘要与 snapshot_id 按新清单复算,自洽),
 * 返回新快照目录与清单。用来造「真 v1 快照」与「未知版本但自洽」的快照。
 */
export async function resealWith(
  w: World,
  snap: { dir: string; manifest: Manifest },
  contract: unknown,
  stagedRoot: string,
): Promise<{ dir: string; manifest: Manifest }> {
  const { snapshot_id: _a, manifest_sha256: _b, ...rest } = snap.manifest;
  void _a;
  void _b;
  const body = { ...rest, kw_contract: contract } as unknown as Omit<
    Manifest,
    'snapshot_id' | 'manifest_sha256'
  >;
  const sha = manifestDigest(body);
  const manifest = {
    ...body,
    manifest_sha256: sha,
    snapshot_id: snapshotIdOf(snap.manifest.generation, sha),
  } as Manifest;
  const files = new Map<string, Uint8Array>();
  for (const f of snap.manifest.files)
    files.set(f.path, w.mem.readBytes(`${snap.dir}/files/${f.path}`));
  const privateHashes = w.mem.readBytes(`${snap.dir}/private/source-hashes.json`);
  w.mem.mkdirp(stagedRoot, 0o700);
  const dir = await sealSnapshot(w.rec, stagedRoot, { manifest, files, privateHashes });
  return { dir, manifest };
}
