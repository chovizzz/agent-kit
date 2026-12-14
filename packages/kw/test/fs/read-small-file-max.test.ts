import { describe, expect, it } from 'vitest';
import { readSmallFile } from '../../src/fs/util.js';
import { MemFs } from '../helpers/mem-fs.js';

/** 读侧流式硬上限:累计字节越过 maxBytes 立即停止,不把整个文件读进内存再比较。 */
describe('readSmallFile maxBytes', () => {
  const P = '/f/x';
  const mk = (n: number): { mem: MemFs; read: () => number } => {
    const mem = new MemFs();
    mem.mkdirp('/f', 0o700);
    mem.writeFile(P, new Uint8Array(n).fill(65), 0o600);
    return { mem, read: () => 0 };
  };
  it('恰等于上限 -> 读到全部;超 1 字节 -> too_large', async () => {
    const { mem } = mk(100_000);
    expect((await readSmallFile(mem, P, 100_000))?.length).toBe(100_000);
    await expect(readSmallFile(mem, P, 99_999)).rejects.toThrow('too_large');
  });
  it('越界后不再继续读(读取字节数 <= 上限 + 一个读块)', async () => {
    const { mem } = mk(5_000_000);
    const spy = Object.create(mem) as MemFs;
    let got = 0;
    const asked: number[] = [];
    let closes = 0;
    const realClose = mem.close.bind(mem);
    spy.close = async (fd: number) => {
      closes++;
      return realClose(fd);
    };
    // fstat 也说谎(文件在检查之后变大):只剩读循环里的累计检查能挡住
    spy.fstat = async (fd: number) => ({ ...(await mem.fstat(fd)), size: 10 });
    spy.read = async (fd: number, len: number) => {
      asked.push(len);
      const b = await mem.read(fd, len);
      got += b.length;
      return b;
    };
    await expect(readSmallFile(spy, P, 70_000)).rejects.toThrow('too_large');
    // 实际读取量只比上限多 1 字节(探测),每次请求都不超过「剩余 + 1」,且读到的 fd 恰好关闭一次
    expect(got).toBeLessThanOrEqual(70_001);
    expect(asked.every((l) => l <= 65_536)).toBe(true);
    expect(asked.at(-1)).toBeLessThanOrEqual(70_000 - (asked.length - 1) * 65_536 + 1);
    expect(closes).toBe(1);
  });
  it('不传上限时行为不变(兼容既有调用)', async () => {
    const { mem } = mk(200_000);
    expect((await readSmallFile(mem, P))?.length).toBe(200_000);
  });
});
