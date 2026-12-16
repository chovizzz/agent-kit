import { describe, expect, it } from 'vitest';
import { MemFs } from './mem-fs.js';

describe('MemFs.rename:源与目标同 inode 是 no-op(POSIX)', () => {
  it('自重命名与「同一 inode 的另一个名字」互相重命名:两个名字都在,nlink 仍为 2,字节不变', async () => {
    const mem = new MemFs(1000);
    mem.writeFile('/d/a', 'x\n');
    await mem.link('/d/a', '/d/b');
    expect((await mem.lstat('/d/a')).nlink).toBe(2);
    await mem.rename('/d/a', '/d/b'); // 同 inode:no-op
    expect(mem.list('/d')).toEqual(['a', 'b']);
    expect((await mem.lstat('/d/a')).nlink).toBe(2);
    await mem.rename('/d/a', '/d/a'); // 自重命名
    expect(mem.list('/d')).toEqual(['a', 'b']);
    expect((await mem.lstat('/d/b')).nlink).toBe(2);
    expect(mem.readText('/d/b')).toBe('x\n');
  });
  it('对照:目标是另一个 inode 时照常替换并递减被替换者的 nlink', async () => {
    const mem = new MemFs(1000);
    mem.writeFile('/d/a', 'a\n');
    mem.writeFile('/d/c', 'c\n');
    await mem.link('/d/c', '/d/c2');
    await mem.rename('/d/a', '/d/c');
    expect(mem.readText('/d/c')).toBe('a\n');
    expect(mem.list('/d')).toEqual(['c', 'c2']);
    expect((await mem.lstat('/d/c2')).nlink).toBe(1);
  });
});
