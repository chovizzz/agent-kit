/**
 * 对象后端(§20.6)的发布端口实现:版本前缀声明、条件上传、读回核验、单对象 `current` 条件写、探针、分配记录。
 * 只依赖 `ObjectStore` 端口;发布状态机与准入在公共编排(`publish/orchestrate.ts`、`remote/orchestrate.ts`)。
 * 所有写都是条件写;每个实例在第一次依赖条件写的操作之前跑一次探针,提交成功后下次发布重新探。
 */
import { KwError, isKwError } from '../ports/errors.js';
import type { Clock } from '../ports/fs.js';
import type { Anchor, Pointer, ReleaseJson, RenderedRelease } from '../ports/release.js';
import type {
  OwnerBuckets,
  RemoteAllocStore,
  RemoteBackend,
  RemoteHead,
  RemotePublishTarget,
} from '../ports/remote.js';
import { createCondTokens } from '../publish/commit.js';
import { isSafeId } from '../publish/layout.js';
import { cmpKey, keyOf } from '../publish/order.js';
import { releasePathsOk } from '../publish/release-path.js';
import {
  parseReleaseJson,
  recomputeReleaseSha,
  sameReleaseTuple,
} from '../publish/release-json.js';
import { PostLinearizationError } from '../publish/types.js';
import type { VerifiedRelease } from '../publish/types.js';
import { anchorOf } from '../remote/resolve.js';
import { normalizeStorageEndpoint } from '../util/endpoint.js';
import { canonicalJson, sha256Hex, utf8 } from '../util/hash.js';
import { KEYS, claimKey, releasePrefix, versionKey } from './port.js';
import type { ObjectStore, ObjectWrite } from './port.js';
import {
  createObjectInitReader,
  createObjectReleaseSource,
  readCurrent,
} from './release-source.js';
import { createS3ObjectStore } from './s3.js';
import type { HttpSend } from './s3.js';

export type ObjectDiag = { orphans: string[] };

export type ObjectBackendDeps = {
  store: ObjectStore;
  /** 稳定的目标身份(证明与镜像来源记录绑它);不含凭证。 */
  targetId: string;
  destination: RemoteBackend['destination'];
  /** `owner` 记录里桶名应有的取值(配置的版本桶与授权桶)。 */
  ownerBuckets: OwnerBuckets;
  credentialsPresent: () => boolean;
  /** 探针键用:须跨进程唯一,撞上旧探针对象会被判成条件写不可用。 */
  newNonce: () => string;
};

const capability = (): KwError =>
  new KwError('E_BACKEND_CAPABILITY', { reason: 'no_conditional_write' });
const tampered = (reason: string): KwError => new KwError('E_RELEASE_TAMPERED', { reason });
const unconfirmed = (reason: string): KwError => new KwError('E_BACKEND_IO', { reason });

const equalBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * 条件写探针(§20.6):P1 创建 -> 再次 P1 须前置条件失败 -> 正确标签 P2 -> 过期标签 P2 须前置条件失败 -> 读回。
 * 任一步不符(含本该被条件挡下的写报鉴权失败)-> `E_BACKEND_CAPABILITY{no_conditional_write}`。探针对象不删。
 */
export async function probeConditionalWrite(store: ObjectStore, nonce: string): Promise<void> {
  const key = `${KEYS.probePrefix}${nonce}`;
  const body = (n: number): Uint8Array => utf8(`probe ${nonce} ${n}`);
  const mustApply = (w: ObjectWrite): void => {
    if (w.fact === 'unknown') throw unconfirmed('probe_unconfirmed');
    if (w.fact !== 'applied') throw capability();
  };
  const mustFail = async (f: () => Promise<ObjectWrite>): Promise<void> => {
    let w: ObjectWrite;
    try {
      w = await f();
    } catch (e) {
      if (isKwError(e, 'E_BACKEND_IO') && e.detail['reason'] === 'auth') throw capability();
      throw e;
    }
    if (w.fact === 'unknown') throw unconfirmed('probe_unconfirmed');
    // MUTATION-ANCHOR: M-OBJ-PROBE
    if (w.fact !== 'precondition_failed') throw capability();
  };
  mustApply(await store.createIfAbsent(key, body(1)));
  await mustFail(() => store.createIfAbsent(key, body(2)));
  const first = await store.get(key);
  if (first === null) throw capability();
  mustApply(await store.replaceIfMatch(key, first.etag, body(3)));
  await mustFail(() => store.replaceIfMatch(key, first.etag, body(4)));
  const back = await store.get(key);
  if (back === null || !equalBytes(back.bytes, body(3))) throw capability();
}

export function createObjectBackend(d: ObjectBackendDeps): RemoteBackend<ObjectDiag> {
  const { store, targetId } = d;
  const source = createObjectReleaseSource(store, targetId);
  const tokens = createCondTokens<{
    etag: string | null;
    history: readonly Anchor[];
    marker: boolean;
  }>();
  const allocTokens = createCondTokens<string | null>();
  /** 本实例 `verify` 签发的证明(私有登记,按对象身份查)。 */
  const proofs = new WeakMap<object, { targetId: string; anchor: Anchor }>();
  const unverified = new Set<string>();
  let probed = false;

  async function probe(): Promise<void> {
    if (probed) return;
    await probeConditionalWrite(store, d.newNonce());
    probed = true;
  }

  /** P1 写一个对象;已存在或结果不确定时读回,字节相同才算成功(自己的重试),绝不覆盖。 */
  async function putNew(key: string, bytes: Uint8Array): Promise<'same' | 'differs'> {
    const w = await store.createIfAbsent(key, bytes);
    if (w.fact === 'applied') return 'same';
    const have = await store.get(key);
    if (have === null) throw unconfirmed('write_unconfirmed');
    return equalBytes(have.bytes, bytes) ? 'same' : 'differs';
  }

  /** 「曾提交」标记:只在指针建成之后以「不存在」条件写;已在即完成。 */
  async function ensureMarker(): Promise<void> {
    const w = await store.createIfAbsent(KEYS.initialized, utf8(canonicalJson({ v: 1 })));
    if (w.fact === 'unknown' && (await store.get(KEYS.initialized)) === null)
      throw unconfirmed('marker_unconfirmed');
  }

  async function verifyStored(id: string, expected: ReleaseJson): Promise<VerifiedRelease> {
    const pre = releasePrefix(id);
    const listed = (await store.list(pre)).map((k) => k.slice(pre.length));
    const relObj = await store.get(versionKey(id, 'RELEASE.json'));
    if (relObj === null) throw tampered('no_release_json');
    const rel = parseReleaseJson(relObj.bytes);
    if (
      recomputeReleaseSha(rel) !== rel.release_sha256 ||
      !sameReleaseTuple(rel, anchorOf(expected))
    )
      throw tampered('release_sha256');
    const want = new Set(['RELEASE.json', ...rel.files.map((f) => f.path)]);
    // MUTATION-ANCHOR: M-RS-VERIFY-REMOTE
    if (listed.length !== want.size || listed.some((p) => !want.has(p))) throw tampered('file_set');
    for (const e of rel.files) {
      const o = await store.get(versionKey(id, e.path));
      if (o === null || o.bytes.length !== e.bytes || sha256Hex(o.bytes) !== e.sha256)
        throw tampered('file_digest');
    }
    const proof = Object.freeze({
      release_id: rel.release_id,
      release_sha256: rel.release_sha256,
    });
    proofs.set(proof, { targetId, anchor: anchorOf(rel) });
    return proof as unknown as VerifiedRelease;
  }

  function assertProof(proof: VerifiedRelease, next: Pointer): void {
    const meta = typeof proof === 'object' && proof !== null ? proofs.get(proof) : undefined;
    // MUTATION-ANCHOR: M-RS-PROOF-TARGET
    if (
      meta === undefined ||
      meta.targetId !== targetId ||
      meta.anchor.release_id !== next.release_id ||
      meta.anchor.release_sha256 !== next.release_sha256 ||
      meta.anchor.generation !== next.generation ||
      meta.anchor.revision !== next.revision
    )
      throw new KwError('E_INTERNAL', { reason: 'proof' });
  }

  const target: RemotePublishTarget<ObjectDiag> = {
    targetId,

    async repair() {
      const cur = await readCurrent(store);
      if (cur.view.pointer !== null && !cur.marker) {
        await probe();
        // MUTATION-ANCHOR: M-OBJ-MARKER-REPAIR
        await ensureMarker();
      }
      const committed = new Set(cur.view.history.map((a) => a.release_id));
      const claimed = (await store.list(KEYS.claimsPrefix)).map((k) =>
        k.slice(KEYS.claimsPrefix.length),
      );
      return { diagnostics: { orphans: claimed.filter((id) => !committed.has(id)).sort() } };
    },

    async writePrefix(release: RenderedRelease) {
      const id = release.release.release_id;
      if (!isSafeId(id)) throw new KwError('E_RENDER_INCONSISTENT', { reason: 'release_id' });
      // MUTATION-ANCHOR: M-RS-PATH-GRAMMAR
      if (!releasePathsOk(release.files.map((f) => f.path)))
        throw new KwError('E_RENDER_INCONSISTENT', { reason: 'path_grammar' });
      await probe();
      const exists = (): KwError => new KwError('E_RELEASE_EXISTS', { release_id: id });
      // 单键排他的前缀声明先于任何版本对象:两份不同清单同 ID,后到者一个对象都写不进
      // MUTATION-ANCHOR: M-OBJ-CLAIM
      if ((await putNew(claimKey(id), utf8(release.release.release_sha256))) !== 'same')
        throw exists();
      // RELEASE.json 最后传
      const ordered = [...release.files].sort(
        (a, b) => Number(a.path === 'RELEASE.json') - Number(b.path === 'RELEASE.json'),
      );
      for (const f of ordered) {
        // MUTATION-ANCHOR: M-OBJ-NOCLOBBER
        if ((await putNew(versionKey(id, f.path), f.bytes)) !== 'same') throw exists();
      }
      unverified.add(id);
    },

    async verify(releaseId, expected) {
      if (!unverified.delete(releaseId))
        throw new KwError('E_INTERNAL', { reason: 'verify_without_write' });
      return verifyStored(releaseId, expected);
    },

    pointer: {
      async read(): Promise<RemoteHead> {
        const cur = await readCurrent(store);
        return Object.freeze({
          pointer: cur.view.pointer,
          history: cur.view.history,
          cond: tokens.mint({ etag: cur.etag, history: cur.view.history, marker: cur.marker }),
        });
      },
      async highWater() {
        const last = (await readCurrent(store)).view.history.at(-1);
        return last === undefined ? null : keyOf(last);
      },
      async commit(head, next, proof) {
        const seen = tokens.redeem(head.cond);
        assertProof(proof, next);
        const last = seen.history.at(-1);
        // I5:只接受严格更大的元组,提交序号接着历史
        if (
          next.commit_seq !== seen.history.length + 1 ||
          (last !== undefined && cmpKey(keyOf(next), keyOf(last)) <= 0)
        )
          return { fact: 'not_applied' };
        await probe();
        const doc = utf8(
          canonicalJson({ v: 1, pointer: next, history: [...seen.history, anchorOf(next)] }),
        );
        // MUTATION-ANCHOR: M-RS-REMOTE-CAS
        const w =
          seen.etag === null
            ? await store.createIfAbsent(KEYS.current, doc)
            : await store.replaceIfMatch(KEYS.current, seen.etag, doc);
        if (w.fact === 'unknown') return { fact: 'unknown' };
        if (w.fact !== 'applied') return { fact: 'not_applied' };
        probed = false;
        if (!seen.marker) {
          try {
            await ensureMarker();
          } catch (e) {
            // 指针已变:收尾失败按 committed_unconfirmed,下一次发布补写
            throw new PostLinearizationError(e);
          }
        }
        return { fact: 'applied' };
      },
    },
  };

  const alloc: RemoteAllocStore = {
    async read() {
      const o = await store.get(KEYS.alloc);
      return { record: o?.bytes ?? null, cond: allocTokens.mint(o?.etag ?? null) };
    },
    async write(cond, bytes) {
      const etag = allocTokens.redeem(cond);
      await probe();
      // MUTATION-ANCHOR: M-OBJ-ALLOC-COND
      const w =
        etag === null
          ? await store.createIfAbsent(KEYS.alloc, bytes)
          : await store.replaceIfMatch(KEYS.alloc, etag, bytes);
      if (w.fact === 'unknown') return { fact: 'unknown' };
      return { fact: w.fact === 'applied' ? 'applied' : 'not_applied' };
    },
  };

  return {
    kind: 'cloudflare',
    target,
    source,
    init: createObjectInitReader(store),
    alloc,
    destination: d.destination,
    ownerBuckets: d.ownerBuckets,
    credentialsPresent: d.credentialsPresent,
  };
}

export type CloudflareConfig = {
  /** 账号的 S3 接口 `https` origin(无路径)。 */
  endpoint: string;
  bucket: string;
  /** 审批里的 `account`(账号标识)。 */
  accountId: string;
  accessKeyId: string | undefined;
  secretAccessKey: string | undefined;
};

const BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

/**
 * 配置 -> 对象原语与绑定。审批目的地由**实际连接的** origin 加桶名推出,不另外接收(§20.9);
 * endpoint / 桶名不合形状即拒。凭证缺失不在这里抛:准入按 `credentialsPresent` 在零连接处拒。
 */
export function cloudflareBinding(
  cfg: CloudflareConfig,
  deps: { send: HttpSend; clock: Clock },
): Omit<ObjectBackendDeps, 'newNonce'> {
  const origin = cfg.endpoint.replace(/\/$/, '');
  const normalized = BUCKET.test(cfg.bucket)
    ? normalizeStorageEndpoint(`${origin}/${cfg.bucket}`)
    : null;
  if (normalized === null || cfg.accountId === '')
    throw new KwError('E_CONFIG', { key: 'storage.cloudflare', reason: 'endpoint' });
  const { accessKeyId = '', secretAccessKey = '' } = cfg;
  return {
    store: createS3ObjectStore(
      { origin, bucket: cfg.bucket, region: 'auto', accessKeyId, secretAccessKey },
      deps,
    ),
    targetId: `cloudflare:${normalized}`,
    ownerBuckets: { bucket: cfg.bucket, authBucket: `${cfg.bucket}-auth` },
    destination: {
      adapter: 'cloudflare',
      endpoint: `${origin}/${cfg.bucket}`,
      account: cfg.accountId,
    },
    credentialsPresent: () => accessKeyId !== '' && secretAccessKey !== '',
  };
}
