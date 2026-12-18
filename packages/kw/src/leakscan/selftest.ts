import type { IdSource, SelfTestReceipt } from '../ports/attempt-end.js';
import type { CapturePort } from '../ports/capture.js';
import { CAPTURE_CHANNELS, PROBE_ENV_OF } from '../ports/capture.js';
import { sha256Hex } from '../util/hash.js';
import { captureReceipts, launchCapture } from './capture-map.js';
import { isCanonicalPath } from './entries.js';
import { isFsNotFound } from './errid.js';
import type { SealFs } from './fsio.js';
import { RUN_ID_RE } from './records.js';
import { scanSurfaces, type ScanLimits } from './scan.js';
import {
  CHANNELS,
  closedFailureOf,
  leakFail,
  toLeakFail,
  type CaptureReceipt,
  type ChannelId,
  type LeakHit,
  type SurfaceManifestEntry,
} from './types.js';
import { markerOnlyVocabulary } from './words.js';

/**
 * 植入自测(CONTRACT §19.20;S5.5-c2):在**生产写入停止之后、`sealRun` 之前**,证明「每个适用可写频道都真的能检出泄露」。
 *
 * - A 探针会话:用**同一个** `CapturePort.launch` 起探针子进程(`node <adapters/capture-probe 入口>`,参数数组),向 stdout / stderr 各写自己频道的标记,
 *   并在 4 个目录频道各写一个含该频道标记的文件(经 `KW_CAPTURE_*` 路径 + `KW_PROBE_*` 标记);另在探针运行目录里建 3 个树形频道的探针目录
 *   与 1 个只读夹具目录(`tool_worktree` 位置,words 规则档)。对每个频道**逐标记隔离扫描**(仅标记词表,只含该标记):命中必须**只**在本频道。
 * - B 生产根探针:在 `data_dir` / `storage_root` / `external_out` 各写 `.kw-probe-<id>`(O_EXCL 0600),用仅含这 3 个标记的词表对**真实**面扫一次,
 *   每个根恰 1 条标记命中且路径摘要等于该探针文件;工作树条目与启动前基准(扫描器口径)一致,否则 `worktree_changed`。
 * - 清除并核对:探针运行目录整树、生产根探针文件;最终 lstat 必须 ENOENT,否则 `selftest_failed{residue}`。
 * 标记**保留在生产词表里**(runner 载入词表时带上),所以任何残留都会让生产扫描命中。自测命中是预期的,不产生 HIT 结局。
 */

/** 10 个适用(local)频道的标记 id:9 个可写 + 只读夹具(`tool_worktree` 位置)。 */
export const PROBE_CHANNELS: readonly ChannelId[] = Object.freeze(
  CHANNELS.filter((c) => c.local).map((c) => c.id),
);
export type ProbeMarkers = Readonly<Partial<Record<ChannelId, string>>>;

const HEX32 = /^[0-9a-f]{32}$/;
const nextId = (ids: IdSource): string => {
  const v = ids.next();
  if (typeof v !== 'string' || !HEX32.test(v)) throw leakFail('internal');
  return v;
};

/** 运行时拼装的合成标记:`kwprobe-<频道>-<32hex>`,每个频道各一个、互不相同(`IdSource` 生成)。 */
export function makeProbeMarkers(ids: IdSource): ProbeMarkers {
  const out: Partial<Record<ChannelId, string>> = {};
  for (const id of PROBE_CHANNELS) out[id] = `kwprobe-${id}-${nextId(ids)}`;
  return Object.freeze(out);
}
export const markerList = (m: ProbeMarkers): string[] =>
  PROBE_CHANNELS.map((c) => m[c]).filter((x): x is string => typeof x === 'string');

export type SelfTestInput = {
  readonly fs: SealFs;
  /** 生产 run 的 id(回执绑定它)。 */
  readonly run_id: string;
  readonly markers: ProbeMarkers;
  readonly ids: IdSource;
  readonly capture: CapturePort;
  readonly capture_root: string;
  readonly tool_repo_root: string;
  /** 探针子进程的可执行文件(绝对路径;参数数组启动)与探针入口脚本(`adapters/capture-probe`;绝对路径)。 */
  readonly node: string;
  readonly probe_entry: string;
  readonly signal: AbortSignal;
  /** 生产的 10 个适用频道根(local)。 */
  readonly surfaces: Readonly<Partial<Record<ChannelId, string>>>;
  /** 生产采集的 6 个凭据。 */
  readonly receipts: Readonly<Partial<Record<ChannelId, CaptureReceipt>>>;
  /** 启动前同口径(扫描器)的工作树清单项。 */
  readonly worktree_baseline: SurfaceManifestEntry;
  readonly limits?: Partial<ScanLimits>;
};

const TREE_PROBES = ['data_dir', 'storage_root', 'external_out'] as const;
const MAX_REMOVE_ENTRIES = 100_000;

/** 独占创建小文件(0600)并 fsync。 */
async function writeNew(fs: SealFs, path: string, text: string): Promise<void> {
  const fd = await fs.open(path, 'create_excl', 0o600);
  try {
    await fs.write(fd, new TextEncoder().encode(text));
    await fs.fsync(fd);
  } finally {
    await fs.close(fd);
  }
}

/** 按 lstat 逐项删除(不跟随链接;不越过 `dev`);条目数有上限。 */
async function removeTree(
  fs: SealFs,
  path: string,
  dev: string,
  budget: { n: number },
): Promise<void> {
  if (++budget.n > MAX_REMOVE_ENTRIES) throw leakFail('limit');
  const st = await fs.lstat(path);
  if (st.dev !== dev) throw leakFail('selftest_failed', 'residue');
  if (st.kind === 'dir') {
    for (const name of await fs.listdir(path, MAX_REMOVE_ENTRIES))
      await removeTree(fs, `${path}/${name}`, dev, budget);
    await fs.rmdir(path);
  } else await fs.unlink(path);
}

async function isGone(fs: SealFs, path: string): Promise<boolean> {
  try {
    await fs.lstat(path);
    return false;
  } catch (e) {
    if (isFsNotFound(e)) return true;
    throw e;
  }
}

/** 标记命中的规则 id(`variants.ts` 的 `word:<词类>:raw`)。 */
const MARKER_RULE = 'word:synthetic_marker:raw';

/** 命中 -> 逐频道计数(只看标记规则;内置规则的命中归 `sealRun` 的 L1 报 HIT)。 */
function markerHits(hits: readonly LeakHit[]): Map<ChannelId, LeakHit[]> {
  const m = new Map<ChannelId, LeakHit[]>();
  for (const h of hits) {
    if (h.rule_id !== MARKER_RULE) continue;
    const l = m.get(h.channel_id) ?? [];
    l.push(h);
    m.set(h.channel_id, l);
  }
  return m;
}

async function probeSession(i: SelfTestInput, probeRunId: string): Promise<void> {
  const env: Record<string, string> = {};
  for (const ch of CAPTURE_CHANNELS) {
    const m = i.markers[ch];
    if (typeof m !== 'string') throw leakFail('internal');
    env[PROBE_ENV_OF[ch]] = m;
  }
  // MUTATION-ANCHOR: M-SELFTEST-REAL-CAPTURE(探针必须走同一个 CapturePort.launch:绕开它直接写文件就测不到真实捕获路径的漏报)
  const session = await launchCapture(i.capture, {
    run_id: probeRunId,
    capture_root: i.capture_root,
    tool_repo_root: i.tool_repo_root,
    child: { file: i.node, args: [i.probe_entry], cwd: i.capture_root, env },
    signal: i.signal,
  });
  if (session.outcome.exit_code !== 0 || session.outcome.signal !== null)
    throw leakFail('selftest_failed', 'probe');
  const receipts = await captureReceipts(session);
  const roots = session.roots;
  const runDir = roots.proc_stdout.slice(0, roots.proc_stdout.lastIndexOf('/'));
  if (runDir !== `${i.capture_root}/${probeRunId}`) throw leakFail('selftest_failed', 'probe');
  for (const ch of CAPTURE_CHANNELS) {
    const r = roots[ch];
    if (!isCanonicalPath(r) || r.slice(0, r.lastIndexOf('/')) !== runDir)
      throw leakFail('selftest_failed', 'probe');
  }
  const surfaces: Record<string, string> = {};
  for (const ch of CAPTURE_CHANNELS) surfaces[ch] = roots[ch];
  // 树形频道与只读夹具:探针目录(各含一个本频道标记文件)
  for (const ch of [...TREE_PROBES, 'tool_worktree'] as const) {
    const m = i.markers[ch];
    if (typeof m !== 'string') throw leakFail('internal');
    const dir = `${runDir}/probe-${ch}`;
    await i.fs.mkdir(dir, 0o700);
    await writeNew(i.fs, `${dir}/${ch === 'tool_worktree' ? 'fixture' : 'probe'}.txt`, `${m}\n`);
    surfaces[ch] = dir;
  }
  // 逐标记隔离扫描:仅标记词表(只含该频道的标记),命中必须只在本频道
  for (const ch of PROBE_CHANNELS) {
    const marker = i.markers[ch];
    if (typeof marker !== 'string') throw leakFail('internal');
    const vocab = markerOnlyVocabulary([marker]);
    let res;
    try {
      res = await scanSurfaces({
        fs: i.fs,
        vocab,
        runLocation: 'local',
        surfaces: surfaces as Partial<Record<ChannelId, string>>,
        receipts: receipts as Partial<Record<ChannelId, CaptureReceipt>>,
        ...(i.limits === undefined ? {} : { limits: i.limits }),
      });
    } finally {
      vocab.dispose();
    }
    // 命中数撞上上限:与生产根探针同口径,按 `limit` 失败
    if (res.hits_truncated) throw leakFail('limit');
    const by = markerHits(res.hits);
    // MUTATION-ANCHOR: M-SELFTEST-CROSSED(串线:本频道的标记出现在别的频道 -> crossed,不能只看「本频道有命中」)
    for (const other of by.keys()) if (other !== ch) throw leakFail('selftest_failed', 'crossed');
    // MUTATION-ANCHOR: M-SELFTEST-MISSED(每个频道必须检出本频道标记:漏一个即失败;只读夹具单列 fixture)
    if ((by.get(ch)?.length ?? 0) < 1)
      throw leakFail('selftest_failed', ch === 'tool_worktree' ? 'fixture' : 'missed');
  }
}

/** 删除探针运行目录整树并核对 ENOENT。 */
async function cleanProbeRun(
  fs: SealFs,
  capture_root: string,
  probeRunId: string,
): Promise<boolean> {
  const runDir = `${capture_root}/${probeRunId}`;
  try {
    const st = await fs.lstat(runDir);
    if (st.kind !== 'dir') return false;
    await removeTree(fs, runDir, st.dev, { n: 0 });
  } catch (e) {
    if (!isFsNotFound(e)) return false;
  }
  try {
    return await isGone(fs, runDir);
  } catch {
    return false;
  }
}

/** 生产根探针:写 -> 扫 -> 断言 -> 删(`finally` 尽力删,最终 lstat 非 ENOENT 即残留)。 */
async function prodRootProbes(i: SelfTestInput): Promise<void> {
  const files = new Map<ChannelId, { path: string; rel: string }>();
  for (const ch of TREE_PROBES) {
    const root = i.surfaces[ch];
    if (typeof root !== 'string') throw leakFail('surface_missing');
    const rel = `.kw-probe-${nextId(i.ids)}`;
    files.set(ch, { path: `${root}/${rel}`, rel });
  }
  let residue = false;
  let failure: unknown;
  try {
    for (const ch of TREE_PROBES) {
      const f = files.get(ch);
      const m = i.markers[ch];
      if (f === undefined || typeof m !== 'string') throw leakFail('internal');
      await writeNew(i.fs, f.path, `${m}\n`);
    }
    const vocab = markerOnlyVocabulary(TREE_PROBES.map((c) => i.markers[c] as string));
    let res;
    try {
      res = await scanSurfaces({
        fs: i.fs,
        vocab,
        runLocation: 'local',
        surfaces: i.surfaces,
        receipts: i.receipts,
        ...(i.limits === undefined ? {} : { limits: i.limits }),
      });
    } finally {
      vocab.dispose();
    }
    // 命中数撞上上限:输出被截断,无法证明恰 1 条,按封闭 reason `limit` 失败(而非误报为 missed / worktree_changed)
    if (res.hits_truncated) throw leakFail('limit');
    const by = markerHits(res.hits);
    for (const ch of by.keys())
      if (!(TREE_PROBES as readonly string[]).includes(ch))
        throw leakFail('selftest_failed', 'crossed');
    for (const ch of TREE_PROBES) {
      const f = files.get(ch) as { path: string; rel: string };
      const got = by.get(ch) ?? [];
      // MUTATION-ANCHOR: M-SELFTEST-PROD-ROOT(生产根探针:每个根恰 1 条标记命中且路径摘要等于该探针文件;少 / 多 / 落在别处都失败)
      if (got.length === 0) throw leakFail('selftest_failed', 'missed');
      if (got.length !== 1 || got[0]?.path_sha256_16 !== sha256Hex(f.rel).slice(0, 16))
        throw leakFail('selftest_failed', 'crossed');
    }
    // 7.8.1:真实工作树的清单项与启动前基准(扫描器口径)相等;不等 -> worktree_changed(§7.9.1 裁定:同口径内容比对)
    const wt = res.manifest?.find((e) => e.channel_id === 'tool_worktree');
    const b = i.worktree_baseline;
    // MUTATION-ANCHOR: M-SELFTEST-WORKTREE-COVERAGE(自测里对真实工作树的清单项与启动前基准逐项相等:files / dirs / bytes / 两个摘要 / 根摘要)
    if (
      wt === undefined ||
      wt.files !== b.files ||
      wt.dirs !== b.dirs ||
      wt.bytes !== b.bytes ||
      wt.tree_sha256 !== b.tree_sha256 ||
      wt.content_sha256 !== b.content_sha256 ||
      wt.root_sha256 !== b.root_sha256
    )
      throw leakFail('worktree_changed');
  } catch (e) {
    failure = e;
  }
  // MUTATION-ANCHOR: M-SELFTEST-PROD-CLEANUP(生产根探针文件必须删除并核 ENOENT;残留 -> 失败(且标记在生产词表里,强行继续也会命中))
  for (const f of files.values()) {
    try {
      try {
        await i.fs.unlink(f.path);
      } catch (e) {
        if (!isFsNotFound(e)) throw e;
      }
      if (!(await isGone(i.fs, f.path))) residue = true;
    } catch {
      residue = true;
    }
  }
  if (failure !== undefined) throw toLeakFail(failure);
  if (residue) throw leakFail('selftest_failed', 'residue');
}

async function run(i: SelfTestInput): Promise<SelfTestReceipt> {
  const run_id = i.run_id;
  if (typeof run_id !== 'string' || !RUN_ID_RE.test(run_id)) throw leakFail('internal');
  if (
    !isCanonicalPath(i.capture_root) ||
    !isCanonicalPath(i.node) ||
    !isCanonicalPath(i.probe_entry)
  )
    throw leakFail('internal');
  const probeRunId = `probe-${nextId(i.ids)}`;
  let failure: unknown;
  try {
    await probeSession(i, probeRunId);
  } catch (e) {
    failure = e;
  }
  // MUTATION-ANCHOR: M-SELFTEST-PROBE-CLEANUP(探针运行目录必须整树删除并核 ENOENT:残留 -> selftest_failed{residue};在途错误优先)
  // 启动前被拒(`launch_refused`):本次什么都没建,不碰同名的既有目录
  const refused = failure !== undefined && closedFailureOf(failure).reason === 'launch_refused';
  const removed = refused || (await cleanProbeRun(i.fs, i.capture_root, probeRunId));
  if (failure !== undefined) throw toLeakFail(failure);
  if (!removed) throw leakFail('selftest_failed', 'residue');
  await prodRootProbes(i);
  const probed = CHANNELS.filter((c) => c.local && c.kind === 'writable').map((c) => c.id);
  return {
    run_id,
    completed: true,
    probed,
    readonly_fixture_hit: true,
    probes_removed: true,
  };
}

export async function runSelfTest(input: SelfTestInput): Promise<SelfTestReceipt> {
  try {
    return await run(input);
  } catch (e) {
    throw toLeakFail(e);
  }
}
