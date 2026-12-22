import { createHash } from 'node:crypto';
import { identityOf, type StatLite } from '../ports/fs.js';
import type { LeakFsPort } from '../ports/leak-fs.js';
import { isInside } from '../paths/guard.js';
import { sha256Hex } from '../util/hash.js';
import { enumerateIndependent } from './enumerate.js';
import {
  absJoin,
  checkName,
  compareEntries,
  contentDigest,
  isCanonicalPath,
  kindOf,
  metaOf,
  relJoin,
  sameStat,
  sortEntries,
  treeDigest,
  EntryQuota,
  type Entry,
} from './entries.js';
import { isFsNotFound } from './errid.js';
import type { LeakMatcher, MatchStream } from './match.js';
import {
  CHANNELS,
  CHANNEL_IDS,
  leakFail,
  mapIo,
  toLeakFail,
  type CaptureReceipt,
  type ChannelId,
  type ChannelSpec,
  type LeakCounters,
  type LeakHit,
  type RunLocation,
  type ScanResult,
  type SurfaceManifestEntry,
} from './types.js';
import { compiledOf, tighten, type LeakVocabulary } from './words.js';

export type ScanLimits = {
  readonly files: number;
  readonly fileBytes: number;
  readonly totalBytes: number;
  readonly hits: number;
};
export const DEFAULT_SCAN_LIMITS: ScanLimits = Object.freeze({
  files: 2_000_000,
  fileBytes: 2 * 2 ** 30,
  totalBytes: 64 * 2 ** 30,
  hits: 10_000,
});

/**
 * 有效上限的唯一归一化点(只能收紧;非法值 -> `internal`):`scanSurfaces` 与 `authorizeReference` 两遍共用,
 * 第二遍不得自己抄一份缺省值。
 */
export function effectiveLimits(given: Partial<ScanLimits> | undefined): ScanLimits {
  // MUTATION-ANCHOR: M-SEAL-LIMITS-SHARED(两遍扫描共用同一份归一化的有效上限:缺省与入参取小,非法值 internal)
  const l = tighten(DEFAULT_SCAN_LIMITS, given);
  if (l.hits < 1) throw leakFail('internal'); // 零上限没有定义:至少要能报出一条命中
  return l;
}

const CHUNK = 65536;

export type ScanSurfacesInput = {
  readonly fs: LeakFsPort;
  readonly vocab: LeakVocabulary;
  readonly runLocation: RunLocation;
  /** 频道 -> 绝对规范根路径。适用的频道必须给;不适用的频道不得给(`applicable` 由 run_location 决定,不由调用方填)。 */
  readonly surfaces: Readonly<Partial<Record<ChannelId, string>>>;
  /** 采集凭据(c 块供);需要凭据的适用频道缺失 / 不符 -> `receipt_missing`。 */
  readonly receipts?: Readonly<Partial<Record<ChannelId, CaptureReceipt>>>;
  /** 只能收紧(与缺省取小)。 */
  readonly limits?: Partial<ScanLimits>;
};

/** 命中数达上限的内部信号:按对象身份登记(不用 instanceof:捕获路径不对被捕获值做原型查询)。 */
const HITS_FULL = new WeakSet<object>();
function hitsFull(): Error {
  const e = new Error('hits');
  HITS_FULL.add(e);
  return e;
}
const isHitsFull = (e: unknown): boolean => typeof e === 'object' && e !== null && HITS_FULL.has(e);

const GZIP = [0x1f, 0x8b, 0x08];
const ZIP = [
  [0x50, 0x4b, 0x03, 0x04],
  [0x50, 0x4b, 0x05, 0x06],
  [0x50, 0x4b, 0x07, 0x08],
];
const ZSTD = [0x28, 0xb5, 0x2f, 0xfd];
const startsWith = (h: Uint8Array, m: readonly number[]): boolean =>
  h.length >= m.length && m.every((x, i) => h[i] === x);
/** 压缩 / 容器魔数(不是容器识别:偶然撞上魔数的可写面文件同样失败)。 */
export function hasContainerMagic(head: Uint8Array): boolean {
  return startsWith(head, GZIP) || startsWith(head, ZSTD) || ZIP.some((m) => startsWith(head, m));
}

type Plan = {
  spec: ChannelSpec;
  root: string;
  real: string;
  st: StatLite;
  base: string;
  rootRel: string;
  /** 根的最后一个路径分量(目录根的名字也要扫:它是面里唯一不在任何相对路径里的名字)。 */
  name: string;
};

async function lstatOrFail(
  fs: LeakFsPort,
  p: string,
  missing: 'surface_missing' | 'surface_changed',
) {
  try {
    return await fs.lstat(p);
  } catch (e) {
    throw isFsNotFound(e) ? leakFail(missing) : mapIo(e, 'surface_unreadable');
  }
}

function checkReceipt(spec: ChannelSpec, root: string, r: unknown, seen: Set<string>): void {
  const x = r as Partial<CaptureReceipt> | null | undefined;
  if (
    x === null ||
    typeof x !== 'object' ||
    x.channel_id !== spec.id ||
    x.closed !== true ||
    typeof x.root_sha256 !== 'string' ||
    x.root_sha256 !== sha256Hex(root) ||
    typeof x.capture_id !== 'string' ||
    !/^[0-9a-f]{64}$/.test(x.capture_id) ||
    seen.has(x.capture_id)
  )
    // MUTATION-ANCHOR: M-LEAK-RECEIPT(采集凭据缺失 / 不符 / 串线即失败)
    throw leakFail('receipt_missing');
  seen.add(x.capture_id);
}

type Snapshot = {
  fs: LeakFsPort;
  loc: RunLocation;
  given: Record<string, unknown>;
  receipts: Partial<Record<ChannelId, CaptureReceipt>>;
};

/** 凭据的标量字段只读一次(首个 await 之前),此后校验与登记都用这份副本。 */
export function snapshotReceipts(r: unknown): Partial<Record<ChannelId, CaptureReceipt>> {
  const out: Partial<Record<ChannelId, CaptureReceipt>> = {};
  if (typeof r !== 'object' || r === null) return out;
  const src = r as Record<string, unknown>;
  for (const id of CHANNEL_IDS) {
    const x = src[id] as Partial<CaptureReceipt> | null | undefined;
    if (typeof x !== 'object' || x === null) continue;
    out[id] = {
      channel_id: x.channel_id as ChannelId,
      root_sha256: x.root_sha256 as string,
      closed: x.closed as true,
      capture_id: x.capture_id as string,
    };
  }
  return out;
}

/**
 * 单个无凭据频道的清单项(CONTRACT §19.20;runner 取启动前的工作树基准,与封存四扫同一套枚举 / 摘要口径):
 * 只用于 `receipt:false` 的频道(树形面);走与 `scanSurfaces` 相同的扫描遍历 + 独立枚举对账 + 摘要。
 * 命中达上限而截断时无法给出摘要 -> `limit`(失败,不是通过)。
 */
export async function scanOneSurface(i: {
  readonly fs: LeakFsPort;
  readonly vocab: LeakVocabulary;
  readonly channel_id: ChannelId;
  readonly root: string;
  readonly limits?: Partial<ScanLimits>;
}): Promise<{
  readonly entry: SurfaceManifestEntry;
  readonly hits: readonly LeakHit[];
}> {
  try {
    const spec = CHANNELS.find((c) => c.id === i.channel_id);
    if (spec === undefined || spec.receipt || !spec.local) throw leakFail('internal');
    const words = compiledOf(i.vocab);
    if (words === undefined) throw leakFail('words_missing');
    const limits = effectiveLimits(i.limits);
    const root = i.root;
    if (!isCanonicalPath(root)) throw leakFail('surface_unreadable');
    const fs = i.fs;
    const st = await lstatOrFail(fs, root, 'surface_missing');
    if (st.kind !== 'dir') throw leakFail('unsupported_kind');
    let real: string;
    try {
      real = await fs.realpath(root);
    } catch (e) {
      throw mapIo(e, 'surface_unreadable');
    }
    const name = root.slice(root.lastIndexOf('/') + 1);
    checkName(name);
    const plan: Plan = { spec, root, real, st, base: root, rootRel: '', name };
    const vc = words.counters();
    const ctx: Ctx = {
      fs,
      vocabMatcher: words.matcher(),
      limits,
      counters: {
        files: 0,
        dirs: 0,
        bytes: 0,
        hits: 0,
        variants_skipped: vc.variants_skipped,
        uninspected_containers: 0,
      },
      hits: [],
      seen: new Set(),
      quota: new EntryQuota(limits.files),
    };
    ctx.quota.reserve(1);
    let scanned: ChannelScan;
    try {
      scanned = await scanChannel(ctx, plan);
    } catch (e) {
      if (isHitsFull(e)) throw leakFail('limit');
      throw e;
    }
    const enumerated = await enumerateIndependent(fs, root, '', new EntryQuota(limits.files));
    compareEntries(sortEntries(scanned.entries), enumerated);
    return {
      entry: {
        channel_id: spec.id,
        kind: spec.kind,
        rules: spec.rules,
        applicable: true,
        root_sha256: sha256Hex(root),
        files: scanned.files,
        dirs: scanned.dirs,
        bytes: scanned.bytes,
        tree_sha256: treeDigest(sortEntries(scanned.entries)),
        content_sha256: contentDigest(scanned.entries),
      },
      hits: ctx.hits,
    };
  } catch (e) {
    throw toLeakFail(e);
  }
}

async function planSurfaces(i: Snapshot): Promise<Plan[]> {
  const known: ReadonlySet<string> = new Set(CHANNEL_IDS);
  const given = i.given;
  for (const k of Object.keys(given)) if (!known.has(k)) throw leakFail('coverage_mismatch');
  const plans: Plan[] = [];
  const seenReceipts = new Set<string>();
  for (const spec of CHANNELS) {
    const applicable = spec[i.loc];
    const v = given[spec.id];
    if (!applicable) {
      if (v !== undefined) throw leakFail('coverage_mismatch');
      continue;
    }
    if (v === undefined) throw leakFail('surface_missing');
    if (!isCanonicalPath(v)) throw leakFail('surface_unreadable');
    const st = await lstatOrFail(i.fs, v, 'surface_missing');
    if (st.kind !== 'dir' && st.kind !== 'file') throw leakFail('unsupported_kind');
    if (spec.shape === 'tree' && st.kind !== 'dir') throw leakFail('unsupported_kind');
    let real: string;
    try {
      real = await i.fs.realpath(v);
    } catch (e) {
      throw mapIo(e, 'surface_unreadable');
    }
    if (spec.receipt) checkReceipt(spec, v, i.receipts[spec.id], seenReceipts);
    const cut = v.lastIndexOf('/');
    const name = v.slice(cut + 1);
    checkName(name); // 根自己的名字同样要能无损往返(目录根与文件根一视同仁)
    plans.push(
      st.kind === 'dir'
        ? { spec, root: v, real, st, base: v, rootRel: '', name }
        : { spec, root: v, real, st, base: v.slice(0, cut), rootRel: name, name },
    );
  }
  // 面与面的根重叠 / 别名:字面、realpath、dev:ino 三种判据,任一成立即失败(不去重、不静默排除)
  for (let a = 0; a < plans.length; a++) {
    for (let b = a + 1; b < plans.length; b++) {
      const p = plans[a] as Plan;
      const q = plans[b] as Plan;
      if (
        isInside(p.root, q.root) ||
        isInside(q.root, p.root) ||
        isInside(p.real, q.real) ||
        isInside(q.real, p.real) ||
        identityOf(p.st) === identityOf(q.st)
      )
        // MUTATION-ANCHOR: M-LEAK-OVERLAP(字面 / realpath / dev:ino 任一重叠即失败)
        throw leakFail('surface_overlap');
    }
  }
  return plans;
}

type Ctx = {
  fs: LeakFsPort;
  vocabMatcher: LeakMatcher;
  limits: ScanLimits;
  counters: LeakCounters;
  hits: LeakHit[];
  seen: Set<string>;
  /** 扫描侧的条目额度:发现时预占,跨面累计。 */
  quota: EntryQuota;
};

type ChannelScan = { entries: Entry[]; files: number; dirs: number; bytes: number };

async function scanChannel(ctx: Ctx, p: Plan): Promise<ChannelScan> {
  const { fs } = ctx;
  const builtin = p.spec.rules === 'words+builtin';
  const out: ChannelScan = { entries: [], files: 0, dirs: 0, bytes: 0 };

  const record = (relB: Buffer, ruleId: string, offset: number): void => {
    const hit: LeakHit = {
      channel_id: p.spec.id,
      path_sha256_16: sha256Hex(relB).slice(0, 16),
      offset,
      rule_id: ruleId,
    };
    const key = `${hit.path_sha256_16}|${hit.offset}|${hit.rule_id}`;
    if (ctx.seen.has(`${p.spec.id}|${key}`)) return;
    ctx.seen.add(`${p.spec.id}|${key}`);
    ctx.hits.push(hit);
    if (ctx.hits.length >= ctx.limits.hits) throw hitsFull();
  };

  /** 路径名也扫:命中身份取 `idB`(相对路径字节),内容取 `nameB`(默认同 `idB`;目录根的名字用根的最后一个分量)。 */
  const scanPath = (idB: Buffer, nameB: Buffer = idB): void => {
    if (nameB.length === 0) return;
    const s = ctx.vocabMatcher.stream((id) => record(idB, `path:${id}`, 0), builtin);
    s.feed(nameB);
    s.end();
  };

  const contentStream = (relB: Buffer): MatchStream =>
    ctx.vocabMatcher.stream((id, off) => record(relB, id, off), builtin);

  const visitFile = async (rel: string, relB: Buffer, lst: StatLite): Promise<void> => {
    if (lst.size > ctx.limits.fileBytes) throw leakFail('limit');
    const path = absJoin(p.base, rel);
    let fd: number;
    try {
      fd = await fs.open(path, 'read');
    } catch (e) {
      throw isFsNotFound(e) ? leakFail('surface_changed') : mapIo(e, 'surface_unreadable');
    }
    try {
      const pre = await fs.fstat(fd);
      if (pre.kind !== 'file' || identityOf(pre) !== identityOf(lst) || pre.size !== lst.size)
        throw leakFail('surface_changed');
      const stream = contentStream(relB);
      const hash = createHash('sha256');
      let head: Buffer = Buffer.alloc(0);
      let headChecked = false;
      let total = 0;
      const checkHead = (): void => {
        if (headChecked) return;
        headChecked = true;
        if (!hasContainerMagic(head)) return;
        // MUTATION-ANCHOR: M-LEAK-CONTAINER(可写面魔数失败;只读面只计数)
        if (p.spec.kind === 'writable') throw leakFail('container');
        ctx.counters.uninspected_containers++;
      };
      for (;;) {
        const c = await fs.read(fd, CHUNK);
        if (c.length === 0) break;
        total += c.length;
        ctx.counters.bytes += c.length;
        if (total > ctx.limits.fileBytes || ctx.counters.bytes > ctx.limits.totalBytes)
          throw leakFail('limit');
        if (total > pre.size) throw leakFail('surface_changed');
        if (head.length < 4) {
          head = Buffer.concat([head, c.subarray(0, 4 - head.length)]);
          if (head.length >= 4) checkHead();
        }
        hash.update(c);
        stream.feed(c);
      }
      checkHead();
      stream.end();
      const post = await fs.fstat(fd);
      if (
        // MUTATION-ANCHOR: M-LEAK-READ-STABLE(读前后身份 / size / mtime / 字节数一致)
        identityOf(post) !== identityOf(pre) ||
        post.size !== pre.size ||
        post.mtimeNs !== pre.mtimeNs ||
        total !== post.size
      )
        throw leakFail('surface_changed');
      out.entries.push({ ...metaOf(relB, 'file', pre, null), sha: hash.digest('hex') });
      out.files++;
      out.bytes += total;
    } finally {
      await fs.close(fd);
    }
  };

  const visitLink = async (rel: string, relB: Buffer, lst: StatLite): Promise<void> => {
    let target: Buffer;
    try {
      target = Buffer.from(await fs.readlink(absJoin(p.base, rel)));
    } catch (e) {
      throw isFsNotFound(e) ? leakFail('surface_changed') : mapIo(e, 'surface_unreadable');
    }
    // MUTATION-ANCHOR: M-LEAK-LIMIT-FAILCLOSED(链接目标串与普通文件同口径:单项与总量上限)
    if (target.length > ctx.limits.fileBytes) throw leakFail('limit');
    ctx.counters.bytes += target.length;
    if (ctx.counters.bytes > ctx.limits.totalBytes) throw leakFail('limit');
    const s = contentStream(relB); // 链接目标串本身当内容扫(不跟随)
    s.feed(target);
    s.end();
    out.entries.push({
      ...metaOf(relB, 'symlink', lst, target),
      sha: createHash('sha256').update(target).digest('hex'),
    });
    out.files++;
    out.bytes += target.length;
  };

  const visit = async (rel: string, st: StatLite): Promise<void> => {
    const kind = kindOf(st.kind);
    const relB = Buffer.from(rel, 'utf8');
    scanPath(relB, rel === '' ? Buffer.from(p.name, 'utf8') : relB);
    if (kind === 'file') return visitFile(rel, relB, st);
    if (kind === 'symlink') return visitLink(rel, relB, st);
    // 目录:在已核对身份的目录句柄上枚举
    out.entries.push({ ...metaOf(relB, 'dir', st, null), sha: null });
    out.dirs++;
    const path = absJoin(p.base, rel);
    let names: Array<{ name: string; kind: StatLite['kind'] }>;
    try {
      const h = await fs.opendir(path);
      try {
        if (h.identity !== identityOf(st)) throw leakFail('surface_changed');
        names = await h.readdir();
        // 发现时预占(待访问的也算):超额在排序 / 访问之前就失败(扫描侧 FsPort.readdir 不能有界,命名残余)
        // MUTATION-ANCHOR: M-LEAK-LIMIT-FAILCLOSED(超上限即失败,不截断;额度在发现时预占)
        ctx.quota.reserve(names.length);
      } finally {
        await h.close();
      }
      // 列出后目录元数据必须与列出前逐项相同:读到了变化就不能接受这份名单(与独立枚举对称)
      if (!sameStat(st, await lstatOrFail(fs, path, 'surface_changed')))
        throw leakFail('surface_changed');
    } catch (e) {
      throw isFsNotFound(e) ? leakFail('surface_changed') : mapIo(e, 'surface_unreadable');
    }
    // 固定访问顺序(按名字字节):命中数达上限而截断时,保留下来的那一批也与目录读取顺序无关
    names.sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
    for (const d of names) {
      checkName(d.name);
      const childRel = relJoin(rel, d.name);
      const cst = await lstatOrFail(fs, absJoin(p.base, childRel), 'surface_changed');
      if (cst.kind !== d.kind) throw leakFail('surface_changed');
      await visit(childRel, cst);
    }
  };

  await visit(p.rootRel, p.st);
  return out;
}

/**
 * 泄露扫描核心(S5.5-a):对一次 run 的全部面做词匹配(+ 可写面的通用规则),并与独立枚举对账。
 * 返回 `{verdict:'clean'|'hit', manifest, hits, counters}` 或抛 `E_LEAK_SCAN_FAILED{reason}`(封闭枚举)。
 * `verdict:'clean'` **不是 PASS**:本块不产生 PASS、不写盘、不接 CLI,也不声称一致快照(停写证明归封存块)。
 * 错误与结果只由固定字段、封闭枚举、非负整数与摘要构造,不传播底层异常。
 */
export async function scanSurfaces(input: ScanSurfacesInput): Promise<ScanResult> {
  try {
    return await run(input);
  } catch (e) {
    throw toLeakFail(e);
  }
}

async function run(i: ScanSurfacesInput): Promise<ScanResult> {
  // 一次性读出并校验:此后只用快照(调用方在 I/O 挂起期间改原对象不影响本次扫描的适用性判定)
  const loc = i.runLocation;
  if (loc !== 'local' && loc !== 'remote') throw leakFail('internal');
  // 只认词源加载器签发的句柄:按对象身份查登记,不调用传入对象上的任何方法(空词表 / 缺类词表 / 原型伪造的对象都拿不到)
  const words = compiledOf(i.vocab);
  if (words === undefined) throw leakFail('words_missing');
  const limits = effectiveLimits(i.limits);
  const fs = i.fs;
  const matcher = words.matcher();
  const given = i.surfaces as unknown;
  if (typeof given !== 'object' || given === null) throw leakFail('internal');
  const snap: Snapshot = {
    fs,
    loc,
    given: { ...(given as Record<string, unknown>) },
    receipts: snapshotReceipts(i.receipts),
  };
  const plans = await planSurfaces(snap);
  const vc = words.counters();
  const ctx: Ctx = {
    fs,
    vocabMatcher: matcher,
    limits,
    counters: {
      files: 0,
      dirs: 0,
      bytes: 0,
      hits: 0,
      variants_skipped: vc.variants_skipped,
      uninspected_containers: 0,
    },
    hits: [],
    seen: new Set(),
    quota: new EntryQuota(limits.files),
  };
  const enumQuota = new EntryQuota(limits.files); // 独立枚举侧自己的额度,同样跨面累计
  const done = new Map<ChannelId, SurfaceManifestEntry>();
  let truncated = false;
  const idsOf = new Map<ChannelId, Set<string>>();
  try {
    for (const p of plans) {
      ctx.quota.reserve(1); // 根自己
      const scanned = await scanChannel(ctx, p);
      idsOf.set(p.spec.id, new Set(scanned.entries.map((e) => `${e.dev}:${e.ino}`)));
      const enumerated = await enumerateIndependent(fs, p.base, p.rootRel, enumQuota);
      // MUTATION-ANCHOR: M-LEAK-ENUM-INDEPENDENT(独立枚举与扫描遍历对账;去掉即漏掉覆盖差异)
      compareEntries(sortEntries(scanned.entries), enumerated);
      ctx.counters.files += scanned.files;
      ctx.counters.dirs += scanned.dirs;
      done.set(p.spec.id, {
        channel_id: p.spec.id,
        kind: p.spec.kind,
        rules: p.spec.rules,
        applicable: true,
        root_sha256: sha256Hex(p.root),
        files: scanned.files,
        dirs: scanned.dirs,
        bytes: scanned.bytes,
        tree_sha256: treeDigest(sortEntries(scanned.entries)),
        content_sha256: contentDigest(scanned.entries),
      });
    }
  } catch (e) {
    if (!isHitsFull(e)) throw e;
    truncated = true;
  }
  if (!truncated) {
    // 别名下的重叠(如一个面的子目录被挂载 / 硬链接进另一个面):某面的根对象出现在另一个面的条目里 -> 失败
    for (const p of plans) {
      const rootId = identityOf(p.st);
      for (const [other, ids] of idsOf) {
        if (other !== p.spec.id && ids.has(rootId)) throw leakFail('surface_overlap');
      }
    }
  }
  const order = new Map(CHANNEL_IDS.map((c, k) => [c, k] as const));
  const hits = [...ctx.hits].sort(
    (a, b) =>
      (order.get(a.channel_id) as number) - (order.get(b.channel_id) as number) ||
      (a.path_sha256_16 < b.path_sha256_16 ? -1 : a.path_sha256_16 > b.path_sha256_16 ? 1 : 0) ||
      a.offset - b.offset ||
      (a.rule_id < b.rule_id ? -1 : a.rule_id > b.rule_id ? 1 : 0),
  );
  ctx.counters.hits = hits.length;
  const manifest = truncated
    ? null
    : CHANNELS.map(
        (spec): SurfaceManifestEntry =>
          done.get(spec.id) ?? {
            channel_id: spec.id,
            kind: spec.kind,
            rules: spec.rules,
            applicable: false,
            root_sha256: null,
            files: 0,
            dirs: 0,
            bytes: 0,
            tree_sha256: null,
            content_sha256: null,
          },
      );
  return {
    // MUTATION-ANCHOR: M-LEAK-HITS-TRUNCATED-IS-HIT(命中数达上限仍是 hit,不是 clean)
    verdict: hits.length > 0 ? 'hit' : 'clean',
    manifest,
    hits,
    hits_truncated: truncated,
    counters: ctx.counters,
  };
}

// ------------------------------------------------------------------------------------------------
// 内存字节扫描(CONTRACT §20.13 第 6 条:上传前扫描「将要上传的同一批内存字节」,不落新副本)
// ------------------------------------------------------------------------------------------------

/** 一个待扫的内存对象:`name` 是它的相对路径(路径名同样过扫描),`bytes` 是内容。 */
export type MemoryItem = { readonly name: string; readonly bytes: Uint8Array };

/** 命中:`where` 区分内容 / 路径名 / 附加名;`index` 是在各自输入数组里的下标。不带正文。 */
export type MemoryHit = {
  readonly where: 'content' | 'name' | 'label';
  readonly index: number;
  readonly rule_id: string;
  readonly offset: number;
};

export type MemoryScanResult = {
  readonly hits: readonly MemoryHit[];
  /** 实际扫过的对象 `(name, sha256)`,与输入顺序一致;调用方据此做覆盖对账并绑定签发物。 */
  readonly scanned: ReadonlyArray<{ readonly name: string; readonly sha256: string }>;
};

/**
 * 对内存里的一批对象跑扫描核心(规则档 `words+builtin`:词 + 通用规则):逐个内容、逐个路径名、逐个附加名(项目名等)。
 * 先把输入的名字与字节复制一份,扫描与摘要都用这份副本(调用方在扫描中改原数组不影响结论)。
 * 容器魔数按可写面口径失败(`container`)。词表只认 `loadWordSources` / 标记词表签发的句柄(`words_missing`)。
 */
export function scanMemory(i: {
  readonly vocab: LeakVocabulary;
  readonly items: readonly MemoryItem[];
  readonly labels?: readonly string[];
  readonly limits?: Partial<ScanLimits>;
}): MemoryScanResult {
  try {
    const words = compiledOf(i.vocab);
    if (words === undefined) throw leakFail('words_missing');
    const limits = effectiveLimits(i.limits);
    const src = i.items as unknown;
    if (!Array.isArray(src)) throw leakFail('internal');
    const n = (src as { length: number }).length;
    if (!Number.isSafeInteger(n) || n < 0 || n > limits.files) throw leakFail('limit');
    const items: Array<{ name: string; bytes: Buffer }> = [];
    let total = 0;
    for (let k = 0; k < n; k++) {
      const it = (src as unknown[])[k] as { name?: unknown; bytes?: unknown } | null;
      if (typeof it !== 'object' || it === null) throw leakFail('internal');
      const name = it.name;
      const bytes = it.bytes;
      if (typeof name !== 'string' || !(bytes instanceof Uint8Array)) throw leakFail('internal');
      if (bytes.length > limits.fileBytes) throw leakFail('limit');
      total += bytes.length;
      if (total > limits.totalBytes) throw leakFail('limit');
      items.push({ name, bytes: Buffer.from(bytes) });
    }
    const labelsIn = i.labels ?? [];
    if (!Array.isArray(labelsIn)) throw leakFail('internal');
    const labels = labelsIn.map((l) => {
      if (typeof l !== 'string') throw leakFail('internal');
      return l;
    });
    const matcher = words.matcher();
    const hits: MemoryHit[] = [];
    const add = (h: MemoryHit): void => {
      hits.push(h);
      if (hits.length >= limits.hits) throw leakFail('limit');
    };
    const scanName = (where: 'name' | 'label', index: number, text: string): void => {
      if (text.length === 0) return;
      const s = matcher.stream(
        (id) => add({ where, index, rule_id: `path:${id}`, offset: 0 }),
        true,
      );
      s.feed(Buffer.from(text, 'utf8'));
      s.end();
    };
    const scanned: Array<{ name: string; sha256: string }> = [];
    items.forEach((it, index) => {
      // MUTATION-ANCHOR: M-RC-SCAN-PATHS(路径名与附加名同样过扫描:只扫内容即漏掉路径名里的敏感词)
      scanName('name', index, it.name);
      if (hasContainerMagic(it.bytes.subarray(0, 4))) throw leakFail('container');
      const s = matcher.stream(
        (id, offset) => add({ where: 'content', index, rule_id: id, offset }),
        true,
      );
      s.feed(it.bytes);
      s.end();
      scanned.push({ name: it.name, sha256: createHash('sha256').update(it.bytes).digest('hex') });
    });
    labels.forEach((l, index) => scanName('label', index, l));
    return Object.freeze({ hits: Object.freeze(hits), scanned: Object.freeze(scanned) });
  } catch (e) {
    throw toLeakFail(e);
  }
}
