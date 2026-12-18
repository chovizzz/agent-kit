import { createHash } from 'node:crypto';
import { canonicalJson, decodeStrict, sha256Hex } from '../util/hash.js';
import { contentDigest, isWellFormed, type ContentItem } from './entries.js';
import { DEFAULT_SCAN_LIMITS } from './scan.js';
import {
  CHANNELS,
  LEAK_RULES_VERSION,
  leakFail,
  type ChannelId,
  type RunLocation,
  type SurfaceManifestEntry,
} from './types.js';

/**
 * 封存目录里的四类记录:`files.json` / `seal.json` / `pass.json` / `void.json` 的形状、编码与**唯一的**校验函数
 * (读写共用同一组上限常量与同一个校验函数;写出前也过一遍,读入后也过一遍)。CONTRACT §19.18。
 * `schema:1` 只在 `files.json` / `pass.json` / `void.json`;`seal.json` 严守契约五字段,由 `scanner_version` 判兼容。
 */
export const SEAL_MAX_ENTRIES = 200_000;
export const SMALL_RECORD_MAX = 64 * 1024;
export const FILES_MAX_BYTES = 256 * 2 ** 20;

export const RUN_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const SEAL_ID_RE = /^[0-9a-f]{32}$/;
const ATTEMPT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export const isHex64 = (v: unknown): v is string => typeof v === 'string' && HEX64.test(v);

export type RootRec = {
  readonly channel_id: ChannelId;
  readonly shape: 'dir' | 'file';
  readonly basename: string;
};
export type LiveRec = {
  readonly channel_id: ChannelId;
  readonly root_sha256: string;
  readonly tree_sha256: string;
};
export type FileRec = {
  readonly channel_id: ChannelId;
  readonly rel: string;
  readonly kind: 'file' | 'dir';
  readonly size: number;
  readonly sha256: string | null;
};
export type FilesRecord = {
  readonly schema: 1;
  readonly run_id: string;
  readonly seal_id: string;
  readonly run_location: RunLocation;
  readonly attempt_id: string;
  readonly live: readonly LiveRec[];
  readonly roots: readonly RootRec[];
  readonly manifest: readonly SurfaceManifestEntry[];
  readonly files: readonly FileRec[];
};
export type SealRecord = {
  readonly surface_manifest_sha256: string;
  readonly scanner_version: number;
  readonly word_sources_present: true;
  readonly verdict: 'clean';
  readonly sealed_at: string;
};
export type PassRecord = {
  readonly schema: 1;
  readonly run_id: string;
  readonly seal_id: string;
  readonly attempt_end_sha256: string;
  readonly selftest_sha256: string;
  readonly seal_sha256: string;
  readonly files_sha256: string;
  readonly passed_at: string;
};
export type VoidRecord = {
  readonly schema: 1;
  readonly run_id: string;
  readonly seal_id: string;
  readonly pass_sha256: string;
  readonly reason: 'hit' | 'prefix_changed';
  readonly at: string;
};

const bad = (): never => {
  throw leakFail('pass_invalid');
};
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
/** 严格字段:恰有这些键,不多不少。 */
function exact(v: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!isObj(v)) return bad();
  const k = Object.keys(v);
  if (k.length !== keys.length || !keys.every((x) => k.includes(x))) return bad();
  return v;
}
const nonNegInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/** 规范 ISO UTC(毫秒位、Z 结尾,且往返一致)。 */
export function isIsoUtc(v: unknown): v is string {
  if (typeof v !== 'string' || !ISO_RE.test(v)) return false;
  const d = new Date(v);
  return !Number.isNaN(d.getTime()) && d.toISOString() === v;
}
export function isoOf(d: unknown): string {
  try {
    if (!(d instanceof Date)) throw new TypeError('date');
    return d.toISOString();
  } catch {
    throw leakFail('internal');
  }
}

/** 一个路径分量 / 根 basename 能无损往返 UTF-8、不含分隔符,且长度合法。 */
export function okComponent(c: unknown): c is string {
  return (
    typeof c === 'string' &&
    c.length > 0 &&
    c !== '.' &&
    c !== '..' &&
    !c.includes('/') &&
    !c.includes('\0') &&
    !c.includes('\uFFFD') &&
    isWellFormed(c) &&
    Buffer.byteLength(c, 'utf8') <= 255
  );
}

export const snapshotRootPath = (sealDir: string, ch: ChannelId, basename: string): string =>
  `${sealDir}/snapshot/${ch}/${basename}`;

// ---------------------------------------------------------------- 编码

export function encodeSmall(rec: SealRecord | PassRecord | VoidRecord): Buffer {
  const b = Buffer.from(canonicalJson(rec), 'utf8');
  if (b.length > SMALL_RECORD_MAX) throw leakFail('limit');
  return b;
}

const PIECE = 1 << 20;
/**
 * `files.json` 的规范 JSON(顶层键按码元序:attempt_id, files, live, manifest, roots, run_id, run_location, schema, seal_id),
 * 逐条累计编码字节,超过 256 MiB 立即停(`limit`),不先整体分配超限内容。返回分块与整体摘要 / 长度(复读比对用)。
 */
export function encodeFiles(
  rec: FilesRecord,
  max: number = FILES_MAX_BYTES,
): {
  chunks: Buffer[];
  length: number;
  sha256: string;
} {
  const h = createHash('sha256');
  const chunks: Buffer[] = [];
  let length = 0;
  let cur: string[] = [];
  let curBytes = 0;
  const flush = (): void => {
    if (cur.length === 0) return;
    const b = Buffer.from(cur.join(''), 'utf8');
    cur = [];
    curBytes = 0;
    chunks.push(b);
    h.update(b);
  };
  const push = (s: string): void => {
    const n = Buffer.byteLength(s, 'utf8');
    length += n;
    // MUTATION-ANCHOR: M-SEAL-FILES-CAP(files.json 逐条累计编码字节,超 256 MiB 即停,不先整体分配)
    if (length > max) throw leakFail('limit');
    cur.push(s);
    curBytes += n;
    if (curBytes >= PIECE) flush();
  };
  push(`{"attempt_id":${JSON.stringify(rec.attempt_id)},"files":[`);
  rec.files.forEach((f, i) => push((i === 0 ? '' : ',') + canonicalJson(f)));
  push(
    `],"live":${canonicalJson(rec.live)},"manifest":${canonicalJson(rec.manifest)},"roots":${canonicalJson(rec.roots)},` +
      `"run_id":${JSON.stringify(rec.run_id)},"run_location":${JSON.stringify(rec.run_location)},"schema":1,` +
      `"seal_id":${JSON.stringify(rec.seal_id)}}`,
  );
  flush();
  return { chunks, length, sha256: h.digest('hex') };
}

// ---------------------------------------------------------------- 解码与校验

/** 严格 UTF-8 + JSON.parse + 重新规范编码后字节相等(无多余空白、键序规范、无重复键);任一不符 -> `pass_invalid`。 */
export function parseCanonical(bytes: Uint8Array): unknown {
  try {
    const text = decodeStrict(bytes);
    const v: unknown = JSON.parse(text);
    if (canonicalJson(v) !== text) return bad();
    return v;
  } catch {
    return bad();
  }
}

export function validateSeal(raw: unknown): SealRecord {
  const o = exact(raw, [
    'surface_manifest_sha256',
    'scanner_version',
    'word_sources_present',
    'verdict',
    'sealed_at',
  ]);
  if (
    !isHex64(o['surface_manifest_sha256']) ||
    // MUTATION-ANCHOR: M-SEAL-SCANNER-VERSION(旧版本规则表的封存不被接受:须重封)
    o['scanner_version'] !== LEAK_RULES_VERSION ||
    o['word_sources_present'] !== true ||
    o['verdict'] !== 'clean' ||
    !isIsoUtc(o['sealed_at'])
  )
    return bad();
  return o as unknown as SealRecord;
}

export function validatePass(raw: unknown, ids: { run_id: string; seal_id: string }): PassRecord {
  const o = exact(raw, [
    'schema',
    'run_id',
    'seal_id',
    'attempt_end_sha256',
    'selftest_sha256',
    'seal_sha256',
    'files_sha256',
    'passed_at',
  ]);
  if (
    o['schema'] !== 1 ||
    o['run_id'] !== ids.run_id ||
    o['seal_id'] !== ids.seal_id ||
    !isHex64(o['attempt_end_sha256']) ||
    !isHex64(o['selftest_sha256']) ||
    !isHex64(o['seal_sha256']) ||
    !isHex64(o['files_sha256']) ||
    !isIsoUtc(o['passed_at'])
  )
    return bad();
  return o as unknown as PassRecord;
}

function validateEntry(
  spec: (typeof CHANNELS)[number],
  loc: RunLocation,
  raw: unknown,
): SurfaceManifestEntry {
  const e = exact(raw, [
    'channel_id',
    'kind',
    'rules',
    'applicable',
    'root_sha256',
    'files',
    'dirs',
    'bytes',
    'tree_sha256',
    'content_sha256',
  ]);
  if (
    e['channel_id'] !== spec.id ||
    e['kind'] !== spec.kind ||
    e['rules'] !== spec.rules ||
    e['applicable'] !== spec[loc] ||
    !nonNegInt(e['files']) ||
    !nonNegInt(e['dirs']) ||
    !nonNegInt(e['bytes'])
  )
    return bad();
  if (spec[loc]) {
    if (!isHex64(e['root_sha256']) || !isHex64(e['tree_sha256']) || !isHex64(e['content_sha256']))
      return bad();
  } else if (
    e['root_sha256'] !== null ||
    e['tree_sha256'] !== null ||
    e['content_sha256'] !== null ||
    e['files'] !== 0 ||
    e['dirs'] !== 0 ||
    e['bytes'] !== 0
  )
    return bad();
  return e as unknown as SurfaceManifestEntry;
}

/**
 * `files.json` 的语义校验(读写共用):频道集合与顺序精确匹配、kind / rules / applicable 与封闭表一致、
 * 不适用项的 null 与 0、根形状与 basename、rel 无空 / `.` / `..` 分量、无重复、有序、父目录在清单内、
 * 逐频道由 files 重算内容摘要 / 计数 / 字节与 manifest 相等、快照根路径摘要 = manifest.root_sha256(整体搬家即失效)。
 */
export function validateFiles(
  raw: unknown,
  ctx: { run_id: string; seal_id: string; sealDir: string },
): FilesRecord {
  const o = exact(raw, [
    'schema',
    'run_id',
    'seal_id',
    'run_location',
    'attempt_id',
    'live',
    'roots',
    'manifest',
    'files',
  ]);
  if (o['schema'] !== 1 || o['run_id'] !== ctx.run_id || o['seal_id'] !== ctx.seal_id) return bad();
  const loc = o['run_location'];
  if (loc !== 'local' && loc !== 'remote') return bad();
  if (typeof o['attempt_id'] !== 'string' || !ATTEMPT_ID_RE.test(o['attempt_id'])) return bad();
  const applicable = CHANNELS.filter((c) => c[loc]);
  const writable = applicable.filter((c) => c.kind === 'writable');

  const liveRaw = o['live'];
  if (!Array.isArray(liveRaw) || liveRaw.length !== applicable.length) return bad();
  const live = liveRaw.map((x, i): LiveRec => {
    const l = exact(x, ['channel_id', 'root_sha256', 'tree_sha256']);
    if (
      l['channel_id'] !== applicable[i]?.id ||
      !isHex64(l['root_sha256']) ||
      !isHex64(l['tree_sha256'])
    )
      return bad();
    return l as unknown as LiveRec;
  });

  const rootsRaw = o['roots'];
  if (!Array.isArray(rootsRaw) || rootsRaw.length !== writable.length) return bad();
  const roots = rootsRaw.map((x, i): RootRec => {
    const r = exact(x, ['channel_id', 'shape', 'basename']);
    const spec = writable[i] as (typeof CHANNELS)[number];
    if (
      r['channel_id'] !== spec.id ||
      (r['shape'] !== 'dir' && r['shape'] !== 'file') ||
      (spec.shape === 'tree' && r['shape'] !== 'dir') ||
      !okComponent(r['basename'])
    )
      return bad();
    return r as unknown as RootRec;
  });

  const manRaw = o['manifest'];
  if (!Array.isArray(manRaw) || manRaw.length !== CHANNELS.length) return bad();
  const manifest = manRaw.map((x, i) =>
    validateEntry(CHANNELS[i] as (typeof CHANNELS)[number], loc, x),
  );

  // 全部适用频道(含工作树)的字节数累计不得超过扫描的总字节上限:外层摘要自洽的坏记录也不能声称更大的面
  // MUTATION-ANCHOR: M-SEAL-FILES-TOTAL-CAP(manifest 各频道 bytes 累计 > 总字节上限 -> pass_invalid)
  if (manifest.reduce((a, e) => a + e.bytes, 0) > DEFAULT_SCAN_LIMITS.totalBytes) return bad();

  // files:按频道序分组
  const filesRaw = o['files'];
  if (!Array.isArray(filesRaw) || filesRaw.length > SEAL_MAX_ENTRIES) return bad();
  const byChannel = new Map<ChannelId, FileRec[]>();
  let ci = 0;
  for (const x of filesRaw) {
    const f = exact(x, ['channel_id', 'kind', 'rel', 'sha256', 'size']);
    while (ci < writable.length && f['channel_id'] !== writable[ci]?.id) ci++;
    if (ci >= writable.length) return bad(); // 频道不在封闭表的适用可写集合里,或顺序倒退
    const kind = f['kind'];
    if (kind !== 'file' && kind !== 'dir') return bad();
    if (typeof f['rel'] !== 'string' || !nonNegInt(f['size'])) return bad();
    if (kind === 'dir' ? f['sha256'] !== null || f['size'] !== 0 : !isHex64(f['sha256']))
      return bad();
    if (kind === 'file' && f['size'] > DEFAULT_SCAN_LIMITS.fileBytes) return bad();
    const id = (writable[ci] as (typeof CHANNELS)[number]).id;
    const l = byChannel.get(id) ?? [];
    l.push(f as unknown as FileRec);
    byChannel.set(id, l);
  }

  for (let k = 0; k < writable.length; k++) {
    const id = (writable[k] as (typeof CHANNELS)[number]).id;
    const root = roots[k] as RootRec;
    const list = byChannel.get(id) ?? [];
    const m = manifest.find((e) => e.channel_id === id) as SurfaceManifestEntry;
    if (list.length === 0) return bad();
    if (root.shape === 'file') {
      const only = list[0] as FileRec;
      if (list.length !== 1 || only.kind !== 'file' || only.rel !== root.basename) return bad();
    } else {
      const first = list[0] as FileRec;
      if (first.rel !== '' || first.kind !== 'dir') return bad();
      const dirs = new Set<string>(['']);
      let prev = Buffer.alloc(0);
      for (let j = 1; j < list.length; j++) {
        const f = list[j] as FileRec;
        const comps = f.rel.split('/');
        if (!comps.every(okComponent)) return bad();
        const cur = Buffer.from(f.rel, 'utf8');
        if (Buffer.compare(prev, cur) >= 0) return bad(); // 严格升序:无重复(prev 初值为空,rel 非空)
        prev = cur;
        const cut = f.rel.lastIndexOf('/');
        if (!dirs.has(cut < 0 ? '' : f.rel.slice(0, cut))) return bad(); // 父目录必须在清单内且是目录
        if (f.kind === 'dir') dirs.add(f.rel);
      }
    }
    const items: ContentItem[] = list.map((f) => ({
      rel: Buffer.from(f.rel, 'utf8'),
      kind: f.kind,
      size: f.size,
      sha: f.sha256,
    }));
    const nFiles = list.filter((f) => f.kind === 'file').length;
    const nBytes = list.reduce((a, f) => a + (f.kind === 'file' ? f.size : 0), 0);
    if (
      m.root_sha256 !== sha256Hex(snapshotRootPath(ctx.sealDir, id, root.basename)) ||
      // MUTATION-ANCHOR: M-SEAL-FILES-RECOMPUTE(逐频道由 files 重算内容摘要与计数;与 manifest 不等即 pass_invalid)
      m.content_sha256 !== contentDigest(items) ||
      m.files !== nFiles ||
      m.dirs !== list.length - nFiles ||
      m.bytes !== nBytes
    )
      return bad();
  }
  // 工作树:清单里的根与树摘要必须就是活跃面那条
  for (const l of live) {
    const spec = CHANNELS.find((c) => c.id === l.channel_id) as (typeof CHANNELS)[number];
    if (spec.kind !== 'readonly') continue;
    const m = manifest.find((e) => e.channel_id === l.channel_id) as SurfaceManifestEntry;
    if (m.root_sha256 !== l.root_sha256 || m.tree_sha256 !== l.tree_sha256) return bad();
  }
  return {
    schema: 1,
    run_id: ctx.run_id,
    seal_id: ctx.seal_id,
    run_location: loc,
    attempt_id: o['attempt_id'],
    live,
    roots,
    manifest,
    files: [...byChannel.values()].flat(),
  };
}
