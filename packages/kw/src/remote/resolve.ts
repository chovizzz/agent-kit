/**
 * KW6 远端公共编排的纯判定(零 IO):读头结构校验(§20.6 / §20.14 第 2 条)、基版绑定(§20.1 I6)、
 * 提交结果不确定时的重读判定(§20.7)、归属记录与语料类别核对(I9 / §20.13 第 3 条)。
 * 发布者、`pull`、只读读者共用这一份;各后端不各写一套。
 */
import { KwError } from '../ports/errors.js';
import type { Anchor, Key, Pointer } from '../ports/release.js';
import type { HeadView, OwnerBuckets, RemoteInitView } from '../ports/remote.js';
import { isSafeId } from '../publish/layout.js';
import { cmpKey, keyOf, staleCheck } from '../publish/order.js';

const SHA = /^[0-9a-f]{64}$/;
const isNat = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const corrupt = (reason: string): KwError => new KwError('E_STORE_CORRUPT', { reason });

export const anchorOf = (x: Anchor): Anchor => ({
  release_id: x.release_id,
  generation: x.generation,
  revision: x.revision,
  release_sha256: x.release_sha256,
});

/** 两个元组逐字段相等(`null` 只等于 `null`)。 */
export function sameAnchor(a: Anchor | null, b: Anchor | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.release_id === b.release_id &&
    a.generation === b.generation &&
    a.revision === b.revision &&
    a.release_sha256 === b.release_sha256
  );
}

function isAnchorShape(x: unknown): x is Anchor {
  if (typeof x !== 'object' || x === null) return false;
  const o = x as Record<string, unknown>;
  return (
    typeof o['release_id'] === 'string' &&
    isSafeId(o['release_id']) &&
    isNat(o['generation']) &&
    isNat(o['revision']) &&
    typeof o['release_sha256'] === 'string' &&
    SHA.test(o['release_sha256'])
  );
}

/**
 * 读头结构校验(§20.6,读者 / 发布者 / pull 共用):`history` 必须存在;长度 = `pointer.commit_seq`;
 * 末项逐字段等于指针元组;`(generation, revision)` 严格递增;`release_id` 不重复;指针为空当且仅当历史为空。
 * 任一不符 -> `E_STORE_CORRUPT{reason:'head_shape'}`。返回只含已核对字段的新对象(之后只用它)。
 */
export function assertHeadShape(h: { pointer: unknown; history?: unknown }): HeadView {
  const hist = h.history;
  // MUTATION-ANCHOR: M-RS-HEAD-SHAPE
  if (!Array.isArray(hist)) throw corrupt('head_shape');
  const history: Anchor[] = [];
  const ids = new Set<string>();
  for (const a of hist as unknown[]) {
    if (!isAnchorShape(a)) throw corrupt('head_shape');
    const prev = history[history.length - 1];
    if (prev !== undefined && cmpKey(keyOf(a), keyOf(prev)) <= 0) throw corrupt('head_shape');
    if (ids.has(a.release_id)) throw corrupt('head_shape');
    ids.add(a.release_id);
    history.push(Object.freeze(anchorOf(a)));
  }
  const p = h.pointer;
  if (p === null) {
    if (history.length !== 0) throw corrupt('head_shape');
    return Object.freeze({ pointer: null, history: Object.freeze(history) });
  }
  if (typeof p !== 'object') throw corrupt('head_shape');
  const o = p as Record<string, unknown>;
  const seq = o['commit_seq'];
  const keys = Object.keys(o).sort().join(',');
  if (
    keys !== 'commit_seq,generation,release_id,release_sha256,revision,v' ||
    o['v'] !== 1 ||
    !isNat(seq) ||
    seq !== history.length ||
    !isAnchorShape(o) ||
    !sameAnchor(anchorOf(o), history[history.length - 1] ?? null)
  )
    throw corrupt('head_shape');
  const pointer: Pointer = Object.freeze({ v: 1, ...anchorOf(o), commit_seq: seq });
  return Object.freeze({ pointer, history: Object.freeze(history) });
}

/**
 * 对象式存放端的 `current` 文档(§20.6 `{v:1, pointer, history}`,规范 JSON)-> 校验过的读头。
 * 文档缺失而 `initialized` 在 -> `E_STORE_CORRUPT{reason:'current_lost'}`(指针缺失不得当首次创建,CF09)。
 */
export function parseCurrentDoc(bytes: Uint8Array | null, initialized: boolean): HeadView {
  if (bytes === null) {
    // MUTATION-ANCHOR: M-RS-CURRENT-LOST
    if (initialized) throw corrupt('current_lost');
    return Object.freeze({ pointer: null, history: Object.freeze([]) });
  }
  let j: unknown;
  try {
    j = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw corrupt('head_shape');
  }
  if (typeof j !== 'object' || j === null || Array.isArray(j)) throw corrupt('head_shape');
  const o = j as Record<string, unknown>;
  if (Object.keys(o).sort().join(',') !== 'history,pointer,v' || o['v'] !== 1)
    throw corrupt('head_shape');
  return assertHeadShape({ pointer: o['pointer'], history: o['history'] });
}

/** 历史的提交序高水位(严格递增,故即末项)。 */
export function historyHighWater(view: HeadView): Key | null {
  const last = view.history[view.history.length - 1];
  return last === undefined ? null : keyOf(last);
}

/** I8(§20.1):远端版本与历史的大小上限。各后端共用,假件与真后端都不替公共编排做这道检查。 */
export const REMOTE_LIMITS = Object.freeze({
  fileBytes: 16 * 1024 * 1024,
  releaseFiles: 20000,
  releaseBytes: 512 * 1024 * 1024,
  history: 1000,
});

const capability = (reason: 'too_large' | 'history_full', what?: string): KwError =>
  new KwError('E_BACKEND_CAPABILITY', what === undefined ? { reason } : { reason, limit: what });

/**
 * I8 版本大小(上传前):待上传的全部对象(含 `RELEASE.json`)逐个 ≤ 16 MiB,个数 ≤ 20000,合计 ≤ 512 MiB。
 * 超限 -> `E_BACKEND_CAPABILITY{reason:'too_large'}`。只看字节长度,不读内容。
 */
export function checkReleaseSize(
  files: readonly { readonly bytes: { readonly length: number } }[],
): void {
  // MUTATION-ANCHOR: M-RS-I8-FILES
  if (files.length > REMOTE_LIMITS.releaseFiles) throw capability('too_large', 'files');
  let total = 0;
  for (const f of files) {
    const n = f.bytes.length;
    // MUTATION-ANCHOR: M-RS-I8-FILE-BYTES
    if (!Number.isSafeInteger(n) || n < 0 || n > REMOTE_LIMITS.fileBytes)
      throw capability('too_large', 'file_bytes');
    total += n;
  }
  // MUTATION-ANCHOR: M-RS-I8-RELEASE-BYTES
  if (total > REMOTE_LIMITS.releaseBytes) throw capability('too_large', 'release_bytes');
}

/**
 * I8 历史上限:再提交一次后的历史长度须 ≤ 1000(第 1000 次可提交;已有 1000 条即拒)。
 * 分配之前、上传之前、提交处各核一次;超限 -> `E_BACKEND_CAPABILITY{reason:'history_full'}`。
 */
export function checkHistoryRoom(view: HeadView): void {
  // MUTATION-ANCHOR: M-RS-I8-HISTORY
  if (view.history.length >= REMOTE_LIMITS.history) throw capability('history_full');
}

export type BaseVerdict = 'ok' | 'base_moved' | 'stale_key';

/**
 * 基版绑定(§20.1 I6,`base_bound`):当前指针元组 ≠ `base` -> `base_moved`;相符而 `next` 不严格大于当前与历史高水位
 * -> `stale_key`。两者同时成立一律 `base_moved`(预检、条件写失败、重读判定三处同一次序)。
 */
export function baseCheck(base: Anchor | null, view: HeadView, next: Key): BaseVerdict {
  const cur = view.pointer === null ? null : anchorOf(view.pointer);
  // MUTATION-ANCHOR: M-RS-BASE-BIND
  if (!sameAnchor(base, cur)) return 'base_moved';
  if (staleCheck(next, historyHighWater(view))) return 'stale_key';
  return 'ok';
}

export type Uncertain = 'applied' | 'not_applied' | 'resend' | 'unknown';

/**
 * 提交响应不确定后的重读判定(§20.7,单一纯函数):
 *  - `next` 元组在已提交历史里 -> `applied`;
 *  - 不在,且原期望条件(读头时的指针)已不成立 -> `not_applied`;
 *  - 不在,且原条件仍成立 -> `resend`(调用方至多重发 2 次,之后 `unknown`);
 *  - 重读失败(`view = null`)-> `unknown`。
 * 「不确定有粘性」:重发收到的条件失败也必须回到这里判,不直接走 base_moved / stale_key。
 */
export function resolveUncertain(
  view: HeadView | null,
  next: Anchor,
  expected: Pointer | null,
): Uncertain {
  if (view === null) return 'unknown';
  // MUTATION-ANCHOR: M-RS-RESOLVE
  if (view.history.some((a) => sameAnchor(a, anchorOf(next)))) return 'applied';
  const still =
    expected === null
      ? view.pointer === null
      : view.pointer !== null &&
        view.pointer.commit_seq === expected.commit_seq &&
        sameAnchor(anchorOf(view.pointer), anchorOf(expected));
  return still ? 'resend' : 'not_applied';
}

export type CorpusClass = 'fixture' | 'real';

/** `checkInit` 的期望:项目、类别、后端,以及 cloudflare 的两个桶名(ssh 为 null)。 */
export type InitWant = {
  readonly project: string;
  readonly corpusClass: CorpusClass;
  readonly backend: 'ssh' | 'cloudflare';
  readonly buckets: OwnerBuckets | null;
};

/**
 * 撤销记录(§20.13 第 8 条):版本端有 `revoked` -> `E_REMOTE_REVOKED`。判定在归属核对(`checkOwner`)之后、
 * `ready` 与分配记录完整性之前(§20.13b 第 3 条);只看是否存在,不解析内容(内容损坏同样拒)。
 */
export function assertNotRevoked(revoked: boolean): void {
  // MUTATION-ANCHOR: M-RC-REVOKED-GATE
  if (revoked) throw new KwError('E_REMOTE_REVOKED');
}

/**
 * 版本端 `owner` 记录(I9;§20.13 第 3 条增 `corpus_class`)。形状封闭:`{v:1, project, proto, corpus_class}`,
 * cloudflare 另有 `bucket` / `auth_bucket`。类别核对先于其余完整性判定(§20.13 第 10 条:类别记录 → 存储完整性)。
 *  - 无 owner:存放端非空 -> `E_STORE_CORRUPT{reason:'not_owned'}`;空 -> `E_STORE_CORRUPT{reason:'not_initialized'}`(只有 setup 能建);
 *  - 类别缺键 / 取值不认识 / 与配置类别不等 -> `E_BACKEND_UNAVAILABLE{reason:'corpus_class'}`;
 *  - 项目不符 -> `E_STORE_CORRUPT{reason:'not_owned'}`;其余形状不符 -> `E_STORE_CORRUPT{reason:'owner_shape'}`;
 *  - cloudflare:`bucket` / `auth_bucket` 的取值与部署配置不符 -> `E_STORE_CORRUPT{reason:'not_owned'}`(6b2;
 *    装配漏给配置桶名 -> `E_INTERNAL{reason:'owner_buckets'}`)。
 * 不看 `ready` 与撤销记录:发布、`pull` 经 `checkInit`;撤销清除(6r2)只核归属,在已撤销、已删 `ready` 的命名空间上也可用。
 */
export function checkOwner(owner: Uint8Array | null, nonEmpty: boolean, want: InitWant): void {
  if (owner === null) throw corrupt(nonEmpty ? 'not_owned' : 'not_initialized');
  let j: unknown;
  try {
    j = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(owner));
  } catch {
    throw corrupt('owner_shape');
  }
  if (typeof j !== 'object' || j === null || Array.isArray(j)) throw corrupt('owner_shape');
  const o = j as Record<string, unknown>;
  assertCorpusClass(o['corpus_class'], want.corpusClass);
  const keys = Object.keys(o).sort().join(',');
  const shape =
    want.backend === 'ssh'
      ? 'corpus_class,project,proto,v'
      : 'auth_bucket,bucket,corpus_class,project,proto,v';
  if (o['project'] !== want.project) throw corrupt('not_owned');
  if (keys !== shape || o['v'] !== 1 || o['proto'] !== 1) throw corrupt('owner_shape');
  if (want.backend === 'cloudflare') {
    const b = want.buckets;
    if (b === null) throw new KwError('E_INTERNAL', { reason: 'owner_buckets' });
    // MUTATION-ANCHOR: M-RS-OWNER-BUCKETS
    if (o['bucket'] !== b.bucket || o['auth_bucket'] !== b.authBucket) throw corrupt('not_owned');
  }
}

/** I9:`ready` 缺 -> `E_STORE_CORRUPT{reason:'not_ready'}`(只有 setup 可续做)。 */
export function checkReady(ready: boolean): void {
  if (!ready) throw corrupt('not_ready');
}

/**
 * 发布者与 `pull` 共用的命名空间核对(I9 + §20.13 第 8 条),次序(§20.13b 第 3 条):
 * 归属(`checkOwner`:类别、项目、形状、桶名)→ 撤销记录 → `ready`。
 *  - 归属不符时不调 `readRevoked`:不属于本目标的存放端不再读别的对象;
 *  - 有撤销记录 -> `E_REMOTE_REVOKED`(先于 `ready` 与分配记录完整性);
 *  - `ready` 缺 -> `E_STORE_CORRUPT{reason:'not_ready'}`。
 * Worker 用 `checkOwner` 与 `checkReady`,撤销记录按 §20.15 第 2 条自己的次序判。
 */
export async function checkInit(init: RemoteInitView, want: InitWant): Promise<void> {
  // MUTATION-ANCHOR: M-RC-REVOKED-AFTER-OWNER
  checkOwner(init.owner, init.nonEmpty, want);
  assertNotRevoked(await init.readRevoked());
  checkReady(init.ready);
}

/**
 * 语料类别核对(§20.13 第 3 条):`owner.corpus_class` = 配置类别 = 快照清单(或 pending)类别。
 * 缺键、取值不认识、不相等 -> `E_BACKEND_UNAVAILABLE{reason:'corpus_class'}`。
 */
export function assertCorpusClass(
  ownerClass: unknown,
  configClass: CorpusClass,
  snapshotClass?: string,
): void {
  // MUTATION-ANCHOR: M-RC-CLASS-OWNER
  if ((ownerClass !== 'fixture' && ownerClass !== 'real') || ownerClass !== configClass)
    throw new KwError('E_BACKEND_UNAVAILABLE', { reason: 'corpus_class' });
  // MUTATION-ANCHOR: M-RC-CLASS-SNAPSHOT
  if (snapshotClass !== undefined && snapshotClass !== ownerClass)
    throw new KwError('E_BACKEND_UNAVAILABLE', { reason: 'corpus_class' });
}
