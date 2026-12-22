/**
 * 真语料远端构建的暂存(CONTRACT §20.13 第 2 条 / §20.13a 第 1 条):渲染结果落 `data_dir/pending/<run_id>/`,
 * 另写一份 `pending.json`(规范 JSON,键集严格)。构建对 `claims/`、版本对象、指针、`initialized` 的写调用数为 0。
 * 本模块只经 `FsPort` 写新文件(不覆盖);`pending.json` 的解析是纯函数,发布端在封存字节上调用。
 */
import { mkdirs, writeNewFile } from '../fs/util.js';
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import type { Anchor, RenderedRelease } from '../ports/release.js';
import type { Manifest } from '../ports/types.js';
import { RUN_ID_RE } from '../leakscan/records.js';
import { canonicalJson, sha256Hex, utf8 } from '../util/hash.js';
import type { CorpusClass } from './resolve.js';

export const PENDING_DIR = 'pending';
export const PENDING_FILE = 'pending.json';

export type Pending = {
  readonly v: 1;
  readonly run_id: string;
  readonly target_id_sha256: string;
  readonly release_id: string;
  readonly release_sha256: string;
  readonly snapshot_id: string;
  readonly generation: number;
  readonly revision: number;
  readonly base: Anchor | null;
  readonly corpus_class: CorpusClass;
  readonly grant_sha256: string;
  readonly corpus_lock_sha256: string;
};

const KEYS = [
  'base',
  'corpus_class',
  'corpus_lock_sha256',
  'generation',
  'grant_sha256',
  'release_id',
  'release_sha256',
  'revision',
  'run_id',
  'snapshot_id',
  'target_id_sha256',
  'v',
] as const;
const ANCHOR_KEYS = ['generation', 'release_id', 'release_sha256', 'revision'] as const;
const HEX64 = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9._-]{1,128}$/;

const bad = (): KwError => new KwError('E_INTERNAL', { reason: 'pending_shape' });
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const sameKeys = (o: Record<string, unknown>, want: readonly string[]): boolean => {
  const got = Object.keys(o).sort();
  return got.length === want.length && got.every((k, i) => k === want[i]);
};
const nat = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function anchorOrNull(v: unknown): Anchor | null {
  if (v === null) return null;
  if (!isObj(v) || !sameKeys(v, ANCHOR_KEYS)) throw bad();
  const { release_id, release_sha256, generation, revision } = v;
  if (
    typeof release_id !== 'string' ||
    !ID.test(release_id) ||
    typeof release_sha256 !== 'string' ||
    !HEX64.test(release_sha256) ||
    !nat(generation) ||
    !nat(revision)
  )
    throw bad();
  return Object.freeze({ release_id, release_sha256, generation, revision });
}

/** 字节 -> 已校验的暂存记录:必须是规范 JSON(再渲染逐字节相等)、键集严格、各字段形状合法;否则 `E_INTERNAL{pending_shape}`。 */
export function parsePending(bytes: Uint8Array): Pending {
  let v: unknown;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    v = JSON.parse(text);
  } catch {
    throw bad();
  }
  if (!isObj(v) || !sameKeys(v, KEYS) || canonicalJson(v) !== text) throw bad();
  const o = v;
  const hex = (k: string): string => {
    const x = o[k];
    if (typeof x !== 'string' || !HEX64.test(x)) throw bad();
    return x;
  };
  const run_id = o['run_id'];
  const release_id = o['release_id'];
  const snapshot_id = o['snapshot_id'];
  const cls = o['corpus_class'];
  if (
    o['v'] !== 1 ||
    typeof run_id !== 'string' ||
    !RUN_ID_RE.test(run_id) ||
    typeof release_id !== 'string' ||
    !ID.test(release_id) ||
    typeof snapshot_id !== 'string' ||
    !ID.test(snapshot_id) ||
    !nat(o['generation']) ||
    !nat(o['revision']) ||
    (cls !== 'fixture' && cls !== 'real')
  )
    throw bad();
  return Object.freeze({
    v: 1,
    run_id,
    target_id_sha256: hex('target_id_sha256'),
    release_id,
    release_sha256: hex('release_sha256'),
    snapshot_id,
    generation: o['generation'] as number,
    revision: o['revision'] as number,
    base: anchorOrNull(o['base']),
    corpus_class: cls,
    grant_sha256: hex('grant_sha256'),
    corpus_lock_sha256: hex('corpus_lock_sha256'),
  });
}

/** 暂存记录 -> 规范 JSON 字节(渲染后回读校验,任何多余键 / 非法值都在这里拒)。 */
export function renderPending(p: Pending): Uint8Array {
  const bytes = utf8(canonicalJson(p));
  parsePending(bytes);
  return bytes;
}

export type PendingStage = (s: {
  readonly rendered: RenderedRelease;
  readonly manifest: Manifest;
  readonly base: Anchor | null;
}) => Promise<{ readonly run_id: string; readonly pending_sha256: string }>;

/**
 * 暂存写入器(管线在渲染之后调用,代替发布):`data_dir/pending/<run_id>/` 必须尚不存在(新建 0700;已存在即拒,不续写),
 * 逐个写新文件(含 `RELEASE.json`),最后写 `pending.json`。返回 `sha256(pending.json 字节)`,供 build 登记的 `result.pending_sha256`。
 */
export function createPendingStage(o: {
  readonly fs: FsPort;
  readonly dataDir: string;
  readonly runId: string;
  readonly targetId: string;
  readonly grant_sha256: string;
  readonly corpus_lock_sha256: string;
}): PendingStage {
  return async ({ rendered, manifest, base }) => {
    if (!RUN_ID_RE.test(o.runId)) throw new KwError('E_INTERNAL', { reason: 'run_id' });
    // MUTATION-ANCHOR: M-RC-CLASS-SNAPSHOT-STAGE(只暂存真语料快照;合成语料不走暂存)
    if (manifest.corpus !== 'real') throw new KwError('E_INTERNAL', { reason: 'stage_class' });
    const rel = rendered.release;
    const pending: Pending = {
      v: 1,
      run_id: o.runId,
      target_id_sha256: sha256Hex(o.targetId),
      release_id: rel.release_id,
      release_sha256: rel.release_sha256,
      snapshot_id: rel.snapshot_id,
      generation: rel.generation,
      revision: rel.revision,
      base,
      corpus_class: 'real',
      grant_sha256: o.grant_sha256,
      corpus_lock_sha256: o.corpus_lock_sha256,
    };
    const bytes = renderPending(pending);
    const root = `${o.dataDir}/${PENDING_DIR}`;
    await mkdirs(o.fs, root);
    const dir = `${root}/${o.runId}`;
    // 独占新建:已存在即拒(不复用、不续写)
    await o.fs.mkdir(dir, 0o700);
    for (const f of rendered.files) {
      const parts = f.path.split('/');
      if (parts.length > 1) await mkdirs(o.fs, `${dir}/${parts.slice(0, -1).join('/')}`);
      await writeNewFile(o.fs, `${dir}/${f.path}`, f.bytes);
    }
    await writeNewFile(o.fs, `${dir}/${PENDING_FILE}`, bytes);
    return { run_id: o.runId, pending_sha256: sha256Hex(bytes) };
  };
}
