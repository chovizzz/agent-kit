import { createHash } from 'node:crypto';
import type { IdSource } from '../ports/attempt-end.js';
import { identityOf, type Clock } from '../ports/fs.js';
import { canonicalJson, sha256Hex } from '../util/hash.js';
import { prepare, publish } from './atomic.js';
import { CAPTURE_CHANNELS } from '../ports/capture.js';
import { CAPTURE_ROOT_NAMES, makeCaptureRootVerifier } from './capture-map.js';
import { verifyControlRoot, verifyDisjoint, type ControlGuard } from './control.js';
import { enumerateIndependent } from './enumerate.js';
import { contentDigest, EntryQuota, type ContentItem, type EntryMeta } from './entries.js';
import { isFsNotFound } from './errid.js';
import { isCanonicalPath } from './entries.js';
import { CHUNK, existsNoFollow, type SealFs } from './fsio.js';
import {
  encodeSmall,
  isIsoUtc,
  isoOf,
  RUN_ID_RE,
  SEAL_ID_RE,
  type FileRec,
  type VoidRecord,
} from './records.js';
import { effectiveLimits, scanSurfaces, snapshotReceipts, type ScanLimits } from './scan.js';
import { sealedInternals, type SealedRun } from './sealed-run.js';
import {
  closedFailureOf,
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

/**
 * 内部判别(CONTRACT §20.13 第 5 条 / §20.13a B):拒绝引用时说明是哪一种。`new_hit` / `prefix_changed` 以本次调用
 * 原子写入作废记录成功为准;作废记录已存在(含写入时被并发写入抢先)一律 `already_void`。不事后读 `void.json` 推断。
 */
export type ReferenceVoidCause = 'already_void' | 'new_hit' | 'prefix_changed';
export type ReferenceDecision =
  | { readonly kind: 'authorized'; readonly auth: ReferenceAuthorization }
  | { readonly kind: 'void'; readonly cause: ReferenceVoidCause };

const voided = (cause: ReferenceVoidCause): ReferenceDecision =>
  Object.freeze({ kind: 'void', cause });

type CoreInput = Omit<AuthorizeReferenceInput, 'receipts'>;

/** 作废记录的写入(每个写入事务一次的控制目录检查 + 「写全 + fsync + link 不覆盖」);目标已存在 -> `already_void`。 */
async function writeVoidRecord(
  i: Pick<CoreInput, 'fs' | 'guard' | 'uid' | 'toolRepoRoot' | 'clock' | 'ids'>,
  g: ReturnType<typeof sealedInternals>,
  surfaceList: ReadonlyArray<{ channel_id: ChannelId; root: string }>,
  reason: VoidRecord['reason'],
): Promise<'written' | 'already_void'> {
  const { fs, guard, uid, toolRepoRoot, clock, ids } = i;
  const sealDir = g.sealDir;
  const voidPath = `${sealDir}/void.json`;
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
  // 目标已存在 -> already_void(并发作废);其他写失败 -> seal_io(仍是拒绝)
  try {
    await publish(fs, prepared, 'reference_void', [sealDir, g.controlRoot]);
  } catch (e) {
    if (closedFailureOf(e).reason === 'reference_void') return 'already_void';
    throw e;
  }
  return 'written';
}

async function authorize(i: AuthorizeReferenceInput): Promise<ReferenceDecision> {
  return core(i, snapshotReceipts(i.receipts));
}

async function core(
  i: CoreInput,
  receipts: Partial<Record<ChannelId, CaptureReceipt>>,
): Promise<ReferenceDecision> {
  // 入参一次性快照(首个 await 之前)
  const { fs, vocab, runLocation: loc, run } = i;
  const wdeps = {
    fs,
    guard: i.guard,
    uid: i.uid,
    toolRepoRoot: i.toolRepoRoot,
    clock: i.clock,
    ids: i.ids,
  };
  const given: Record<string, unknown> =
    typeof i.surfaces === 'object' && i.surfaces !== null ? { ...i.surfaces } : {};
  // 有效上限在首个 await 之前归一化一次(非法值 -> internal);扫描与第二遍共用这一份
  const limits = effectiveLimits(i.limits === undefined ? undefined : { ...i.limits });
  const g = sealedInternals(run);
  const sealDir = g.sealDir;
  const voidPath = `${sealDir}/void.json`;

  // 1. 已有 void.json -> reference_void(不看内容是否合法,存在即作废)
  // MUTATION-ANCHOR: M-SEAL-VOID-STICKY(void.json 存在即作废:不看内容,再次调用仍作废)
  if (await existsNoFollow(fs, voidPath, 'seal_io')) return voided('already_void');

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

  const writeVoid = async (reason: VoidRecord['reason']): Promise<ReferenceDecision> => {
    const w = await writeVoidRecord(wdeps, g, surfaceList, reason);
    // MUTATION-ANCHOR: M-RC-REF-AUTH(判别只认本次原子写入成功:写入时已存在 -> already_void,不按 reason 推断 new_hit)
    if (w === 'already_void') return voided('already_void');
    return voided(reason === 'hit' ? 'new_hit' : 'prefix_changed');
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
  if (await existsNoFollow(fs, voidPath, 'seal_io')) return voided('already_void');
  return Object.freeze({
    kind: 'authorized',
    auth: Object.freeze({
      run_id: g.files.run_id,
      seal_id: g.files.seal_id,
      live_manifest_sha256: sha256Hex(canonicalJson(manifest)),
    }),
  });
}

export async function authorizeReference(
  input: AuthorizeReferenceInput,
): Promise<ReferenceAuthorization> {
  let d: ReferenceDecision;
  try {
    d = await authorize(input);
  } catch (e) {
    throw toLeakFail(e);
  }
  // 公开行为不变:任何作废判别一律 reference_void
  if (d.kind !== 'authorized') throw leakFail('reference_void');
  return d.auth;
}

/** 同 `authorizeReference`,但拒绝引用时给出内部判别(§20.13 第 5 条);其余失败照旧抛封闭 reason。 */
export async function authorizeReferenceDetailed(
  input: AuthorizeReferenceInput,
): Promise<ReferenceDecision> {
  try {
    return await authorize(input);
  } catch (e) {
    throw toLeakFail(e);
  }
}

// ------------------------------------------------------------------------------------------------
// 事后引用入口(CONTRACT §20.13a B):采集会话已结束的另一个进程(`kw publish`)用。
// ------------------------------------------------------------------------------------------------

/** 采集频道之外的四个面(`local`):调用方给根路径;采集频道的根由本模块按固定布局推出。 */
type NonCaptureSurfaces = Readonly<
  Partial<Record<'data_dir' | 'storage_root' | 'external_out' | 'tool_worktree', string>>
>;

export type AuthorizeAfterRunInput = Omit<
  AuthorizeReferenceInput,
  'surfaces' | 'receipts' | 'runLocation'
> & {
  readonly surfaces: NonCaptureSurfaces;
  /** `kw leak-scan run` 当时的 `--capture-root`;采集根 = `<capture_root>/<run_id>/<固定名>`。 */
  readonly capture_root: string;
  /** 封存时的控制目录(与捕获根互不包含)。 */
  readonly control_root: string;
};

const NON_CAPTURE = ['data_dir', 'storage_root', 'external_out', 'tool_worktree'] as const;

function captureRootsOf(capture_root: string, run_id: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const ch of CAPTURE_CHANNELS)
    out[ch] = `${capture_root}/${run_id}/${CAPTURE_ROOT_NAMES[ch]}`;
  return out;
}

/** 入参一次性快照与形状核对;返回全部面(四个调用方给的 + 六个采集根)。 */
function surfacesAfterRun(i: AuthorizeAfterRunInput, run_id: string): Record<string, string> {
  const given: Record<string, unknown> =
    typeof i.surfaces === 'object' && i.surfaces !== null ? { ...i.surfaces } : {};
  const out: Record<string, string> = {};
  for (const k of Object.keys(given))
    if (!(NON_CAPTURE as readonly string[]).includes(k)) throw leakFail('coverage_mismatch');
  for (const k of NON_CAPTURE) {
    const v = given[k];
    if (!isCanonicalPath(v)) throw leakFail('coverage_mismatch');
    out[k] = v;
  }
  if (!isCanonicalPath(i.capture_root) || !RUN_ID_RE.test(run_id))
    throw leakFail('receipt_missing');
  return { ...out, ...captureRootsOf(i.capture_root, run_id) };
}

/**
 * 采集运行目录的事后复核,规则与采集会话签发凭据时相同(`adapters/capture-spawn` 的 `receipts()`):
 * 捕获根过控制目录同一套核验且与控制根、四个面互不包含(`makeCaptureRootVerifier`,同一实现);运行目录 0700 真实目录、属主、realpath = 字面;
 * 六个根:两个输出流是 0600 文件,其余是 0700 目录,属主相符,realpath = 字面。任一不符 -> `receipt_missing`。
 * 通过后由本模块生成内部凭据(按对象身份派生、互不相同);凭据不出模块,调用方无从构造。
 */
async function verifyCaptureRun(
  i: AuthorizeAfterRunInput,
  run_id: string,
  roots: Record<string, string>,
): Promise<Partial<Record<ChannelId, CaptureReceipt>>> {
  const { fs, uid } = i;
  const verifyRoot = makeCaptureRootVerifier({
    fs,
    guard: i.guard,
    uid,
    control_root: i.control_root,
    surface_roots: NON_CAPTURE.map((c) => ({ channel_id: c, root: roots[c] as string })),
  });
  try {
    // MUTATION-ANCHOR: M-RC-POSTHOC-CAPTURE-ROOT(事后入口复核捕获根:与采集会话同一套核验,不过即 receipt_missing)
    await verifyRoot(i.capture_root, i.toolRepoRoot);
    const runDir = `${i.capture_root}/${run_id}`;
    const st = await fs.lstat(runDir);
    if (
      st.kind !== 'dir' ||
      (st.mode & 0o7777) !== 0o700 ||
      st.uid !== uid ||
      (await fs.realpath(runDir)) !== runDir
    )
      throw new Error('run_dir');
    const out: Partial<Record<ChannelId, CaptureReceipt>> = {};
    for (const ch of CAPTURE_CHANNELS) {
      const root = roots[ch] as string;
      const s = await fs.lstat(root);
      const isFile = ch === 'proc_stdout' || ch === 'proc_stderr';
      // MUTATION-ANCHOR: M-RC-POSTHOC-CAPTURE-SHAPE(六个采集根逐个核类型 / 权限 / 属主 / realpath = 字面,任一不符 receipt_missing)
      if (
        s.kind !== (isFile ? 'file' : 'dir') ||
        (s.mode & 0o7777) !== (isFile ? 0o600 : 0o700) ||
        s.uid !== uid ||
        (await fs.realpath(root)) !== root
      )
        throw new Error('root');
      out[ch] = {
        channel_id: ch,
        root_sha256: sha256Hex(root),
        closed: true,
        capture_id: sha256Hex(
          ['kw-capture-posthoc-v1', run_id, ch, `${s.dev}:${s.ino}`].join('\0'),
        ),
      };
    }
    return out;
  } catch {
    throw leakFail('receipt_missing');
  }
}

/**
 * 事后引用(§20.13a B):不收调用方凭据,自己复核采集运行目录后,走与 `authorizeReference` 同一份实现
 * (作废粘性、按 `files.live` 核根摘要、全扫、第二遍前缀与 stale、写作废记录)。只支持 `local`。
 * 命名残余:不能证明采集助手之外没人往采集根追加过(追加内容照扫、前缀照核)。
 */
export async function authorizeReferenceAfterRun(
  input: AuthorizeAfterRunInput,
): Promise<ReferenceDecision> {
  try {
    // 入参一次性快照(首个 await 之前)
    const i: AuthorizeAfterRunInput = { ...input };
    const run_id = sealedInternals(i.run).files.run_id;
    const roots = surfacesAfterRun(i, run_id);
    const receipts = await verifyCaptureRun(i, run_id, roots);
    // MUTATION-ANCHOR: M-RC-APPEND-ONLY(事后入口走同一核心:全扫 + 第二遍前缀;跳过即改写既有字节仍可发布)
    return await core({ ...i, runLocation: 'local', surfaces: roots }, receipts);
  } catch (e) {
    throw toLeakFail(e);
  }
}

/**
 * 上传前扫描命中(§20.13 第 6 条):为该 run 写作废记录(`reason:'hit'`)。与引用路径同一个写入原语与写前检查;
 * 面的清单按事后入口同一布局推出(不复核采集目录:作废只会收紧)。返回 `written` 或 `already_void`。
 */
export async function voidRunForUploadHit(
  input: Omit<AuthorizeAfterRunInput, 'vocab' | 'limits'>,
): Promise<'written' | 'already_void'> {
  try {
    const i = { ...input };
    const g = sealedInternals(i.run);
    const roots = surfacesAfterRun(i as AuthorizeAfterRunInput, g.files.run_id);
    const list = g.files.live.map((l) => {
      const root = roots[l.channel_id];
      if (root === undefined) throw leakFail('coverage_mismatch');
      return { channel_id: l.channel_id, root };
    });
    // MUTATION-ANCHOR: M-RC-SCAN-VOID(上传扫描命中必须为该 run 写作废记录;不写 -> 同一 run 可再次发布)
    return await writeVoidRecord(i, g, list, 'hit');
  } catch (e) {
    throw toLeakFail(e);
  }
}
