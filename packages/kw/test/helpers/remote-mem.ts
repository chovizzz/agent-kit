/**
 * KW6 6a2 内存远端假件:只替换目标端口(版本对象、`current` 文档、`initialized`、分配记录、`owner` / `ready`),
 * 公共编排的真代码照常执行。条件写语义按 §20.6(同一前置条件恰一个成功;历史只接受严格更大的元组)。
 * `calls` 记录每一次端口调用,用于「零连接」断言。读头的结构解析调用 `src/remote/resolve.ts` 的公共校验。
 */
import { KwError } from '../../src/ports/errors.js';
import type { Anchor, Pointer, ReleaseJson, RenderedRelease } from '../../src/ports/release.js';
import type {
  HeadView,
  RemoteBackend,
  RemoteHead,
  RemotePublishTarget,
} from '../../src/ports/remote.js';
import { createCondTokens } from '../../src/publish/commit.js';
import { parseReleaseJson, recomputeReleaseSha } from '../../src/publish/release-json.js';
import type { VerifiedRelease } from '../../src/publish/types.js';
import type { PurgePort } from '../../src/remote/purge.js';
import { anchorOf, parseCurrentDoc } from '../../src/remote/resolve.js';
import { canonicalJson, sha256Hex, utf8 } from '../../src/util/hash.js';

export const MEM_ENDPOINT = 'ssh://store.example.invalid:22/srv/kw/demo';
export const MEM_ACCOUNT = 'kwpub';

const dec = (b: Uint8Array): string => new TextDecoder().decode(b);

export class MemCrash extends Error {
  constructor() {
    super('MEM_CRASH');
    this.name = 'MemCrash';
  }
}

export type MemProcOpts = {
  /** false = 进程已死:之后本实例的一切端口调用抛 MemCrash。 */
  alive?: () => boolean;
  /** 第 k 个版本对象写入之前(k 从 1 起)。 */
  onPut?: (k: number) => Promise<void>;
  credentials?: boolean;
};

export type MemDiag = { orphans: string[] };

export class RemoteMem {
  targetId: string;
  objects = new Map<string, Uint8Array>();
  doc: Uint8Array | null = null;
  docVer = 0;
  initialized = false;
  alloc: Uint8Array | null;
  allocVer = 0;
  owner: Uint8Array | null;
  ready: boolean;
  /** 撤销记录(§20.13 第 8 条,6r2);由清除端口以「不存在」条件写,永不删除。 */
  revoked: Uint8Array | null = null;
  /** 查询令牌记录(内存假件只记是否已撤销;ssh 形态没有令牌,测试按需放入)。 */
  tokens: Array<{ id: string; revoked_at?: string }> = [];
  /** 每次端口调用的方法名(零连接断言)。 */
  calls: string[] = [];
  /** 每次 `get` 的 (id, path)(只取清单列出的文件)。 */
  gets: string[] = [];

  constructor(
    o: {
      targetId?: string;
      project?: string;
      corpusClass?: unknown;
      setup?: boolean;
      owner?: Record<string, unknown> | null;
    } = {},
  ) {
    this.targetId = o.targetId ?? 'mem:demo';
    const setup = o.setup ?? true;
    const owner =
      o.owner !== undefined
        ? o.owner
        : setup
          ? {
              v: 1,
              project: o.project ?? 'demo',
              proto: 1,
              ...(o.corpusClass === undefined
                ? { corpus_class: 'fixture' }
                : o.corpusClass === null
                  ? {}
                  : { corpus_class: o.corpusClass }),
            }
          : null;
    this.owner = owner === null ? null : utf8(canonicalJson(owner));
    this.ready = setup;
    this.alloc = setup ? utf8(canonicalJson({ v: 1, generation_last: 0, revisions: {} })) : null;
  }

  view(): HeadView {
    return parseCurrentDoc(this.doc, this.initialized);
  }

  /** 原始存储的指针文本(规范 JSON)或 null(不经校验)。 */
  pointerText(): string | null {
    if (this.doc === null) return null;
    const j = JSON.parse(dec(this.doc)) as { pointer: unknown };
    return j.pointer === null ? null : canonicalJson(j.pointer);
  }

  historyRows(): Array<Anchor & { commit_seq: number }> {
    if (this.doc === null) return [];
    const j = JSON.parse(dec(this.doc)) as { history: Anchor[] };
    return j.history.map((a, i) => ({ ...a, commit_seq: i + 1 }));
  }

  files(id: string): Record<string, string> | null {
    const pre = `${id}/`;
    const out: Record<string, string> = {};
    let any = false;
    for (const [k, v] of [...this.objects].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      if (!k.startsWith(pre)) continue;
      any = true;
      out[k.slice(pre.length)] = dec(v);
    }
    return any ? out : null;
  }

  setDoc(o: unknown): void {
    this.doc = utf8(canonicalJson(o));
    this.docVer++;
  }

  setPointer(text: string | null): void {
    if (text === null) {
      this.doc = null;
      this.docVer++;
      return;
    }
    const j = this.doc === null ? { history: [] } : (JSON.parse(dec(this.doc)) as object);
    this.setDoc({ ...j, v: 1, pointer: JSON.parse(text) as unknown });
  }

  setHistory(text: string): void {
    const j = this.doc === null ? { pointer: null } : (JSON.parse(dec(this.doc)) as object);
    this.setDoc({ ...j, v: 1, history: text });
  }

  /** 直接把一个自洽版本放进存放端并提交(模拟另一台机器的发布;测试夹具用)。 */
  inject(r: RenderedRelease): void {
    for (const f of r.files) this.objects.set(`${r.release.release_id}/${f.path}`, f.bytes);
    const v = this.view();
    const rel = r.release;
    const a: Anchor = anchorOf(rel);
    this.setDoc({
      v: 1,
      pointer: { v: 1, ...a, commit_seq: v.history.length + 1 },
      history: [...v.history, a],
    });
    this.initialized = true;
  }

  backend(o: MemProcOpts = {}): RemoteBackend<MemDiag> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- 闭包里的方法对象会改写 this
    const mem = this;
    const live = (name: string): void => {
      if (o.alive !== undefined && !o.alive()) throw new MemCrash();
      mem.calls.push(name);
    };
    const tokens = createCondTokens<number>();
    const allocTokens = createCondTokens<number>();
    const proofs = new WeakMap<object, Anchor>();
    const unverified = new Set<string>();

    const verifyRemote = (id: string, expected: ReleaseJson): VerifiedRelease => {
      const pre = `${id}/`;
      const listed = [...mem.objects.keys()]
        .filter((k) => k.startsWith(pre))
        .map((k) => k.slice(pre.length));
      const relBytes = mem.objects.get(`${pre}RELEASE.json`);
      if (relBytes === undefined)
        throw new KwError('E_RELEASE_TAMPERED', { reason: 'no_release_json' });
      const rel = parseReleaseJson(relBytes);
      if (
        recomputeReleaseSha(rel) !== rel.release_sha256 ||
        rel.release_sha256 !== expected.release_sha256
      )
        throw new KwError('E_RELEASE_TAMPERED', { reason: 'release_sha256' });
      const want = new Set(['RELEASE.json', ...rel.files.map((f) => f.path)]);
      if (listed.length !== want.size || listed.some((p) => !want.has(p)))
        throw new KwError('E_RELEASE_TAMPERED', { reason: 'file_set' });
      for (const e of rel.files) {
        const b = mem.objects.get(`${pre}${e.path}`) as Uint8Array;
        if (b.length !== e.bytes || sha256Hex(b) !== e.sha256)
          throw new KwError('E_RELEASE_TAMPERED', { reason: 'file_digest' });
      }
      const proof = Object.freeze({
        release_id: rel.release_id,
        release_sha256: rel.release_sha256,
      });
      proofs.set(proof, anchorOf(rel));
      return proof as unknown as VerifiedRelease;
    };

    const target: RemotePublishTarget<MemDiag> = {
      targetId: mem.targetId,
      async repair() {
        live('repair');
        const hist = new Set(mem.view().history.map((a) => a.release_id));
        const ids = new Set([...mem.objects.keys()].map((k) => k.slice(0, k.indexOf('/'))));
        return { diagnostics: { orphans: [...ids].filter((i) => !hist.has(i)).sort() } };
      },
      async writePrefix(release) {
        live('writePrefix');
        const id = release.release.release_id;
        const pre = `${id}/`;
        if ([...mem.objects.keys()].some((k) => k.startsWith(pre)))
          throw new KwError('E_RELEASE_EXISTS', { release_id: id });
        let k = 0;
        for (const f of release.files) {
          await o.onPut?.(++k);
          live('put');
          mem.objects.set(`${pre}${f.path}`, f.bytes);
        }
        unverified.add(id);
      },
      async verify(id, expected) {
        live('verify');
        if (!unverified.delete(id))
          throw new KwError('E_INTERNAL', { reason: 'verify_without_write' });
        return verifyRemote(id, expected);
      },
      pointer: {
        async read(): Promise<RemoteHead> {
          live('read');
          const v = mem.view();
          return Object.freeze({
            pointer: v.pointer,
            history: v.history,
            cond: tokens.mint(mem.docVer),
          });
        },
        async highWater() {
          live('highWater');
          const last = mem.view().history.at(-1);
          return last === undefined
            ? null
            : { generation: last.generation, revision: last.revision };
        },
        async commit(head, next: Pointer, proof) {
          live('commit');
          const ver = tokens.redeem(head.cond);
          const meta = typeof proof === 'object' && proof !== null ? proofs.get(proof) : undefined;
          if (
            meta === undefined ||
            meta.release_id !== next.release_id ||
            meta.release_sha256 !== next.release_sha256 ||
            meta.generation !== next.generation ||
            meta.revision !== next.revision
          )
            throw new KwError('E_INTERNAL', { reason: 'proof' });
          if (ver !== mem.docVer) return { fact: 'not_applied' };
          const v = mem.view();
          const last = v.history.at(-1);
          // I5:只接受严格更大的元组;commit_seq 必须接上历史
          if (
            next.commit_seq !== v.history.length + 1 ||
            (last !== undefined &&
              (next.generation < last.generation ||
                (next.generation === last.generation && next.revision <= last.revision)))
          )
            return { fact: 'not_applied' };
          const a = anchorOf(next);
          mem.setDoc({
            v: 1,
            pointer: { v: 1, ...a, commit_seq: next.commit_seq },
            history: [...v.history, a],
          });
          mem.initialized = true;
          return { fact: 'applied' };
        },
      },
    };

    return {
      kind: 'ssh',
      ownerBuckets: null,
      target,
      source: {
        targetId: mem.targetId,
        async readHead() {
          live('readHead');
          return mem.view();
        },
        async get(id, path) {
          live('get');
          mem.gets.push(`${id}/${path}`);
          const b = mem.objects.get(`${id}/${path}`);
          if (b === undefined) throw new KwError('E_RELEASE_GONE');
          return b;
        },
        async list(id) {
          live('list');
          return [...mem.objects.keys()]
            .filter((k) => k.startsWith(`${id}/`))
            .map((k) => k.slice(id.length + 1));
        },
      },
      init: {
        async readInit() {
          live('readInit');
          return {
            owner: mem.owner,
            ready: mem.ready,
            nonEmpty: mem.objects.size > 0 || mem.doc !== null || mem.alloc !== null,
            // 撤销记录按需现读(与对象实现同一语义);不进 calls,归属不符时公共编排不调它
            readRevoked: () => Promise.resolve(mem.revoked !== null),
          };
        },
      },
      alloc: {
        async read() {
          live('allocRead');
          return { record: mem.alloc, cond: allocTokens.mint(mem.allocVer) };
        },
        async write(cond, bytes) {
          live('allocWrite');
          if (allocTokens.redeem(cond) !== mem.allocVer) return { fact: 'not_applied' };
          mem.alloc = bytes;
          mem.allocVer++;
          return { fact: 'applied' };
        },
      },
      destination: { adapter: 'ssh', endpoint: MEM_ENDPOINT, account: MEM_ACCOUNT },
      credentialsPresent: () => o.credentials ?? true,
    };
  }
}

/**
 * 内存假件的清除端口(§20.13 第 8 条;6r2 `remote-mem`):只替换删除端口,次序、超期与核验由 `remote/purge.ts` 的真代码执行。
 * `declared` = 停写只能自报(同对象存储);假件不拦迟到写,迟到写落地后由核验发现。
 * `calls` 记录每一步(次序断言);`crashAt` 在该步之前「杀进程」(之后本实例的调用一律抛 MemCrash)。
 */
export function memPurgePort(
  mem: RemoteMem,
  o: { crashAt?: string; alive?: () => boolean; unreachable?: boolean } = {},
): PurgePort & { calls: string[] } {
  const calls: string[] = [];
  let dead = false;
  const step = (name: string): void => {
    if (o.unreachable === true) throw new KwError('E_BACKEND_IO', { reason: 'ssh' });
    if (dead || (o.alive !== undefined && !o.alive())) throw new MemCrash();
    if (o.crashAt === name) {
      dead = true;
      throw new MemCrash();
    }
    calls.push(name);
  };
  const residue = (): number =>
    mem.objects.size +
    (mem.doc === null ? 0 : 1) +
    (mem.initialized ? 1 : 0) +
    (mem.alloc === null ? 0 : 1) +
    (mem.ready ? 1 : 0);
  return {
    calls,
    writerStop: 'declared',
    async readRecords() {
      step('readRecords');
      return { owner: mem.owner, revoked: mem.revoked };
    },
    async revokeTokens(at) {
      step('revokeTokens');
      let n = 0;
      mem.tokens = mem.tokens.map((t) => {
        if (t.revoked_at !== undefined) return t;
        n++;
        return { ...t, revoked_at: at };
      });
      return n;
    },
    async createRevoked(bytes) {
      step('createRevoked');
      if (mem.revoked !== null) return 'present';
      mem.revoked = bytes;
      return 'created';
    },
    async deleteResidue() {
      step('deleteResidue');
      if (mem.revoked === null) throw new KwError('E_INTERNAL', { reason: 'purge_order' });
      const n = residue();
      mem.objects.clear();
      mem.doc = null;
      mem.docVer++;
      mem.initialized = false;
      mem.alloc = null;
      mem.allocVer++;
      mem.ready = false;
      return n;
    },
    async countResidue() {
      step('countResidue');
      return {
        residue: residue(),
        liveTokens: mem.tokens.filter((t) => t.revoked_at === undefined).length,
      };
    },
  };
}

/** 存放审批夹具(§20.9):与内存目标的目的地逐字匹配。 */
export function storageApproval(over: Record<string, unknown> = {}) {
  return {
    id: 'st-1',
    purpose: 'storage' as const,
    adapter: 'ssh',
    endpoint: MEM_ENDPOINT,
    account: MEM_ACCOUNT,
    categories: ['docs'],
    expires_at: '2026-07-01T00:00:00Z',
    approved_by: 'owner',
    approved_on: '2026-05-01',
    ...over,
  };
}
