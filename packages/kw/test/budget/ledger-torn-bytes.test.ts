import { describe, expect, it } from 'vitest';
import { createFileLedger } from '../../src/budget/ledger.js';
import type { LedgerEntry } from '../../src/budget/types.js';
import { KwError } from '../../src/ports/errors.js';
import { DATA, ManualClock, lockOptsFor } from '../helpers/budget-env.js';
import { RESERVE } from '../helpers/ledger-chain.js';
import { MemFs } from '../helpers/mem-fs.js';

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
const BOM = new Uint8Array([0xef, 0xbb, 0xbf]);
const f = `${DATA}/ledger/usage.jsonl`;

async function setup(buildId: string) {
  const mem = new MemFs();
  mem.mkdirp(`${DATA}/ledger`, 0o700);
  const clock = new ManualClock();
  const port = createFileLedger({
    fs: mem,
    clock,
    dir: `${DATA}/ledger`,
    lock: lockOptsFor(clock, 1),
  });
  await port.withLock(async (tx) => {
    await tx.append({ ...(RESERVE as object), build_id: buildId } as unknown as LedgerEntry);
  });
  return { mem, port, good: mem.readBytes(f) };
}
const tornFiles = (mem: MemFs): string[] =>
  mem.list(`${DATA}/ledger`).filter((n) => n.startsWith('usage.jsonl.torn-'));

describe('KW1h #5 账本撕裂修复按字节层切分(M-TORN-BYTE-SPLIT / M-DECODE-IGNORE-BOM)', () => {
  it('尾部落在多字节字符中间:已确认行不变,torn 备份与原尾部逐字节相等', async () => {
    const { mem, port, good } = await setup('构建-1');
    const zhong = enc.encode('中'); // e4 b8 ad
    const tail = cat(enc.encode('{"seq":2,"x":"'), zhong.subarray(0, 2));
    mem.overwrite(f, cat(good, tail));
    expect(await port.withLock(async (tx) => tx.replay().rows.length)).toBe(1);
    expect(Array.from(mem.readBytes(f))).toEqual(Array.from(good));
    const t = tornFiles(mem);
    expect(t).toHaveLength(1);
    expect(Array.from(mem.readBytes(`${DATA}/ledger/${t[0]}`))).toEqual(Array.from(tail));
  });
  it('文件头 BOM + 撕裂尾:E_LEDGER_CORRUPT,已确认行不被截短(旧口少截 3 字节)', async () => {
    const { mem, port, good } = await setup('b-1');
    const withBom = cat(BOM, good, enc.encode('{"seq":2,"tor'));
    mem.overwrite(f, withBom);
    await expect(port.withLock(async () => 0)).rejects.toMatchObject({
      code: 'E_LEDGER_CORRUPT',
    });
    expect(Array.from(mem.readBytes(f))).toEqual(Array.from(withBom));
    expect(tornFiles(mem)).toHaveLength(0);
  });
  it('完整行里有非法 UTF-8 -> E_LEDGER_CORRUPT(不以 U+FFFD 悄悄替换)', async () => {
    const { mem, port, good } = await setup('b-1');
    const broken = good.slice();
    const i = broken.indexOf(0x62); // 'b' of build_id 之类的 ASCII 位置
    broken[i] = 0xff;
    mem.overwrite(f, broken);
    const e = await port.withLock(async () => 0).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(KwError);
    expect((e as KwError).code).toBe('E_LEDGER_CORRUPT');
  });
});
