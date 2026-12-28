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

describe('MemFs.reuseIdentity:模拟 inode 回收复用,打开着的句柄使 inode 不被复用(POSIX)', () => {
  it('原目录删除且无句柄 -> 新建目录取得同一身份', async () => {
    const mem = new MemFs(1000);
    mem.mkdirp('/srv/d', 0o700);
    const id = mem.identity('/srv/d');
    mem.removeTree('/srv/d');
    mem.reuseIdentity(id);
    await mem.mkdir('/srv/d', 0o700);
    expect(mem.identity('/srv/d')).toBe(id);
  });
  it('原目录删除但仍有打开的目录句柄 -> 不复用;句柄关闭之后才可复用', async () => {
    const mem = new MemFs(1000);
    mem.mkdirp('/srv/d', 0o700);
    const id = mem.identity('/srv/d');
    const h = await mem.opendir('/srv/d');
    mem.removeTree('/srv/d');
    mem.reuseIdentity(id);
    await mem.mkdir('/srv/d', 0o700);
    expect(mem.identity('/srv/d')).not.toBe(id);
    expect(h.identity).toBe(id);
    await h.close();
    mem.removeTree('/srv/d');
    mem.reuseIdentity(id);
    await mem.mkdir('/srv/d', 0o700);
    expect(mem.identity('/srv/d')).toBe(id);
  });
  it('未分配过的编号与形状不合的身份被拒,不影响后续分配', () => {
    const mem = new MemFs(1000);
    mem.mkdirp('/srv', 0o700);
    const next = `1:${Number(mem.identity('/srv').slice(2)) + 1}`;
    for (const bad of [next, '1:0', '1:999', '2:1', 'x'])
      expect(() => mem.reuseIdentity(bad), bad).toThrow(/reuseIdentity/);
    mem.mkdirp('/srv/a', 0o700);
    mem.mkdirp('/srv/b', 0o700);
    expect(mem.identity('/srv/a')).not.toBe(mem.identity('/srv/b'));
  });
  it('仍有打开的文件 fd -> 不复用;仍被目录项指向(被挪走)-> 不复用', async () => {
    const mem = new MemFs(1000);
    mem.writeFile('/d/f', 'x');
    const fid = mem.identity('/d/f');
    const fd = await mem.open('/d/f', 'read');
    await mem.unlink('/d/f');
    mem.reuseIdentity(fid);
    mem.writeFile('/d/g', 'y');
    expect(mem.identity('/d/g')).not.toBe(fid);
    await mem.close(fd);
    mem.mkdirp('/srv/d', 0o700);
    const id = mem.identity('/srv/d');
    await mem.rename('/srv/d', '/srv/moved');
    mem.reuseIdentity(id);
    await mem.mkdir('/srv/d', 0o700);
    expect(mem.identity('/srv/d')).not.toBe(id);
  });
});
