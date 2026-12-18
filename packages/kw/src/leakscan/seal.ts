import type { AttemptEndPort, IdSource, SelfTestReceipt } from '../ports/attempt-end.js';
import type { Clock } from '../ports/fs.js';
import { canonicalJson, sha256Hex } from '../util/hash.js';
import { prepare, publish, writeNew } from './atomic.js';
import { verifyControlRoot, verifyDisjoint, type ControlGuard } from './control.js';
import { isFsExists } from './errid.js';
import { freezeWritable, type FreezeRoot } from './freeze.js';
import { readBounded, type SealFs } from './fsio.js';
import {
  encodeFiles,
  encodeSmall,
  FILES_MAX_BYTES,
  isoOf,
  RUN_ID_RE,
  SEAL_ID_RE,
  SEAL_MAX_ENTRIES,
  SMALL_RECORD_MAX,
  snapshotRootPath,
  validateFiles,
  validatePass,
  validateSeal,
  type FilesRecord,
  type LiveRec,
  type PassRecord,
  type RootRec,
  type SealRecord,
} from './records.js';
import { isCanonicalPath } from './entries.js';
import { DEFAULT_SCAN_LIMITS, scanSurfaces, snapshotReceipts, type ScanLimits } from './scan.js';
import {
  CHANNELS,
  LEAK_RULES_VERSION,
  leakFail,
  mapIo,
  toLeakFail,
  type CaptureReceipt,
  type ChannelId,
  type LeakCounters,
  type LeakHit,
  type RunLocation,
  type ScanResult,
  type SurfaceManifest,
  type SurfaceManifestEntry,
} from './types.js';
import { isProductionVocab, type LeakVocabulary } from './words.js';

/**
 * 封存(S5.5-b;CONTRACT §19.18):`sealRun` 是对外**唯一**的封存入口,没有可单独调用的「提交 PASS」。
 * 冻结一致性、陈旧判定、PASS 前核验全部复用 a 块的 `scanSurfaces`(同机同对象 `tree_sha256` 可比):
 * 一次封存 = 活跃面 2 次 + 快照面 2 次全扫(工作树各扫一次,不复制)。
 * 本模块不声称自己能证明停写:`AttemptEndPort` 租约与 `SelfTestReceipt` 是端口声明;租约说谎时,
 * 最终活跃扫描之后、`link` 之前的写入窗口是命名残余。
 */
export type SealRunInput = {
  readonly fs: SealFs;
  readonly vocab: LeakVocabulary;
  readonly runLocation: RunLocation;
  readonly run_id: string;
  /** 全部适用频道的活跃根(含 `tool_worktree`);语义同 `scanSurfaces`。 */
  readonly surfaces: Readonly<Partial<Record<ChannelId, string>>>;
  readonly receipts?: Readonly<Partial<Record<ChannelId, CaptureReceipt>>>;
  /** 控制目录:必须已存在、0700、属主 = uid,不在任何 git 树 / 工具仓库内,与全部面互不包含。 */
  readonly control_root: string;
  readonly guard: ControlGuard;
  readonly uid: number;
  readonly toolRepoRoot: string;
  readonly attemptEnd: AttemptEndPort;
  readonly selftest: SelfTestReceipt;
  readonly clock: Clock;
  readonly ids: IdSource;
  readonly limits?: Partial<ScanLimits>;
  /** 封存条目(文件 + 目录)上限;只能收紧(缺省与上限 200 000 取小),非正整数 -> `internal`。 */
  readonly maxEntries?: number;
  /** `files.json` 编码字节上限;只能收紧(缺省与 256 MiB 取小),非正整数 -> `internal`。超限 -> `limit` 且不写任何记录。 */
  readonly maxFilesBytes?: number;
};

export type SealOutcome =
  | {
      readonly outcome: 'hit';
      readonly hits: readonly LeakHit[];
      readonly hits_truncated: boolean;
      readonly counters: Readonly<LeakCounters>;
    }
  | {
      readonly outcome: 'passed';
      readonly run_id: string;
      readonly seal_id: string;
      readonly pass_sha256: string;
    };

const hitOf = (r: ScanResult): SealOutcome => ({
  outcome: 'hit',
  hits: r.hits,
  hits_truncated: r.hits_truncated,
  counters: r.counters,
});

const manifestOf = (r: ScanResult): SurfaceManifest => {
  if (r.manifest === null) throw leakFail('internal');
  return r.manifest;
};

type Proof = { attempt_id: string; sha256: string };

/**
 * 不可信数组的有界复制:先核 `Array.isArray`、只取一次 `length` 并与上限比较,再按下标逐项读值;
 * 不调用输入对象的 `.map` / 迭代器(数组可自带覆盖的方法)。非数组或超限 -> null。
 */
function copyArray(v: unknown, max: number): unknown[] | null {
  // MUTATION-ANCHOR: M-SEAL-PROOF-COPY(证明 / 回执里的数组只按下标有界复制,不调用输入对象的 .map / 迭代器)
  if (!Array.isArray(v)) return null;
  const n: unknown = (v as { length: unknown }).length;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0 || n > max) return null;
  const out: unknown[] = [];
  for (let k = 0; k < n; k++) out.push((v as unknown[])[k]);
  return out;
}

function entryOf(m: SurfaceManifest, id: ChannelId): SurfaceManifestEntry {
  const e = m.find((x) => x.channel_id === id);
  if (e === undefined) throw leakFail('internal');
  return e;
}

/** 租约的证明:标量在首个 await 之后一次读出,此后只用副本;任一不符 / 读取抛错 -> `attempt_not_ended`。 */
function readProof(
  lease: unknown,
  run_id: string,
  roots: ReadonlyMap<ChannelId, string>,
): { proof: Proof; stillHeld: () => Promise<boolean>; release: () => Promise<void> } {
  try {
    const l = lease as {
      proof: unknown;
      stillHeld: () => Promise<boolean>;
      release: () => Promise<void>;
    };
    const stillHeld = l.stillHeld.bind(l);
    const release = l.release.bind(l);
    const p = l.proof as {
      run_id?: unknown;
      attempt_id?: unknown;
      ended?: unknown;
      surfaces?: unknown;
    };
    const rawSurfaces = copyArray(p.surfaces, roots.size);
    const copy = {
      run_id: p.run_id,
      attempt_id: p.attempt_id,
      ended: p.ended,
      surfaces:
        rawSurfaces === null
          ? null
          : rawSurfaces.map((x) => {
              const s = x as { channel_id?: unknown; root_sha256?: unknown };
              return { channel_id: s.channel_id, root_sha256: s.root_sha256 };
            }),
    };
    if (
      copy.run_id !== run_id ||
      copy.ended !== true ||
      typeof copy.attempt_id !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(copy.attempt_id) ||
      copy.surfaces === null ||
      copy.surfaces.length !== roots.size
    )
      throw new Error('proof');
    const seen = new Set<unknown>();
    for (const s of copy.surfaces) {
      const root =
        typeof s.channel_id === 'string' ? roots.get(s.channel_id as ChannelId) : undefined;
      // MUTATION-ANCHOR: M-SEAL-LEASE-SURFACES(停写证明的频道集合必须恰为全部适用频道,且每项根摘要与入参相符)
      if (root === undefined || seen.has(s.channel_id) || s.root_sha256 !== sha256Hex(root))
        throw new Error('surfaces');
      seen.add(s.channel_id);
    }
    const ordered = CHANNELS.filter((c) => roots.has(c.id)).map((c) => ({
      channel_id: c.id,
      root_sha256: sha256Hex(roots.get(c.id) as string),
    }));
    return {
      proof: {
        attempt_id: copy.attempt_id,
        sha256: sha256Hex(
          canonicalJson({ run_id, attempt_id: copy.attempt_id, ended: true, surfaces: ordered }),
        ),
      },
      stillHeld,
      release,
    };
  } catch {
    throw leakFail('attempt_not_ended');
  }
}

/** 自测回执的快照(入参一次性读出,首个 await 之前):读取抛错 -> null(之后按「不符」处理)。 */
function snapshotSelftest(r: unknown, maxProbed: number): unknown {
  try {
    const x = r as {
      run_id?: unknown;
      completed?: unknown;
      probed?: unknown;
      readonly_fixture_hit?: unknown;
      probes_removed?: unknown;
    };
    return {
      run_id: x.run_id,
      completed: x.completed,
      probed: copyArray(x.probed, maxProbed),
      readonly_fixture_hit: x.readonly_fixture_hit,
      probes_removed: x.probes_removed,
    };
  } catch {
    return null;
  }
}

/** 自测回执:标量一次读出;run_id 相符、三个布尔都为 true、probed 恰为适用可写频道集合,否则 `attempt_not_ended`。 */
function readSelftest(
  r: unknown,
  run_id: string,
  writable: readonly ChannelId[],
): { sha256: string } {
  try {
    const x = r as {
      run_id?: unknown;
      completed?: unknown;
      probed?: unknown;
      readonly_fixture_hit?: unknown;
      probes_removed?: unknown;
    };
    const probed = copyArray(x.probed, writable.length);
    const c = {
      run_id: x.run_id,
      completed: x.completed,
      readonly_fixture_hit: x.readonly_fixture_hit,
      probes_removed: x.probes_removed,
    };
    // MUTATION-ANCHOR: M-SEAL-SELFTEST-RECEIPT(自测回执:run 相符、探测频道集合恰为适用可写面、探针已清除)
    if (
      c.run_id !== run_id ||
      c.completed !== true ||
      c.readonly_fixture_hit !== true ||
      c.probes_removed !== true ||
      probed === null ||
      probed.length !== writable.length ||
      new Set(probed).size !== writable.length ||
      !writable.every((w) => probed.includes(w))
    )
      throw new Error('selftest');
    return {
      sha256: sha256Hex(
        canonicalJson({
          run_id,
          completed: true,
          probed: [...writable],
          readonly_fixture_hit: true,
          probes_removed: true,
        }),
      ),
    };
  } catch {
    throw leakFail('attempt_not_ended');
  }
}

async function run(i: SealRunInput): Promise<SealOutcome> {
  // 0. 入参一次性快照(首个 await 之前):此后只用这些副本
  const { fs, vocab, runLocation: loc, run_id, control_root: controlRoot } = i;
  const { guard, uid, toolRepoRoot, attemptEnd, clock, ids } = i;
  const given: Record<string, unknown> =
    typeof i.surfaces === 'object' && i.surfaces !== null ? { ...i.surfaces } : {};
  const receipts = snapshotReceipts(i.receipts);
  const limits = i.limits === undefined ? undefined : { ...i.limits };
  const maxEntries = i.maxEntries === undefined ? SEAL_MAX_ENTRIES : i.maxEntries;
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw leakFail('internal');
  const maxFilesBytes = i.maxFilesBytes === undefined ? FILES_MAX_BYTES : i.maxFilesBytes;
  if (!Number.isSafeInteger(maxFilesBytes) || maxFilesBytes < 1) throw leakFail('internal');
  if (loc !== 'local' && loc !== 'remote') throw leakFail('internal');
  // MUTATION-ANCHOR: M-SELFTEST-SEAL-PROD-VOCAB(封存只认生产词表:仅标记词表即使能扫出 clean 也不得签发 PASS)
  if (!isProductionVocab(vocab)) throw leakFail('words_missing');
  // 回执按本次适用的可写频道数限长后再逐项复制(仍在首个 await 之前)
  const selftestIn = snapshotSelftest(
    i.selftest,
    CHANNELS.filter((c) => c[loc] && c.kind === 'writable').length,
  );
  if (typeof run_id !== 'string' || !RUN_ID_RE.test(run_id)) throw leakFail('control_unsafe');
  if (typeof controlRoot !== 'string' || typeof uid !== 'number') throw leakFail('control_unsafe');
  if (!isCanonicalPath(toolRepoRoot)) throw leakFail('control_unsafe');
  const seal_id = ids.next();
  if (typeof seal_id !== 'string' || !SEAL_ID_RE.test(seal_id)) throw leakFail('internal');
  for (const k of Object.keys(given))
    if (!CHANNELS.some((c) => c.id === k)) throw leakFail('coverage_mismatch');
  const liveRoots = new Map<ChannelId, string>();
  for (const spec of CHANNELS) {
    const v = given[spec.id];
    if (!spec[loc]) {
      if (v !== undefined) throw leakFail('coverage_mismatch');
      continue;
    }
    if (typeof v !== 'string' || !isCanonicalPath(v)) throw leakFail('surface_missing');
    liveRoots.set(spec.id, v);
  }
  const applicable = CHANNELS.filter((c) => c[loc]);
  const writable = applicable.filter((c) => c.kind === 'writable');
  const writableIds = writable.map((c) => c.id);
  const deps = { fs, guard, uid, toolRepoRoot };

  // 控制目录检查(任何写入之前;不过 -> control_unsafe 且零写入)
  const cid = await verifyControlRoot(deps, controlRoot);
  await verifyDisjoint(
    deps,
    controlRoot,
    cid,
    [...liveRoots].map(([channel_id, root]) => ({ channel_id, root })),
  );

  // 取租约并校验
  let lease: unknown;
  try {
    lease = await attemptEnd.hold(run_id);
  } catch {
    throw leakFail('attempt_not_ended');
  }
  let releaseFn: (() => Promise<void>) | null = null;
  try {
    try {
      releaseFn = (lease as { release: () => Promise<void> }).release.bind(lease);
    } catch {
      releaseFn = null;
    }
    const held = readProof(lease, run_id, liveRoots);
    const st = readSelftest(selftestIn, run_id, writableIds);
    return await sealWithLease({
      fs,
      vocab,
      loc,
      run_id,
      seal_id,
      controlRoot,
      given,
      receipts,
      limits,
      maxEntries: Math.min(SEAL_MAX_ENTRIES, maxEntries),
      maxFilesBytes: Math.min(FILES_MAX_BYTES, maxFilesBytes),
      clock,
      liveRoots,
      writable: writableIds,
      applicableIds: applicable.map((c) => c.id),
      proof: held.proof,
      stillHeld: held.stillHeld,
      selftest: st,
    });
  } finally {
    // MUTATION-ANCHOR: M-SEAL-LEASE-RELEASE(无论成败都释放租约;释放失败既不改变已提交的 PASS,也不掩盖在途错误)
    // 租约从冻结前持有到 PASS 提交(或失败)之后
    try {
      if (releaseFn !== null) await releaseFn();
    } catch {
      // 吞掉:见上
    }
  }
}

type SealCtx = {
  fs: SealFs;
  vocab: LeakVocabulary;
  loc: RunLocation;
  run_id: string;
  seal_id: string;
  controlRoot: string;
  given: Record<string, unknown>;
  receipts: Partial<Record<ChannelId, CaptureReceipt>>;
  limits: Partial<ScanLimits> | undefined;
  maxEntries: number;
  maxFilesBytes: number;
  clock: Clock;
  liveRoots: ReadonlyMap<ChannelId, string>;
  writable: readonly ChannelId[];
  applicableIds: readonly ChannelId[];
  proof: Proof;
  stillHeld: () => Promise<boolean>;
  selftest: { sha256: string };
};

async function sealWithLease(c: SealCtx): Promise<SealOutcome> {
  const { fs } = c;
  const scan = (
    surfaces: Record<string, unknown>,
    receipts: Partial<Record<ChannelId, CaptureReceipt>>,
  ): Promise<ScanResult> =>
    scanSurfaces({
      fs,
      vocab: c.vocab,
      runLocation: c.loc,
      surfaces: surfaces as Partial<Record<ChannelId, string>>,
      receipts,
      ...(c.limits === undefined ? {} : { limits: c.limits }),
    });

  // 1. L1:活跃面全扫。hit -> 不复制、不写任何文件
  const l1 = await scan(c.given, c.receipts);
  // MUTATION-ANCHOR: M-SEAL-HIT-NO-WRITE(L1 命中 -> hit 结局,不复制、不建封存目录、不写任何文件)
  if (l1.verdict === 'hit') return hitOf(l1);
  const m1 = manifestOf(l1);
  // 建封存目录之前就按 L1 清单判条目上限(文件 + 目录,跨可写面累计)
  let total = 0;
  for (const id of c.writable) {
    const e = entryOf(m1, id);
    total += e.files + e.dirs;
  }
  // MUTATION-ANCHOR: M-SEAL-ENTRY-CAP(建封存目录之前就按 L1 清单的 files + dirs 判封存条目上限;超限 -> limit 且零写入)
  if (total > c.maxEntries) throw leakFail('limit');

  // 2. 建封存目录(独占;已存在 -> seal_exists,不复用不续跑),复制全部适用可写面
  const sealDir = `${c.controlRoot}/${c.run_id}.${c.seal_id}`;
  try {
    // MUTATION-ANCHOR: M-SEAL-DIR-EXCL(封存目录独占创建:同一 seal_id 的第二次封存只能得到 seal_exists)
    await fs.mkdir(sealDir, 0o700);
  } catch (e) {
    throw isFsExists(e) ? leakFail('seal_exists') : mapIo(e, 'seal_io');
  }
  const freezeRoots: FreezeRoot[] = c.writable.map((id) => ({
    channel_id: id,
    root: c.liveRoots.get(id) as string,
  }));
  const frozen = await freezeWritable(fs, sealDir, freezeRoots, c.maxEntries, {
    fileBytes: Math.min(DEFAULT_SCAN_LIMITS.fileBytes, c.limits?.fileBytes ?? Infinity),
    totalBytes: Math.min(DEFAULT_SCAN_LIMITS.totalBytes, c.limits?.totalBytes ?? Infinity),
  });

  // 3. S1:快照根 + 活跃工作树;快照凭据由 L1 已验证过的凭据派生(只换 root_sha256),不导出派生函数
  const snapSurfaces: Record<string, unknown> = {};
  const snapReceipts: Partial<Record<ChannelId, CaptureReceipt>> = {};
  for (const f of frozen) {
    const root = snapshotRootPath(sealDir, f.channel_id, f.basename);
    snapSurfaces[f.channel_id] = root;
    const r = c.receipts[f.channel_id];
    if (r !== undefined) snapReceipts[f.channel_id] = { ...r, root_sha256: sha256Hex(root) };
  }
  for (const spec of CHANNELS) {
    if (spec.kind === 'readonly' && c.liveRoots.has(spec.id))
      snapSurfaces[spec.id] = c.liveRoots.get(spec.id);
  }
  const s1 = await scan(snapSurfaces, snapReceipts);
  if (s1.verdict === 'hit') return hitOf(s1);
  const m2 = manifestOf(s1);
  for (const f of frozen) {
    // MUTATION-ANCHOR: M-SEAL-THREE-WAY(每个可写频道的内容摘要:L1 = 复制清单算出 = S1 三方相等;否则 stale)
    const a = entryOf(m1, f.channel_id).content_sha256;
    const b = entryOf(m2, f.channel_id).content_sha256;
    if (a === null || a !== f.content_sha256 || a !== b) throw leakFail('stale');
  }
  for (const spec of CHANNELS) {
    if (spec.kind === 'readonly' && c.liveRoots.has(spec.id)) {
      const a = entryOf(m1, spec.id).tree_sha256;
      if (a === null || a !== entryOf(m2, spec.id).tree_sha256) throw leakFail('stale');
    }
  }

  // 4. files.json / seal.json / PASS 临时记录:全部写全 + fsync(此时时钟取值已定)
  const live: LiveRec[] = c.applicableIds.map((id) => {
    const e = entryOf(m1, id);
    return {
      channel_id: id,
      root_sha256: e.root_sha256 as string,
      tree_sha256: e.tree_sha256 as string,
    };
  });
  const roots: RootRec[] = frozen.map((f) => ({
    channel_id: f.channel_id,
    shape: f.shape,
    basename: f.basename,
  }));
  const rec: FilesRecord = {
    schema: 1,
    run_id: c.run_id,
    seal_id: c.seal_id,
    run_location: c.loc,
    attempt_id: c.proof.attempt_id,
    live,
    roots,
    manifest: m2,
    files: frozen.flatMap((f) => f.files),
  };
  // 先有界编码(超限 -> limit,此时还没有写任何记录),再把新构造的记录直接交给同一个校验函数(不经 JSON 往返)
  // MUTATION-ANCHOR: M-SEAL-FILES-ENCODE-FIRST(files.json 先有界编码、再校验刚构造的记录对象;超限 -> limit 且不写任何记录)
  const files = encodeFiles(rec, c.maxFilesBytes);
  try {
    validateFiles(rec, { run_id: c.run_id, seal_id: c.seal_id, sealDir });
  } catch {
    throw leakFail('internal'); // 写出前也过同一个校验函数:自己产出的东西不合格是实现错误
  }
  const sealRec: SealRecord = {
    surface_manifest_sha256: sha256Hex(canonicalJson(m2)),
    scanner_version: LEAK_RULES_VERSION,
    word_sources_present: true,
    verdict: 'clean',
    sealed_at: isoOf(c.clock.now()),
  };
  validateSeal(sealRec);
  const sealBytes = encodeSmall(sealRec);
  const passRec: PassRecord = {
    schema: 1,
    run_id: c.run_id,
    seal_id: c.seal_id,
    attempt_end_sha256: c.proof.sha256,
    selftest_sha256: c.selftest.sha256,
    seal_sha256: sha256Hex(sealBytes),
    files_sha256: files.sha256,
    passed_at: isoOf(c.clock.now()),
  };
  validatePass(passRec, { run_id: c.run_id, seal_id: c.seal_id });
  const passBytes = encodeSmall(passRec);

  await writeNew(fs, `${sealDir}/files.json`, files.chunks);
  await writeNew(fs, `${sealDir}/seal.json`, [sealBytes]);
  const prepared = await prepare(
    fs,
    `${sealDir}/tmp-${c.seal_id}`,
    `${sealDir}/pass.json`,
    passBytes,
  );
  try {
    // MUTATION-ANCHOR: M-SEAL-FSYNC-DIR-BEFORE(link 之前:封存目录 → 控制目录的目录项都已持久化)
    // 在第 5 步之前:封存目录 → 控制目录(目录项持久化),此后到 link 之间没有变更类操作
    await fs.fsyncDir(sealDir);
    await fs.fsyncDir(c.controlRoot);
  } catch (e) {
    throw mapIo(e, 'seal_io');
  }

  // 5. 复读三份记录 → S2 → L2(最后)→ stillHeld → 紧接 link
  const same = async (
    path: string,
    want: Buffer | { length: number; sha256: string },
  ): Promise<void> => {
    const got = await readBounded(
      fs,
      path,
      Buffer.isBuffer(want) ? SMALL_RECORD_MAX : FILES_MAX_BYTES,
      'seal_io',
      'seal_io',
    );
    // MUTATION-ANCHOR: M-SEAL-REREAD-RECORDS(link 之前复读三份记录,字节必须与刚写的一致)
    const ok =
      got !== null &&
      (Buffer.isBuffer(want)
        ? got.equals(want)
        : got.length === want.length && sha256Hex(got) === want.sha256);
    if (!ok) throw leakFail('seal_io');
  };
  await same(`${sealDir}/files.json`, files);
  await same(`${sealDir}/seal.json`, sealBytes);
  await same(prepared.tmp, passBytes);

  const s2 = await scan(snapSurfaces, snapReceipts);
  if (s2.verdict === 'hit') return hitOf(s2);
  // MUTATION-ANCHOR: M-SEAL-S2-EQUAL(S2 清单与 S1 逐字节相等:封存后快照面的任何变化都使 PASS 过期)
  if (canonicalJson(manifestOf(s2)) !== canonicalJson(m2)) throw leakFail('stale');

  const l2 = await scan(c.given, c.receipts);
  if (l2.verdict === 'hit') return hitOf(l2);
  const m3 = manifestOf(l2);
  for (const id of c.applicableIds) {
    // MUTATION-ANCHOR: M-SEAL-L2-EQUAL(最后一次活跃扫描:各频道 tree_sha256 = L1;封存后活跃面出现新字节 -> stale)
    if (entryOf(m3, id).tree_sha256 !== entryOf(m1, id).tree_sha256) throw leakFail('stale');
  }

  let heldNow = false;
  try {
    heldNow = (await c.stillHeld()) === true;
  } catch {
    heldNow = false;
  }
  // MUTATION-ANCHOR: M-SEAL-STILL-HELD(租约在 link 之前必须仍然有效;失效 -> 拒,且未发生 link)
  if (!heldNow) throw leakFail('attempt_not_ended');
  // stillHeld() 为 true 之后不再有任何 I/O:下一个操作就是 link
  await publish(fs, prepared, 'seal_exists', [sealDir, c.controlRoot]);
  return {
    outcome: 'passed',
    run_id: c.run_id,
    seal_id: c.seal_id,
    pass_sha256: sha256Hex(passBytes),
  };
}

export async function sealRun(input: SealRunInput): Promise<SealOutcome> {
  try {
    return await run(input);
  } catch (e) {
    throw toLeakFail(e);
  }
}
