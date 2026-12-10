import { KwError } from '../ports/errors.js';
import { canonicalJson, sha256Hex, utf8 } from '../util/hash.js';
import { attemptKey } from './accounting.js';
import type { LedgerEntry, LedgerRow, LedgerState, ResRec } from './types.js';

/** 首行的 prev:64 个 0(§7.4)。 */
export const ZERO_HASH = '0'.repeat(64);

export function emptyState(): LedgerState {
  return {
    lastSeq: 0,
    lastHash: ZERO_HASH,
    rows: [],
    res: new Map(),
    closed: new Set(),
    lastDay: null,
  };
}

/** 一行的原始字节 = 规范 JSON(不含结尾换行)的 UTF-8;下一行的 prev 是它的 sha256(§7.4 哈希链)。 */
export function hashOfLine(line: string): string {
  return sha256Hex(utf8(line));
}

const corrupt = (reason: string, seq?: number): KwError =>
  new KwError('E_LEDGER_CORRUPT', seq === undefined ? { reason } : { reason, seq });

/** 哈希链与序号连续性核对(§7.4;M-LEDGER-CHAIN:变异后不再核对 prev,改一行不被发现)。 */
export function verifyLink(
  row: { seq: number; prev: string },
  expectSeq: number,
  prevHash: string,
): void {
  // MUTATION-ANCHOR: M-LEDGER-CHAIN
  if (row.seq !== expectSeq) throw corrupt('seq_gap', expectSeq);
  if (row.prev !== prevHash) throw corrupt('chain_broken', expectSeq);
}

const ENTRY_T = new Set(['build_open', 'reserve', 'settle', 'deny', 'build_close', 'violation']);

function applyRow(st: LedgerState, row: LedgerRow): void {
  if (row.t === 'reserve') {
    const key = attemptKey(row.build_id, row.call_id, row.attempt);
    if (st.res.has(key)) throw corrupt('duplicate_reserve', row.seq);
    st.res.set(key, { reserve: row });
    if (st.lastDay === null || row.day > st.lastDay) st.lastDay = row.day;
  } else if (row.t === 'settle') {
    const rec: ResRec | undefined = st.res.get(attemptKey(row.build_id, row.call_id, row.attempt));
    if (rec === undefined) throw corrupt('settle_without_reserve', row.seq);
    if (rec.settle !== undefined) throw corrupt('double_settle', row.seq);
    rec.settle = row;
  } else if (row.t === 'build_close') {
    st.closed.add(row.build_id);
  }
}

export type Replayed = {
  state: LedgerState;
  /** 末行不以 \n 结尾的撕裂尾部(无则 '')。 */
  tornTail: string;
  /** 最后一个完整行(含 \n)之前的字节数。 */
  goodBytes: number;
};

/**
 * 全量重放并校验(§7.4):每行必须是规范 JSON、seq 连续、prev 链接正确。
 * 撕裂末行(无 \n)只作为 tornTail 返回,不计入状态;非末行损坏 / 链断裂 -> E_LEDGER_CORRUPT。
 */
export function replayText(text: string): Replayed {
  const st = emptyState();
  if (text === '') return { state: st, tornTail: '', goodBytes: 0 };
  const parts = text.split('\n');
  const tornTail = parts.pop() as string;
  let goodBytes = 0;
  for (const line of parts) {
    const seq = st.lastSeq + 1;
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      throw corrupt('unparsable', seq);
    }
    if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) throw corrupt('shape', seq);
    const row = obj as LedgerRow;
    if (
      typeof row.seq !== 'number' ||
      typeof row.prev !== 'string' ||
      typeof row.ts !== 'string' ||
      typeof row.t !== 'string' ||
      !ENTRY_T.has(row.t)
    )
      throw corrupt('shape', seq);
    if (canonicalJson(row) !== line) throw corrupt('not_canonical', seq);
    verifyLink(row, seq, st.lastHash);
    applyRow(st, row);
    st.rows.push(row);
    st.lastSeq = seq;
    st.lastHash = hashOfLine(line);
    goodBytes += utf8(line).length + 1;
  }
  return { state: st, tornTail, goodBytes };
}

/** 给一个条目盖章:返回写入文件的整行(含结尾 \n)与新行对象。 */
export function stampRow(
  st: LedgerState,
  entry: LedgerEntry,
  ts: string,
): { line: string; row: LedgerRow } {
  const row = { ...entry, seq: st.lastSeq + 1, prev: st.lastHash, ts } as LedgerRow;
  return { line: canonicalJson(row) + '\n', row };
}

/** 把已盖章的行并入状态(与 replayText 同一套规则)。 */
export function absorb(st: LedgerState, row: LedgerRow, line: string): void {
  applyRow(st, row);
  st.rows.push(row);
  st.lastSeq = row.seq;
  st.lastHash = hashOfLine(line.endsWith('\n') ? line.slice(0, -1) : line);
}
