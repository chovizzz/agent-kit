import { describe, expect, it } from 'vitest';
import { parseJournal } from '../../src/publish/journal.js';
import { canonicalJson } from '../../src/util/hash.js';

const enc = new TextEncoder();
const cat = (...p: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(p.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const x of p) {
    out.set(x, o);
    o += x.length;
  }
  return out;
};
const row = (t: string, n: number): string =>
  canonicalJson({
    t,
    commit_seq: n,
    release_id: `r-${n}`,
    generation: 1,
    revision: n,
    release_sha256: 'a'.repeat(64),
  }) + '\n';

describe('KW1h #5 journal 解码顺序:字节层切分后只严格解码完整部分', () => {
  it('尾部撕裂恰在多字节字符中间:走 C5(torn 非空),不报 journal_utf8', () => {
    const complete = enc.encode(row('intent', 1) + row('done', 1));
    const tail = cat(enc.encode('{"t":"in'), enc.encode('中').subarray(0, 2));
    const j = parseJournal(cat(complete, tail));
    expect(j.rows).toHaveLength(2);
    expect(j.goodBytes).toBe(complete.length);
    expect(Array.from(j.tornBytes ?? [])).toEqual(Array.from(tail));
  });
  it('完整部分含非法 UTF-8 -> E_STORE_CORRUPT journal_utf8', () => {
    const b = enc.encode(row('intent', 1)).slice();
    b[3] = 0xff;
    expect(() => parseJournal(b)).toThrowError(
      expect.objectContaining({ code: 'E_STORE_CORRUPT' }),
    );
  });
  it('文件头 BOM:不被吞掉,按损坏处理(goodBytes 不漂移)', () => {
    const b = cat(new Uint8Array([0xef, 0xbb, 0xbf]), enc.encode(row('intent', 1)));
    expect(() => parseJournal(b)).toThrowError(
      expect.objectContaining({ code: 'E_STORE_CORRUPT' }),
    );
  });
  it('纯 ASCII 撕裂尾:行为不变', () => {
    const complete = enc.encode(row('intent', 1));
    const j = parseJournal(cat(complete, enc.encode('{"t":')));
    expect(j.torn).toBe('{"t":');
    expect(j.goodBytes).toBe(complete.length);
  });
});
