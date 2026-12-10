import { hashOfLine, ZERO_HASH } from '../../src/budget/ledger-core.js';
import { canonicalJson } from '../../src/util/hash.js';

/** 手工按哈希链编出账本文本(绕过写入端校验,用于构造「链正确但字段非法」的行)。 */
export function chainText(rows: Array<Record<string, unknown>>): string {
  let prev = ZERO_HASH;
  let out = '';
  rows.forEach((r, i) => {
    const line = canonicalJson({ ts: '2026-06-01T08:00:00.000Z', ...r, seq: i + 1, prev });
    out += line + '\n';
    prev = hashOfLine(line);
  });
  return out;
}

export const RESERVE: Record<string, unknown> = {
  t: 'reserve',
  build_id: 'b-1',
  call_id: 'c1',
  attempt: 1,
  purpose: 'extract',
  tokens: 100,
  input_upper: 90,
  output_cap: 10,
  day: '2026-06-01',
  deadline: '2026-06-01T08:02:00.000Z',
};
export const SETTLE: Record<string, unknown> = {
  t: 'settle',
  build_id: 'b-1',
  call_id: 'c1',
  attempt: 1,
  charged: 50,
  reason: 'exact',
  actual: { in: 30, out: 20 },
};
