import { readSmallFile, writeNewFile } from '../fs/util.js';
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import { FsExistsError } from '../ports/fs.js';
import { splitComplete } from '../util/bytes.js';
import { canonicalJson, decodeStrict, utf8 } from '../util/hash.js';
import { cmpKey } from './order.js';
import type { JournalRow, Pointer } from './types.js';

const corrupt = (reason: string): KwError => new KwError('E_STORE_CORRUPT', { reason });
const SHA = /^[0-9a-f]{64}$/;
const isNat = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

export function parsePointer(bytes: Uint8Array): Pointer {
  let j: unknown;
  try {
    j = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw corrupt('pointer_unparsable');
  }
  const o = j as Record<string, unknown> | null;
  if (
    o === null ||
    typeof o !== 'object' ||
    o['v'] !== 1 ||
    typeof o['release_id'] !== 'string' ||
    !isNat(o['generation']) ||
    !isNat(o['revision']) ||
    typeof o['release_sha256'] !== 'string' ||
    !SHA.test(o['release_sha256']) ||
    !isNat(o['commit_seq']) ||
    (o['commit_seq'] as number) < 1
  ) {
    throw corrupt('pointer_shape');
  }
  return {
    v: 1,
    release_id: o['release_id'],
    generation: o['generation'] as number,
    revision: o['revision'] as number,
    release_sha256: o['release_sha256'],
    commit_seq: o['commit_seq'] as number,
  };
}

export const pointerBytes = (p: Pointer): Uint8Array => utf8(canonicalJson(p) + '\n');

export function tupleEq(
  a: Omit<JournalRow, 't'> | Pointer,
  b: Omit<JournalRow, 't'> | Pointer,
): boolean {
  return (
    a.release_id === b.release_id &&
    a.generation === b.generation &&
    a.revision === b.revision &&
    a.release_sha256 === b.release_sha256 &&
    a.commit_seq === b.commit_seq
  );
}

export type Journal = {
  rows: JournalRow[];
  /** 末行无 `\n` 的撕裂尾部(无则 '';尾部可能是半个 UTF-8 字符,此串仅作显示,备份 / 比对用 tornBytes)。 */
  torn: string;
  /** 撕裂尾部原始字节(KW1h #5)。 */
  tornBytes?: Uint8Array;
  /** 最后一个完整行(含 `\n`)之前的字节数。 */
  goodBytes: number;
  exists: boolean;
};

function parseRow(line: string): JournalRow {
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(line) as Record<string, unknown>;
  } catch {
    throw corrupt('journal_unparsable');
  }
  if (o === null || typeof o !== 'object' || Array.isArray(o)) throw corrupt('journal_row_shape');
  const t = o['t'];
  if (
    (t !== 'intent' && t !== 'done' && t !== 'abort') ||
    !isNat(o['commit_seq']) ||
    typeof o['release_id'] !== 'string' ||
    !isNat(o['generation']) ||
    !isNat(o['revision']) ||
    typeof o['release_sha256'] !== 'string' ||
    !SHA.test(o['release_sha256'])
  ) {
    throw corrupt('journal_row_shape');
  }
  const row: JournalRow = {
    t,
    commit_seq: o['commit_seq'] as number,
    release_id: o['release_id'],
    generation: o['generation'] as number,
    revision: o['revision'] as number,
    release_sha256: o['release_sha256'],
  };
  if (canonicalJson(row) !== line) throw corrupt('journal_not_canonical');
  return row;
}

/** 解析 + 文法校验:intent 之后只能是同元组的 done / abort(或末行未决);done 的 commit_seq 连续、提交序严格递增。 */
export function parseJournal(bytes: Uint8Array | null): Journal {
  if (bytes === null) return { rows: [], torn: '', goodBytes: 0, exists: false };
  // 字节层切分(KW1h #5):先找最后一个 0x0A,只对完整部分严格解码;BOM 保留(解析失败即 CORRUPT),偏移取字节数
  const { complete: completeBytes, tail } = splitComplete(bytes);
  let complete: string;
  try {
    complete = decodeStrict(completeBytes);
  } catch {
    throw corrupt('journal_utf8');
  }
  const torn = tail.length === 0 ? '' : new TextDecoder().decode(tail);
  const rows = complete === '' ? [] : complete.slice(0, -1).split('\n').map(parseRow);
  let pending: JournalRow | null = null;
  let lastDone: JournalRow | null = null;
  for (const r of rows) {
    if (r.t === 'intent') {
      if (pending !== null) throw corrupt('journal_intent_after_intent');
      if (r.commit_seq !== (lastDone?.commit_seq ?? 0) + 1) throw corrupt('journal_seq_gap');
      pending = r;
    } else {
      if (pending === null || !tupleEq(pending, r)) throw corrupt('journal_unmatched_close');
      pending = null;
      if (r.t === 'done') {
        if (lastDone !== null && cmpKey(r, lastDone) <= 0) throw corrupt('journal_key_regress');
        lastDone = r;
      }
    }
  }
  return { rows, torn, tornBytes: tail, goodBytes: completeBytes.length, exists: true };
}

export async function readJournal(fs: FsPort, path: string): Promise<Journal> {
  let bytes: Uint8Array | null;
  try {
    bytes = await readSmallFile(fs, path);
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error('ZZJOURNAL', String((e as { stack?: unknown })?.stack ?? e).split('\n').slice(0, 6).join(' | '));
    throw corrupt('journal_not_regular');
  }
  return parseJournal(bytes);
}

export const lastDoneOf = (rows: JournalRow[]): JournalRow | null => {
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i] as JournalRow;
    if (r.t === 'done') return r;
  }
  return null;
};
export const pendingOf = (rows: JournalRow[]): JournalRow | null => {
  const l = rows[rows.length - 1];
  return l !== undefined && l.t === 'intent' ? l : null;
};

/** 追加一行并 fsync(调用方持 S/.lock);首次创建时 fsync 目录。 */
export async function appendRow(
  fs: FsPort,
  root: string,
  path: string,
  row: JournalRow,
): Promise<void> {
  const line = utf8(canonicalJson(row) + '\n');
  let existed = true;
  try {
    await fs.lstat(path);
  } catch {
    existed = false;
  }
  if (!existed) {
    try {
      await writeNewFile(fs, path, line);
      await fs.fsyncDir(root);
      return;
    } catch (e) {
      if (!(e instanceof FsExistsError)) throw e;
    }
  }
  const fd = await fs.open(path, 'append');
  try {
    await fs.write(fd, line);
    await fs.fsync(fd);
  } finally {
    await fs.close(fd);
  }
}
