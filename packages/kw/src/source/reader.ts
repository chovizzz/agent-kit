import { parseStructured } from '../chunk/structured.js';
import type { StructCfg } from '../chunk/structured.js';
import type { ValidatedConfig, ValidatedSource } from '../config/types.js';
import { KwError } from '../ports/errors.js';
import type { Clock, FsPort } from '../ports/fs.js';
import { FsExistsError } from '../ports/fs.js';
import type { SealedSnapshot } from '../ports/snapshot.js';
import type { Manifest, ManifestFile, ManifestParse } from '../ports/types.js';
import { ParseReject } from '../parse/errors.js';
import { createScanner, redactText, scanOrFail } from '../scan/scanner.js';
import type { Scanner } from '../scan/scanner.js';
import { canonicalJson, decodeStrict, sha256Hex, utf8 } from '../util/hash.js';
import { sealedCurrencyOf } from './currency.js';
import { sealedSubjectOf } from './subject.js';
import { buildManifest, openSealed, sealSnapshot } from './snapshot.js';
import { redactStructuredFields, structureSignature } from './redact-structured.js';
import type { StructuredRedactor } from './redact-structured.js';
import { categoryAllowed, enumerateSource, matchAuthorized, openAuthorized } from './whitelist.js';
import type { OpenResult } from './whitelist.js';
import type { WlSource } from './whitelist.js';

export type FreezeDeps = {
  fs: FsPort;
  clock: Clock;
  /** 缺省按 cfg.egress.scan 创建;创建 / 扫描过程中抛错 -> E_SCAN_FAILED(整个快照失败)。 */
  scanner?: Scanner;
  /**
   * 逻辑路径(`<源 id>/<相对路径>`)专用的扫描器;缺省与 `scanner` 相同(整串扫描,既有行为)。
   * 真语料装配给「按组件扫描」的实现(CONTRACT §19.15):默认熵规则的字符类含 `/`,整串会把
   * `repo-docs/rules/org/quality-gates-on-changed-code.md` 这类长路径连成一个词元而误报,使通过 G7 的白名单文件在这里被静默拒收。
   */
  pathScanner?: Scanner;
  /** 缺省按字段脱敏;测试可注入「有 bug 的」实现(T3.10)。 */
  redactStructured?: StructuredRedactor;
  /**
   * `kw build --estimate`(§7.7):走完枚举 / 授权 / 打开 / 扫描,但**不写任何文件、不封存**,返回内存快照
   * (`dir` 为占位,不可交给要读盘的消费者)。只增不改:缺省 false 时行为与 1a 完全一致。
   */
  dryRun?: boolean;
};

export interface SourceReader {
  freeze(cfg: ValidatedConfig, gen: number): Promise<SealedSnapshot>;
}

export function createSourceReader(deps: FreezeDeps): SourceReader {
  return { freeze: (cfg, gen) => freeze(cfg, gen, deps) };
}

/** 每个文件读且仅读一次:所得字节同时用于扫描、写冻结文件、计算摘要;禁止扫描后再次从源路径读取(§3.3)。 */
async function readOnce(fs: FsPort, wl: WlSource, rel: string[]): Promise<OpenResult> {
  // MUTATION-ANCHOR: M-SNAP-READONCE
  return openAuthorized(fs, wl, rel);
}

function toWl(s: ValidatedSource): WlSource {
  return {
    id: s.id,
    category: s.category,
    root: s.root,
    rootIdentity: s.rootIdentity,
    include: s.include,
    exclude: s.exclude,
    max_file_bytes: s.max_file_bytes,
  };
}

function scopeOf(s: ValidatedSource, rel: string[]): string | null {
  if (s.scope.kind === 'none') return '*';
  if (s.scope.kind === 'fixed') return s.scope.value;
  const dirs = rel.slice(0, -1);
  const seg = dirs[s.scope.index];
  return seg === undefined ? null : seg;
}

function cmpBytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

/** 封存时生效的解析参数(缺省值按实际值写入,不写占位);markdown / text 源不带 parse(§3.5)。 */
function parseOf(s: ValidatedSource): { parse?: ManifestParse } {
  if (s.format === 'csv') {
    return {
      parse: {
        delimiter: s.csv.delimiter,
        header: s.csv.header,
        ...(s.csv.key_column !== undefined ? { key_column: s.csv.key_column } : {}),
        duplicate_key: s.duplicate_key,
      },
    };
  }
  if (s.format === 'json') {
    return {
      parse: {
        records_pointer: s.json.records_pointer,
        ...(s.json.key_pointer !== undefined ? { key_pointer: s.json.key_pointer } : {}),
        duplicate_key: s.duplicate_key,
      },
    };
  }
  return {};
}

function structCfgOf(s: ValidatedSource): StructCfg {
  return {
    format: s.format as 'json' | 'csv',
    duplicate_key: s.duplicate_key,
    csv: s.csv,
    json: s.json,
  };
}

type Frozen = { bytes: Uint8Array; redactions: Map<string, number> };

/** 处理一个文件的内容:解码 -> 路径扫描 -> 扫描 / 脱敏 -> 结构复核。返回冻结字节或拒收原因。 */
function processContent(
  s: ValidatedSource,
  logicalPath: string,
  raw: Uint8Array,
  scanner: Scanner,
  pathScanner: Scanner,
  onHit: 'redact' | 'block',
  redactStructured: StructuredRedactor,
): { ok: true; frozen: Frozen } | { ok: false; reason: string } {
  if (scanOrFail(pathScanner, logicalPath).length > 0)
    return { ok: false, reason: 'path_sensitive' };
  try {
    decodeStrict(raw);
  } catch {
    return { ok: false, reason: 'file_invalid_utf8' };
  }
  if (s.format === 'markdown' || s.format === 'text') {
    const text = decodeStrict(raw);
    const hits = scanOrFail(scanner, text);
    if (hits.length === 0) return { ok: true, frozen: { bytes: raw, redactions: new Map() } };
    if (onHit === 'block') return { ok: false, reason: 'scan_blocked' };
    const counts = new Map<string, number>();
    for (const h of hits) counts.set(h.rule, (counts.get(h.rule) ?? 0) + 1);
    // MUTATION-ANCHOR: M-SCAN-REDACT
    return { ok: true, frozen: { bytes: utf8(redactText(text, hits)), redactions: counts } };
  }
  const cfg = structCfgOf(s);
  try {
    const parsed = parseStructured(raw, cfg);
    const res = redactStructured(raw, parsed, cfg, (t) => scanOrFail(scanner, t), onHit);
    if (res.kind === 'rejected') return { ok: false, reason: res.reason };
    if (res.redactions.size === 0 && res.bytes === raw) {
      return finishStructured(cfg, parsed, res.bytes, res.redactions);
    }
    // 脱敏后重新解析,结构必须一致
    let after;
    try {
      after = parseStructured(res.bytes, cfg);
    } catch {
      return { ok: false, reason: 'redaction_broke_structure' };
    }
    // MUTATION-ANCHOR: M-SCAN-STRUCT
    if (structureSignature(after) !== structureSignature(parsed)) {
      return { ok: false, reason: 'redaction_broke_structure' };
    }
    return finishStructured(cfg, after, res.bytes, res.redactions);
  } catch (e) {
    if (e instanceof ParseReject) return { ok: false, reason: e.reason };
    throw e;
  }
}

function finishStructured(
  cfg: StructCfg,
  parsed: ReturnType<typeof parseStructured>,
  bytes: Uint8Array,
  redactions: Map<string, number>,
): { ok: true; frozen: Frozen } | { ok: false; reason: string } {
  // 展示键重复:按脱敏后的值比较;reject(缺省)-> 整个文件拒收(§4.5)
  // MUTATION-ANCHOR: M-LOC-DUPKEY
  if (cfg.duplicate_key === 'reject' && parsed.duplicateKeys.size > 0) {
    return { ok: false, reason: 'duplicate_business_key' };
  }
  return { ok: true, frozen: { bytes, redactions } };
}

async function ensureDirs(fs: FsPort, path: string): Promise<void> {
  const parts = path.split('/').filter((x) => x.length > 0);
  let cur = '';
  for (const p of parts) {
    cur += '/' + p;
    try {
      await fs.lstat(cur);
    } catch {
      try {
        await fs.mkdir(cur, 0o700);
      } catch (e) {
        if (!(e instanceof FsExistsError)) throw e;
      }
    }
  }
}

/** dry-run 的内存快照:字节就是刚扫描脱敏过的那一份,不落盘。 */
function memorySnapshot(manifest: Manifest, files: Map<string, Uint8Array>): SealedSnapshot {
  return {
    dir: '(dry-run)',
    manifest,
    async readVerified(path: string): Promise<Uint8Array> {
      const b = files.get(path);
      if (b === undefined) throw new KwError('E_SNAPSHOT_MISSING_FILE', { path });
      return b;
    },
  };
}

async function freeze(
  cfg: ValidatedConfig,
  gen: number,
  deps: FreezeDeps,
): Promise<SealedSnapshot> {
  const { fs, clock } = deps;
  let scanner: Scanner;
  try {
    scanner = deps.scanner ?? createScanner(cfg.egress.scan);
  } catch {
    throw new KwError('E_SCAN_FAILED', { phase: 'load' });
  }
  const redactStructured = deps.redactStructured ?? redactStructuredFields;
  const onHit = cfg.egress.scan.on_hit;

  type Acc = {
    entry: ManifestFile;
    frozen: Uint8Array;
    sourceSha: string;
  };
  const accepted: Acc[] = [];
  const skipped: Array<{ path: string; reason: string }> = [];
  const claimed = new Set<string>();
  const rejected: Array<{ path: string; reason: string }> = [];

  for (const s of cfg.sources) {
    // 类别不在 allow_categories 的源整源不读(不 lstat / readdir / open)
    if (!categoryAllowed(cfg.egress.allow_categories, s.category)) continue;
    const wl = toWl(s);
    const { candidates, dirRejections } = await enumerateSource(fs, wl);
    for (const d of dirRejections) rejected.push({ path: `${s.id}/${d.path}`, reason: d.reason });
    for (const rel of candidates) {
      const logical = `${s.id}/${rel.join('/')}`;
      const abs = `${s.root}/${rel.join('/')}`;
      // 授权判定的唯一出口:再按组件匹配一次(纵深),不通过就既不 lstat 也不 open
      if (!matchAuthorized(s, abs).ok) continue;
      // 多个源命中同一文件 = 配置错误(拒绝启动,不按先后偷偷取一个)
      if (claimed.has(abs)) throw new KwError('E_SOURCE_OVERLAP', { source: s.id });
      claimed.add(abs);
      const opened = await readOnce(fs, wl, rel);
      if (opened.kind === 'skipped') {
        skipped.push({ path: logical, reason: opened.reason });
        continue;
      }
      if (opened.kind === 'rejected') {
        rejected.push({ path: logical, reason: opened.reason });
        continue;
      }
      const scope = scopeOf(s, rel);
      if (scope === null) {
        rejected.push({ path: logical, reason: 'scope_segment_missing' });
        continue;
      }
      const raw = opened.bytes; // 读一次:扫描 / 冻结 / 摘要全部用这一份
      const res = processContent(
        s,
        logical,
        raw,
        scanner,
        deps.pathScanner ?? scanner,
        onHit,
        redactStructured,
      );
      if (!res.ok) {
        rejected.push({ path: logical, reason: res.reason });
        continue;
      }
      const redactions = [...res.frozen.redactions.entries()]
        .map(([rule, count]) => ({ rule, count }))
        .sort((a, b) => cmpBytes(a.rule, b.rule));
      accepted.push({
        entry: {
          path: logical,
          source_id: s.id,
          frozen_sha256: sha256Hex(res.frozen.bytes),
          bytes: res.frozen.bytes.length,
          format: s.format,
          authority: s.authority,
          scope,
          redactions,
        },
        frozen: res.frozen.bytes,
        sourceSha: sha256Hex(raw),
      });
    }
  }
  accepted.sort((a, b) => cmpBytes(a.entry.path, b.entry.path));
  skipped.sort((a, b) => cmpBytes(a.path, b.path));
  rejected.sort((a, b) => cmpBytes(a.path, b.path));

  const privateObj: Record<string, string> = {};
  for (const a of accepted) privateObj[a.entry.path] = a.sourceSha;
  const privateBytes = utf8(canonicalJson(privateObj));
  const created = clock
    .now()
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z');

  const manifest: Manifest = buildManifest({
    generation: gen,
    created_at: created,
    project: cfg.project.name,
    corpus: cfg.project.corpus,
    sources: cfg.sources
      .filter((s) => categoryAllowed(cfg.egress.allow_categories, s.category))
      .map((s) => ({
        id: s.id,
        category: s.category,
        authority: s.authority,
        format: s.format,
        scope_rule: s.scope,
        ...parseOf(s),
        ...sealedCurrencyOf(s.currency),
        // MUTATION-ANCHOR: M-SUBJ-SEAL(去掉 -> 配置声明了主体,清单与请求里都没有)
        ...sealedSubjectOf(s.subject),
      })),
    files: accepted.map((a) => a.entry),
    private_sha256: sha256Hex(privateBytes),
    skipped,
    rejected,
  });
  const files = new Map(accepted.map((a) => [a.entry.path, a.frozen]));
  if (deps.dryRun === true) return memorySnapshot(manifest, files);
  const stagedRoot = `${cfg.paths.data_dir}/staged`;
  await ensureDirs(fs, stagedRoot);
  const final = await sealSnapshot(fs, stagedRoot, {
    manifest,
    files,
    privateHashes: privateBytes,
  });
  return openSealed(final, fs);
}
