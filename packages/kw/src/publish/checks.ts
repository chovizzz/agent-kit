/**
 * 纯校验模块(KW6 §20.1):清单解析之后的版本资格、摘要与事实解析、渲染产物自洽。
 * 不做任何 IO;本机读者与发布编排共用(后续的 pull / Worker 同样引它,不各写一份)。
 */
import { KwError } from '../ports/errors.js';
import type { RenderedRelease, ReleaseFileEntry, ReleaseJson } from '../render/types.js';
import { factsMapOf } from '../util/facts-shape.js';
import { canonicalJson, sha256Hex } from '../util/hash.js';
import {
  isSafeRelPath,
  parseReleaseJson,
  recomputeReleaseSha,
  sameReleaseTuple,
} from './release-json.js';
import type { Anchor, JournalRow, Pointer } from './types.js';

/** 资格与信任锚只需要这两样(本机读者传 `StoreState`;别的来源按同一形状给出)。 */
export type CommittedView = {
  readonly pointer: Pointer | null;
  readonly journal: { readonly rows: readonly JournalRow[] };
};

const tampered = (reason: string): KwError => new KwError('E_RELEASE_TAMPERED', { reason });
const inconsistent = (reason: string): KwError => new KwError('E_RENDER_INCONSISTENT', { reason });

/** PRECHECK ④:渲染产物自洽(RELEASE.json.files 与待写文件集合恰好相同、摘要与字节数复算相等、自身摘要复算相等)。 */
export function checkRendered(r: RenderedRelease): void {
  const byPath = new Map<string, Uint8Array>();
  for (const f of r.files) {
    if (!isSafeRelPath(f.path) || byPath.has(f.path)) throw inconsistent('path');
    byPath.set(f.path, f.bytes);
  }
  const relBytes = byPath.get('RELEASE.json');
  if (relBytes === undefined) throw inconsistent('no_release_json');
  const dirs = new Set<string>();
  for (const p of byPath.keys()) {
    const parts = p.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
  }
  for (const p of byPath.keys()) if (dirs.has(p)) throw inconsistent('file_dir_clash');
  const rel = r.release;
  const listed = new Set(rel.files.map((f) => f.path));
  if (listed.size !== rel.files.length || listed.has('RELEASE.json'))
    throw inconsistent('files_dup');
  if (listed.size + 1 !== byPath.size) throw inconsistent('file_set');
  for (const e of rel.files) {
    const b = byPath.get(e.path);
    if (b === undefined) throw inconsistent('file_missing');
    if (b.length !== e.bytes || sha256Hex(b) !== e.sha256) throw inconsistent('file_digest');
  }
  if (recomputeReleaseSha(rel) !== rel.release_sha256) throw inconsistent('release_sha256');
  if (new TextDecoder().decode(relBytes) !== canonicalJson(rel))
    throw inconsistent('release_json_bytes');
}

/** 读取资格(§11.7):显式 release_id 必须是已提交历史(journal 有其 done 行)或就是 current 指向的版本。 */
export function isEligible(id: string, st: CommittedView): boolean {
  // MUTATION-ANCHOR: M-READ-ELIGIBLE
  if (st.pointer !== null && st.pointer.release_id === id) return true;
  return st.journal.rows.some((r) => r.t === 'done' && r.release_id === id);
}

/** 信任锚:该版本 done 行的元组;C3(done 未写而它就是 current 指向的版本)取 current 的元组。 */
export function anchorFor(id: string, st: CommittedView): Anchor | null {
  const pick = (t: Pointer | Anchor): Anchor => ({
    release_id: t.release_id,
    generation: t.generation,
    revision: t.revision,
    release_sha256: t.release_sha256,
  });
  for (let i = st.journal.rows.length - 1; i >= 0; i--) {
    const r = st.journal.rows[i];
    if (r !== undefined && r.t === 'done' && r.release_id === id) return pick(r);
  }
  if (st.pointer !== null && st.pointer.release_id === id) return pick(st.pointer);
  return null;
}

/** 与信任锚逐字段核对(只自洽不够:页面与清单被一起重写后仍自洽,但与信任锚不符)。 */
export function matchesAnchor(rel: ReleaseJson, a: Anchor): boolean {
  // MUTATION-ANCHOR: M-READ-ANCHOR
  return sameReleaseTuple(rel, a);
}

/** readPage 的读时摘要校验。 */
export function verifyPageBytes(e: ReleaseFileEntry, bytes: Uint8Array): void {
  // MUTATION-ANCHOR: M-READ-VERIFY
  if (bytes.length !== e.bytes || sha256Hex(bytes) !== e.sha256) throw tampered('page_digest');
}

/** readFact 的读时摘要校验(与 readPage 分开:只校验解析前的那一份字节)。 */
export function verifyFactsBytes(e: ReleaseFileEntry, bytes: Uint8Array): void {
  // MUTATION-ANCHOR: M-READ-FACT
  if (bytes.length !== e.bytes || sha256Hex(bytes) !== e.sha256) throw tampered('facts_digest');
}

/** 清单字节 -> 经自身摘要与信任锚核对过的清单(之后只用返回的这一份)。 */
export function parseAnchoredRelease(bytes: Uint8Array, anchor: Anchor): ReleaseJson {
  const rel = parseReleaseJson(bytes);
  if (recomputeReleaseSha(rel) !== rel.release_sha256) throw tampered('release_sha256_self');
  if (!matchesAnchor(rel, anchor)) throw tampered('release_anchor');
  return rel;
}

/** 已过摘要校验的 `facts.json` 字节 -> 事实表(逐条形状由 `parseFactRecord` 在取用处核)。 */
export function parseFactsJson(b: Uint8Array, releaseId: string): Record<string, unknown> {
  let j: unknown;
  try {
    j = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(b));
  } catch {
    throw tampered('facts_json_unparsable');
  }
  const o = j as { release_id?: unknown; facts?: unknown } | null;
  if (
    o === null ||
    typeof o !== 'object' ||
    o.release_id !== releaseId ||
    o.facts === null ||
    typeof o.facts !== 'object'
  ) {
    throw tampered('facts_json_shape');
  }
  return factsMapOf(o.facts);
}
