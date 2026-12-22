/**
 * KW6 §20.4 本机镜像与 `kw pull`,以及只读源上的版本读者(只依赖 `ReleaseSource`,无写方法)。
 * 镜像 = 一个 `local` 布局的存放目录;安装走 `local` 目标的暂存 / 核验 / 条件写,不另写一套文件操作。
 */
import { mkdirs, readSmallFile, writeNewFile } from '../fs/util.js';
import { acquireOwnedLock } from '../lock/owned-lock.js';
import type { OwnedLockOptions } from '../lock/owned-lock.js';
import { KwError, isKwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import { FsNotFoundError } from '../ports/fs.js';
import type {
  Anchor,
  Pointer,
  ReleaseFileEntry,
  ReleaseJson,
  RenderedRelease,
} from '../ports/release.js';
import type { HeadView, ReleaseSource, RemoteInitReader } from '../ports/remote.js';
import type { FactRecord } from '../render/types.js';
import {
  checkRendered,
  parseAnchoredRelease,
  parseFactsJson,
  verifyFactsBytes,
  verifyPageBytes,
} from '../publish/checks.js';
import { layout } from '../publish/layout.js';
import { createLocalPublishTarget } from '../publish/local-target.js';
import type { LocalTargetDeps } from '../publish/local-target.js';
import { cmpKey, keyOf } from '../publish/order.js';
import { isSafeRelPath } from '../publish/release-json.js';
import { releasePathsOk } from '../publish/release-path.js';
import type { ReleaseHandle, ReleaseReader } from '../publish/types.js';
import { PostLinearizationError } from '../publish/types.js';
import { sealReadOnly, verifyPrefix } from '../publish/verify.js';
import { parseFactRecord } from '../util/facts-shape.js';
import { canonicalJson, utf8 } from '../util/hash.js';
import { anchorOf, assertHeadShape, checkInit, sameAnchor } from './resolve.js';
import type { CorpusClass } from './resolve.js';

const tampered = (reason: string): KwError => new KwError('E_RELEASE_TAMPERED', { reason });
const corrupt = (reason: string): KwError => new KwError('E_STORE_CORRUPT', { reason });

/**
 * 从只读源取一个已提交版本并核对(§20.4 第 4 步;pull 与只读读者共用):清单按自身摘要与信任锚核对;
 * **只取清单列出的文件**(不列举前缀),路径过文法,逐个核字节数与摘要;整体再过渲染自洽检查。
 */
export async function fetchRelease(
  source: ReleaseSource,
  anchor: Anchor,
): Promise<RenderedRelease> {
  const rel = parseAnchoredRelease(await source.get(anchor.release_id, 'RELEASE.json'), anchor);
  const files: Array<{ path: string; bytes: Uint8Array }> = [];
  // I4:落盘与上传同一份路径文法,整个清单在取任何文件之前核
  // MUTATION-ANCHOR: M-RS-PATH-GRAMMAR-PULL
  if (!releasePathsOk(rel.files.map((f) => f.path))) throw tampered('path');
  for (const e of rel.files) {
    if (!isSafeRelPath(e.path)) throw tampered('path');
    // MUTATION-ANCHOR: M-RS-PULL-LISTED-ONLY
    const b = await source.get(anchor.release_id, e.path);
    if (b.length !== e.bytes) throw tampered('file_digest');
    verifyPageBytes(e, b);
    files.push({ path: e.path, bytes: b });
  }
  files.push({ path: 'RELEASE.json', bytes: utf8(canonicalJson(rel)) });
  files.sort((a, b) => (a.path < b.path ? -1 : 1));
  const rendered: RenderedRelease = {
    files,
    release: rel,
    notes: { curator_unknown_id: 0, evidence_folded: 0 },
    factPages: new Map(),
  };
  try {
    checkRendered(rendered);
  } catch (e) {
    if (isKwError(e, 'E_RENDER_INCONSISTENT')) throw tampered('inconsistent');
    throw e;
  }
  return rendered;
}

/**
 * 只读源上的版本读者(§20.1 `ReleaseSource`;6b2 Worker 同一口径):每次 `open` 读头一次并过结构校验,
 * 缺省取指针,显式 `release_id` 须在历史里,否则 `E_RELEASE_UNPUBLISHED`;之后只读这一版。无租约、无写。
 */
export function createSourceReader(source: ReleaseSource): ReleaseReader {
  return {
    async open(opts): Promise<ReleaseHandle> {
      const view = assertHeadShape(await source.readHead());
      const id = opts?.release_id ?? view.pointer?.release_id;
      if (id === undefined) throw new KwError('E_RELEASE_UNPUBLISHED', { reason: 'no_current' });
      const anchor = view.history.find((a) => a.release_id === id);
      // MUTATION-ANCHOR: M-RS-SOURCE-ELIGIBLE
      if (anchor === undefined)
        throw new KwError('E_RELEASE_UNPUBLISHED', { reason: 'not_in_history' });
      const rel: ReleaseJson = parseAnchoredRelease(await source.get(id, 'RELEASE.json'), anchor);
      const files = new Map<string, ReleaseFileEntry>(rel.files.map((f) => [f.path, f]));
      const bytesOf = async (logical: string, kind: 'page' | 'facts'): Promise<Uint8Array> => {
        const e = files.get(logical);
        if (e === undefined)
          throw new KwError(kind === 'page' ? 'E_PAGE_UNKNOWN' : 'E_FACT_UNKNOWN');
        const b = await source.get(id, e.path);
        if (kind === 'page') verifyPageBytes(e, b);
        else verifyFactsBytes(e, b);
        return b;
      };
      const loadFacts = async (): Promise<Record<string, unknown>> => {
        if (!files.has('facts.json')) throw tampered('no_facts_json');
        return parseFactsJson(await bytesOf('facts.json', 'facts'), id);
      };
      return {
        release_id: id,
        anchor: Object.freeze(anchorOf(anchor)),
        snapshot_created_at: rel.snapshot_created_at,
        async readPage(logical) {
          const b = await bytesOf(logical, 'page');
          try {
            return { text: new TextDecoder('utf-8', { fatal: true }).decode(b), release_id: id };
          } catch {
            throw tampered('page_utf8');
          }
        },
        async readFact(factId): Promise<FactRecord> {
          const facts = await loadFacts();
          if (!Object.hasOwn(facts, factId)) throw new KwError('E_FACT_UNKNOWN');
          return parseFactRecord(facts[factId]);
        },
        listFiles: () => rel.files.map((f) => ({ path: f.path, bytes: f.bytes })),
        async readAllFacts() {
          const facts = await loadFacts();
          const out: Record<string, FactRecord> = {};
          for (const k of Object.keys(facts)) out[k] = parseFactRecord(facts[k]);
          return out;
        },
        close: async () => undefined,
      };
    },
  };
}

// --------------------------------------------------------------------------------------------
// 镜像来源记录(§20.4 第 3 / 5 步)
// --------------------------------------------------------------------------------------------

export type MirrorOrigin = {
  v: 1;
  target_id: string;
  corpus_class: CorpusClass;
  remote_commit_seq: number;
  installed: Anchor | null;
  previous: Anchor | null;
};

export const originPath = (stateDir: string): string => `${stateDir}/mirror-origin.json`;

function parseAnchorOrNull(x: unknown): Anchor | null {
  if (x === null) return null;
  const v = assertHeadShape({
    pointer: { v: 1, ...(x as object), commit_seq: 1 },
    history: [x],
  });
  return anchorOf(v.history[0] as Anchor);
}

/** 读来源记录:缺失 -> null;不可解析或形状不符 -> `E_STORE_CORRUPT{reason:'mirror_origin'}`。 */
export async function readOrigin(fs: FsPort, stateDir: string): Promise<MirrorOrigin | null> {
  let b: Uint8Array | null;
  try {
    b = await readSmallFile(fs, originPath(stateDir));
  } catch {
    throw corrupt('mirror_origin');
  }
  if (b === null) return null;
  try {
    const o = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(b)) as Record<
      string,
      unknown
    >;
    if (
      Object.keys(o).sort().join(',') !==
        'corpus_class,installed,previous,remote_commit_seq,target_id,v' ||
      o['v'] !== 1 ||
      typeof o['target_id'] !== 'string' ||
      (o['corpus_class'] !== 'fixture' && o['corpus_class'] !== 'real') ||
      typeof o['remote_commit_seq'] !== 'number' ||
      !Number.isSafeInteger(o['remote_commit_seq']) ||
      (o['remote_commit_seq'] as number) < 0
    )
      throw new Error('shape');
    return {
      v: 1,
      target_id: o['target_id'],
      corpus_class: o['corpus_class'],
      remote_commit_seq: o['remote_commit_seq'] as number,
      installed: parseAnchorOrNull(o['installed']),
      previous: parseAnchorOrNull(o['previous']),
    };
  } catch {
    throw corrupt('mirror_origin');
  }
}

async function writeOrigin(
  fs: FsPort,
  stateDir: string,
  o: MirrorOrigin,
  nonce: string,
): Promise<void> {
  await mkdirs(fs, stateDir);
  const tmp = `${originPath(stateDir)}.tmp-${nonce}`;
  await writeNewFile(fs, tmp, utf8(canonicalJson(o)));
  await fs.rename(tmp, originPath(stateDir));
  await fs.fsyncDir(stateDir);
}

async function exists(fs: FsPort, p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch (e) {
    if (e instanceof FsNotFoundError) return false;
    throw e;
  }
}

async function dirEmpty(fs: FsPort, p: string): Promise<boolean> {
  if (!(await exists(fs, p))) return true;
  const h = await fs.opendir(p);
  try {
    return (await h.readdir()).length === 0;
  } finally {
    await h.close();
  }
}

// --------------------------------------------------------------------------------------------
// pull
// --------------------------------------------------------------------------------------------

export type PullPoint = 'during_pull' | 'during_mirror_install';

export type PullDeps = {
  source: ReleaseSource;
  init: RemoteInitReader;
  /** 连接前的全部闸(开门表、真语料、审批、凭证);抛即零连接。由远端编排注入。 */
  beforeConnect(): void;
  want: { project: string; corpusClass: CorpusClass; backend: 'ssh' | 'cloudflare' };
  /** 镜像 = `storage.local.root` 上的 local 布局。 */
  mirror: LocalTargetDeps;
  /** `data_dir/state`:来源记录与 build.lock 所在目录。 */
  stateDir: string;
  lock: Omit<OwnedLockOptions, 'fs' | 'clock' | 'path' | 'timeoutMs'>;
  /** 测试注入点(`during_pull`:头已固定、取文件之前;`during_mirror_install`:来源记录已写、本机指针未换)。生产不传。 */
  hook?: (p: PullPoint) => Promise<void>;
};

export type PullResult =
  | { kind: 'empty' }
  | { kind: 'noop'; installed: Anchor }
  | { kind: 'installed'; installed: Anchor; previous: Anchor | null };

/** 本机指针实际指向且核验通过的版本元组(§20.4 第 5 步的 `previous`);核验不过 -> null。 */
async function verifiedLocal(d: PullDeps, ptr: Pointer | null): Promise<Anchor | null> {
  if (ptr === null) return null;
  const l = layout(d.mirror.root);
  try {
    const b = await readSmallFile(d.mirror.fs, `${l.release(ptr.release_id)}/RELEASE.json`);
    if (b === null) return null;
    const rel = parseAnchoredRelease(b, anchorOf(ptr));
    await verifyPrefix(d.mirror.fs, l.release(ptr.release_id), rel);
    return anchorOf(ptr);
  } catch {
    return null;
  }
}

/**
 * `kw pull`(含构建内同步,§20.4):持 `data_dir/state/build.lock`(`lockHeld` = 构建内复用已持有的锁)。
 * 顺序:闸 → 读远端头**一次** → 归属与类别 → 对照来源记录 → 只取清单列出的文件 → 落位 → 写来源记录 → 本机条件写。
 * 本机指针线性化之前失败:本机指针不变;之后失败按 §11.4(`E_COMMIT_UNKNOWN`)。
 */
export async function pullMirror(d: PullDeps, o: { lockHeld?: boolean } = {}): Promise<PullResult> {
  d.beforeConnect();
  let lock: { release(): Promise<void> } | null = null;
  if (o.lockHeld !== true) {
    await mkdirs(d.mirror.fs, d.stateDir);
    try {
      // MUTATION-ANCHOR: M-RS-PULL-LOCK
      lock = await acquireOwnedLock({
        ...d.lock,
        fs: d.mirror.fs,
        clock: d.mirror.clock,
        path: `${d.stateDir}/build.lock`,
        timeoutMs: 0,
      });
    } catch (e) {
      if (isKwError(e, 'E_LOCK_TIMEOUT')) throw new KwError('E_BUILD_LOCKED');
      throw e;
    }
  }
  try {
    return await pullLocked(d);
  } finally {
    if (lock !== null) await lock.release();
  }
}

async function pullLocked(d: PullDeps): Promise<PullResult> {
  const fs = d.mirror.fs;
  checkInit(await d.init.readInit(), d.want);
  // MUTATION-ANCHOR: M-RS-PULL-PIN
  const view: HeadView = assertHeadShape(await d.source.readHead());
  const seq = view.history.length;
  const remote = view.pointer === null ? null : anchorOf(view.pointer);

  const origin = await readOrigin(fs, d.stateDir);
  const local = createLocalPublishTarget(d.mirror);
  const localHead = await local.pointer.read();
  const l = layout(d.mirror.root);
  if (origin === null) {
    // 非空而无来源记录(例如从 local 切过来)-> 须换新目录
    // MUTATION-ANCHOR: M-RS-MIRROR-FOREIGN
    if (localHead.pointer !== null || !(await dirEmpty(fs, l.releases)))
      throw corrupt('mirror_foreign');
  } else {
    if (origin.target_id !== d.source.targetId) throw corrupt('target_changed');
    if (origin.corpus_class !== d.want.corpusClass)
      throw new KwError('E_BACKEND_UNAVAILABLE', { reason: 'corpus_class' });
    // MUTATION-ANCHOR: M-RS-PULL-REGRESS
    if (remote === null) {
      if (origin.installed !== null) throw corrupt('remote_regressed');
    } else if (
      seq < origin.remote_commit_seq ||
      (seq === origin.remote_commit_seq && !sameAnchor(remote, origin.installed)) ||
      (seq > origin.remote_commit_seq &&
        origin.installed !== null &&
        cmpKey(keyOf(remote), keyOf(origin.installed)) <= 0)
    )
      throw corrupt('remote_regressed');
  }

  if (remote === null) {
    if (localHead.pointer !== null) throw corrupt('remote_regressed');
    if (origin === null)
      await writeOrigin(fs, d.stateDir, originOf(d, 0, null, null), d.mirror.newNonce());
    return { kind: 'empty' };
  }
  if (localHead.pointer !== null && sameAnchor(anchorOf(localHead.pointer), remote))
    return { kind: 'noop', installed: remote };

  await d.hook?.('during_pull');
  const rendered = await fetchRelease(d.source, remote);
  const rel = rendered.release;
  const previous = await verifiedLocal(d, localHead.pointer);

  await local.repair();
  const dir = l.release(rel.release_id);
  let proof;
  if (await exists(fs, dir)) {
    // 崩溃残留:目录已在而指针未换 -> 按清单重核完整集合、摘要与元组,完全相同才续做;不同即拒且不覆盖
    proof = await verifyPrefix(fs, dir, rel);
    await sealReadOnly(fs, dir);
  } else {
    await local.writePrefix(rendered);
    proof = await local.verify(rel.release_id, rel);
  }
  await writeOrigin(fs, d.stateDir, originOf(d, seq, remote, previous), d.mirror.newNonce());
  await d.hook?.('during_mirror_install');

  const head = await local.pointer.read();
  if (head.pointer !== null && sameAnchor(anchorOf(head.pointer), remote))
    return { kind: 'noop', installed: remote };
  const next: Pointer = { v: 1, ...remote, commit_seq: (head.pointer?.commit_seq ?? 0) + 1 };
  let r;
  try {
    r = await local.pointer.commit(head, next, proof);
  } catch (e) {
    if (e instanceof PostLinearizationError)
      throw new KwError('E_COMMIT_UNKNOWN', { reason: 'mirror' });
    throw e;
  }
  if (r.fact !== 'applied') throw new KwError('E_CAS_EXHAUSTED', { reason: 'mirror' });
  return { kind: 'installed', installed: remote, previous };
}

function originOf(
  d: PullDeps,
  seq: number,
  installed: Anchor | null,
  previous: Anchor | null,
): MirrorOrigin {
  return {
    v: 1,
    target_id: d.source.targetId,
    corpus_class: d.want.corpusClass,
    remote_commit_seq: seq,
    installed,
    previous,
  };
}

/**
 * 镜像读者(§20.4,M-RS-MIRROR-ORIGIN):打开版本前核来源记录的目标身份,且本机指针元组须是记录里的
 * `installed` 或 `previous`;否则 `E_STORE_CORRUPT{reason:'mirror_foreign' | 'mirror_origin'}`。读者从不直接读远端、从不自动同步。
 */
export function createMirrorReader(d: {
  inner: ReleaseReader;
  fs: FsPort;
  stateDir: string;
  mirror: LocalTargetDeps;
  targetId: string;
}): ReleaseReader {
  return {
    async open(opts) {
      const origin = await readOrigin(d.fs, d.stateDir);
      // MUTATION-ANCHOR: M-RS-MIRROR-ORIGIN
      if (origin === null || origin.target_id !== d.targetId) throw corrupt('mirror_foreign');
      const ptr = (await createLocalPublishTarget(d.mirror).pointer.read()).pointer;
      if (
        ptr !== null &&
        !sameAnchor(anchorOf(ptr), origin.installed) &&
        !sameAnchor(anchorOf(ptr), origin.previous)
      )
        throw corrupt('mirror_origin');
      return d.inner.open(opts);
    },
  };
}
