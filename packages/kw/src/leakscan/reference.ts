import { createHash } from 'node:crypto';
import type { IdSource } from '../ports/attempt-end.js';
import { identityOf, type Clock } from '../ports/fs.js';
import { canonicalJson, sha256Hex } from '../util/hash.js';
import { prepare, publish } from './atomic.js';
import { verifyControlRoot, verifyDisjoint, type ControlGuard } from './control.js';
import { enumerateIndependent } from './enumerate.js';
import { contentDigest, EntryQuota, type ContentItem, type EntryMeta } from './entries.js';
import { isFsNotFound } from './errid.js';
import { CHUNK, existsNoFollow, type SealFs } from './fsio.js';
import {
  encodeSmall,
  isIsoUtc,
  isoOf,
  SEAL_ID_RE,
  type FileRec,
  type VoidRecord,
} from './records.js';
import { effectiveLimits, scanSurfaces, snapshotReceipts, type ScanLimits } from './scan.js';
import { sealedInternals, type SealedRun } from './sealed-run.js';
import {
  leakFail,
  mapIo,
  toLeakFail,
  type CaptureReceipt,
  type ChannelId,
  type RunLocation,
} from './types.js';
import type { LeakVocabulary } from './words.js';

/**
 * PASS 之后「授权后续引用」(S5.5-b;CONTRACT §19.18):核原前缀、扫新增范围含交界。
 * 追加内容含命中 / 已封存前缀被改 -> 写 `void.json`(与 PASS 同一个「写全 + fsync + link 不覆盖」原语)并拒绝;
 * 已有 `void.json` 的 run 一律 `reference_void`。新增字节**不进**任何已封存内容;要重新封存须新 seal_id 走 `sealRun`。
 * 结果只对那一刻成立。
 */
export type AuthorizeReferenceInput = {
  readonly fs: SealFs;
  readonly vocab: LeakVocabulary;
  readonly runLocation: RunLocation;
  readonly run: SealedRun;
  /** 全部适用频道的活跃根(含工作树),语义同 `scanSurfaces`。 */
  readonly surfaces: Readonly<Partial<Record<ChannelId, string>>>;
  readonly receipts?: Readonly<Partial<Record<ChannelId, CaptureReceipt>>>;
  readonly guard: ControlGuard;
  readonly uid: number;
  readonly toolRepoRoot: string;
  readonly clock: Clock;
  readonly ids: IdSource;
  readonly limits?: Partial<ScanLimits>;
};

export type ReferenceAuthorization = {
  readonly run_id: string;
  readonly seal_id: string;
  readonly live_manifest_sha256: string;
};

type Live = { size: number; full: string; prefix: string };
/** 第二遍的读取量计量:跨面累计;单文件与累计都按扫描用的同一份有效上限。 */
type Meter = { used: number; readonly fileBytes: number; readonly totalBytes: number };

/** 读一遍活跃文件:同时算全文 sha 与前 `prefixLen` 字节的 sha;身份 / 大小 / mtime 前后不变,否则 `surface_changed`。 */
async function hashLive(
  fs: SealFs,
  path: string,
  meta: EntryMeta,
  prefixLen: number,
  meter: Meter,
): Promise<Live> {
  let fd: number;
  try {
    fd = await fs.open(path, 'read');
  } catch (e) {
    throw isFsNotFound(e) ? leakFail('surface_changed') : mapIo(e, 'surface_unreadable');
  }
  let out: Live | null = null;
  let failed = false;
  let err: unknown = undefined;
  try {
    const pre = await fs.fstat(fd);
    if (
      pre.kind !== 'file' ||
      identityOf(pre) !== `${meta.dev}:${meta.ino}` ||
      pre.size !== meta.size
    )
      throw leakFail('surface_changed');
    const full = createHash('sha256');
    const prefix = createHash('sha256');
    let total = 0;
    for (;;) {
      const c = await fs.read(fd, CHUNK);
      if (c.length === 0) break;
      if (total + c.length > pre.size) throw leakFail('surface_changed');
      // MUTATION-ANCHOR: M-SEAL-REF-READ-METER(第二遍读取时继续计量:单文件与跨面累计超有效上限 -> limit,不写 void)
      meter.used += c.length;
      if (total + c.length > meter.fileBytes || meter.used > meter.totalBytes)
        throw leakFail('limit');
      const room = Math.max(0, Math.min(c.length, prefixLen - total));
      if (room > 0) prefix.update(c.subarray(0, room));
      full.update(c);
      total += c.length;
    }
    const post = await fs.fstat(fd);
    if (
      identityOf(post) !== identityOf(pre) ||
      post.size !== pre.size ||
      post.mtimeNs !== pre.mtimeNs ||
      total !== pre.size
    )
      throw leakFail('surface_changed');
    out = { size: total, full: full.digest('hex'), prefix: prefix.digest('hex') };
  } catch (e) {
    failed = true;
    err = e;
  }
  try {
    await fs.close(fd);
  } catch (e) {
    if (!failed) {
      failed = true;
      err = e;
    }
  }
  if (failed) throw mapIo(err, 'surface_unreadable');
  return out as Live;
}

async function authorize(i: AuthorizeReferenceInput): Promise<ReferenceAuthorization> {
  // 入参一次性快照(首个 await 之前)
  const { fs, vocab, runLocation: loc, run, guard, uid, toolRepoRoot, clock, ids } = i;
  const given: Record<string, unknown> =
    typeof i.surfaces === 'object' && i.surfaces !== null ? { ...i.surfaces } : {};
  const receipts = snapshotReceipts(i.receipts);
  // 有效上限在首个 await 之前归一化一次(非法值 -> internal);扫描与第二遍共用这一份
  const limits = effectiveLimits(i.limits === undefined ? undefined : { ...i.limits });
  const g = sealedInternals(run);
  const sealDir = g.sealDir;
  const voidPath = `${sealDir}/void.json`;
  const refusal = (): never => {
    throw leakFail('reference_void');
  };

  // 1. 已有 void.json -> reference_void(不看内容是否合法,存在即作废)
  // MUTATION-ANCHOR: M-SEAL-VOID-STICKY(void.json 存在即作废:不看内容,再次调用仍作废)
  if (await existsNoFollow(fs, voidPath, 'seal_io')) return refusal();

  // 2. 活跃根摘要必须与记录相符(不符 -> coverage_mismatch,不写 void)
  if (loc !== g.files.run_location) throw leakFail('coverage_mismatch');
  // MUTATION-ANCHOR: M-SEAL-REF-ROOTS(活跃根摘要必须与封存记录相符;不符 -> coverage_mismatch 且不写 void)
  for (const l of g.files.live) {
    const v = given[l.channel_id];
    if (typeof v !== 'string' || sha256Hex(v) !== l.root_sha256)
      throw leakFail('coverage_mismatch');
  }
  const surfaceList = g.files.live.map((l) => ({
    channel_id: l.channel_id,
    root: given[l.channel_id] as string,
  }));

  const writeVoid = async (reason: VoidRecord['reason']): Promise<never> => {
    // MUTATION-ANCHOR: M-SEAL-VOID-CONTROL-CHECK(写 void 之前重做控制目录完整检查:每个写入事务一次)
    // 每个写入事务一次的控制目录完整检查,在准备临时文件之前
    const deps = { fs, guard, uid, toolRepoRoot };
    const cid = await verifyControlRoot(deps, g.controlRoot);
    await verifyDisjoint(deps, g.controlRoot, cid, surfaceList);
    // 封存子目录本身也要仍是真实目录(0700、属主相符):防句柄签发后被换成链接而把 void 写到别处
    // MUTATION-ANCHOR: M-SEAL-VOID-SEALDIR-CHECK(写 void 前核封存子目录仍是真实 0700 目录,否则 control_unsafe 且零写入)
    let sst;
    try {
      sst = await fs.lstat(sealDir);
    } catch {
      throw leakFail('control_unsafe');
    }
    if (sst.kind !== 'dir' || (sst.mode & 0o7777) !== 0o700 || sst.uid !== uid)
      throw leakFail('control_unsafe');
    const tmpId = ids.next();
    if (typeof tmpId !== 'string' || !SEAL_ID_RE.test(tmpId)) throw leakFail('internal');
    const rec: VoidRecord = {
      schema: 1,
      run_id: g.files.run_id,
      seal_id: g.files.seal_id,
      pass_sha256: g.pass_sha256,
      reason,
      at: isoOf(clock.now()),
    };
    if (!isIsoUtc(rec.at)) throw leakFail('internal');
    const prepared = await prepare(fs, `${sealDir}/tmp-void-${tmpId}`, voidPath, encodeSmall(rec));
    // 目标已存在 -> reference_void;其他写失败 -> seal_io(仍是拒绝)
    await publish(fs, prepared, 'reference_void', [sealDir, g.controlRoot]);
    return refusal();
  };

  // 3. 活跃面全扫(旧尾与新内容交界天然覆盖);hit -> 作废。扫描 / I/O 失败 -> 原 reason,不写 void
  const scan = await scanSurfaces({
    fs,
    vocab,
    runLocation: loc,
    surfaces: given as Partial<Record<ChannelId, string>>,
    receipts,
    limits,
  });
  // MUTATION-ANCHOR: M-SEAL-REF-HIT-VOIDS(活跃面命中 -> 写 void.json 并拒绝,不看前缀证据)
  if (scan.verdict === 'hit') return await writeVoid('hit');
  const manifest = scan.manifest;
  if (manifest === null) throw leakFail('internal');

  // 4. 第二遍:全部适用频道(工作树含在内)按固定顺序先枚举、按枚举大小预检读取预算,再逐文件读;
  //    同时算全文 sha 与前 size 字节 sha;先收集差异,再决定写不写 void
  const quota = new EntryQuota(limits.files);
  const sealedBy = new Map<string, Map<string, FileRec>>();
  for (const f of g.files.files) {
    const m = sealedBy.get(f.channel_id) ?? new Map<string, FileRec>();
    m.set(f.rel, f);
    sealedBy.set(f.channel_id, m);
  }
  type Round = {
    channel_id: ChannelId;
    livePath: string;
    isDir: boolean;
    list: EntryMeta[];
  };
  const rounds: Round[] = [];
  let planned = 0;
  for (const l of g.files.live) {
    const livePath = given[l.channel_id] as string;
    let lst;
    try {
      lst = await fs.lstat(livePath);
    } catch (e) {
      throw isFsNotFound(e) ? leakFail('surface_changed') : mapIo(e, 'surface_unreadable');
    }
    if (lst.kind !== 'dir' && lst.kind !== 'file') throw leakFail('unsupported_kind');
    const cut = livePath.lastIndexOf('/');
    const list =
      lst.kind === 'dir'
        ? await enumerateIndependent(fs, livePath, '', quota)
        : await enumerateIndependent(fs, livePath.slice(0, cut), livePath.slice(cut + 1), quota);
    // 打开任何文件之前按枚举大小预检单文件与跨面累计字节(链接目标串同口径)
    // MUTATION-ANCHOR: M-SEAL-REF-BUDGET-PRECHECK(第二遍打开前按枚举大小预检单文件与跨面累计字节;超 -> limit,超额文件不被打开)
    for (const e of list) {
      if (e.kind === 'file') {
        if (e.size > limits.fileBytes) throw leakFail('limit');
        planned += e.size;
      } else if (e.kind === 'symlink') {
        const n = e.link?.length ?? 0;
        if (n > limits.fileBytes) throw leakFail('limit');
        planned += n;
      }
      if (planned > limits.totalBytes) throw leakFail('limit');
    }
    rounds.push({ channel_id: l.channel_id, livePath, isDir: lst.kind === 'dir', list });
  }
  const meter: Meter = { used: 0, fileBytes: limits.fileBytes, totalBytes: limits.totalBytes };
  let prefixChanged = false;
  for (const round of rounds) {
    const { livePath, list } = round;
    const sealed = sealedBy.get(round.channel_id) ?? new Map<string, FileRec>();
    const seen = new Map<string, { kind: EntryMeta['kind']; size: number; prefix: string }>();
    const items: ContentItem[] = [];
    for (const e of list) {
      const rel = e.rel.toString('utf8');
      if (e.kind === 'dir') {
        items.push({ rel: e.rel, kind: 'dir', size: 0, sha: null });
        seen.set(rel, { kind: 'dir', size: 0, prefix: '' });
      } else if (e.kind === 'symlink') {
        items.push({
          rel: e.rel,
          kind: 'symlink',
          size: e.size,
          sha: sha256Hex(e.link ?? Buffer.alloc(0)),
        });
        seen.set(rel, { kind: 'symlink', size: e.size, prefix: '' });
      } else {
        const want = sealed.get(rel);
        const path = round.isDir && rel !== '' ? `${livePath}/${rel}` : livePath;
        const h = await hashLive(
          fs,
          path,
          e,
          want !== undefined && want.kind === 'file' ? want.size : 0,
          meter,
        );
        items.push({ rel: e.rel, kind: 'file', size: h.size, sha: h.full });
        seen.set(rel, { kind: 'file', size: h.size, prefix: h.prefix });
      }
    }
    // 扫得 A、第二遍遇 B:全文内容摘要与第 3 步扫描值不等 -> stale(不写 void,可重试)。全部适用频道都核(可写面与工作树),前缀只核可写面
    // MUTATION-ANCHOR: M-SEAL-REF-STALE-NO-VOID(第二遍读到的内容与扫描值不等 -> stale 且不写 void)
    const scanned = manifest.find((m) => m.channel_id === round.channel_id)?.content_sha256;
    if (scanned === undefined || scanned === null || scanned !== contentDigest(items))
      throw leakFail('stale');
    for (const [rel, f] of sealed) {
      const now = seen.get(rel);
      if (now === undefined || now.kind !== f.kind)
        prefixChanged = true; // 缺失 / 类型变
      else if (f.kind === 'file' && (now.size < f.size || now.prefix !== f.sha256))
        prefixChanged = true; // 截断 / 前缀不符
    }
  }
  // MUTATION-ANCHOR: M-SEAL-REF-PREFIX(已封存前缀被改 / 截断 / 缺失 / 类型变 -> 写 void.json(prefix_changed)并拒绝)
  if (prefixChanged) return await writeVoid('prefix_changed');

  // 5. 末次再查 void.json 不存在
  if (await existsNoFollow(fs, voidPath, 'seal_io')) return refusal();
  return {
    run_id: g.files.run_id,
    seal_id: g.files.seal_id,
    live_manifest_sha256: sha256Hex(canonicalJson(manifest)),
  };
}

export async function authorizeReference(
  input: AuthorizeReferenceInput,
): Promise<ReferenceAuthorization> {
  try {
    return await authorize(input);
  } catch (e) {
    throw toLeakFail(e);
  }
}
