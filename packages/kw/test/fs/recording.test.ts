import { describe, expect, it } from 'vitest';
import { RecordingFs } from '../../src/fs/recording-fs.js';
import { MemFs } from '../helpers/mem-fs.js';

describe('RecordingFs:钩子注入失败时已发生的 I/O 仍被记录', () => {
  it('open 的 after 钩子抛错:身份已入账,句柄被关闭(不泄漏)', async () => {
    const mem = new MemFs();
    mem.writeFile('/a/x.md', 'hello world');
    const rec = new RecordingFs(mem);
    rec.setHook(async (ev) => {
      if (ev.phase === 'after' && ev.op === 'open') throw new Error('inject');
    });
    await expect(rec.open('/a/x.md', 'read')).rejects.toThrow('inject');
    expect(rec.identitiesOpened()).toHaveLength(1);
    expect(mem.openHandleCount()).toBe(0);
  });
  it('opendir 的 after 钩子抛错:身份已入账,目录句柄被关闭(与 open 对齐)', async () => {
    const mem = new MemFs();
    mem.mkdirp('/a/d');
    const rec = new RecordingFs(mem);
    rec.setHook(async (ev) => {
      if (ev.phase === 'after' && ev.op === 'opendir') throw new Error('inject');
    });
    await expect(rec.opendir('/a/d')).rejects.toThrow('inject');
    expect(rec.identitiesOpened()).toEqual([mem.identity('/a/d')]);
    expect(mem.openHandleCount()).toBe(0);
  });
  it('正向控制:opendir 成功后句柄保持打开,close 后归零', async () => {
    const mem = new MemFs();
    mem.mkdirp('/a/d');
    const rec = new RecordingFs(mem);
    const h = await rec.opendir('/a/d');
    expect(mem.openHandleCount()).toBe(1);
    await h.close();
    expect(mem.openHandleCount()).toBe(0);
  });
  it('read 的 after 钩子抛错:字节数仍计入 bytesRead', async () => {
    const mem = new MemFs();
    mem.writeFile('/a/x.md', 'hello world');
    const rec = new RecordingFs(mem);
    const fd = await rec.open('/a/x.md', 'read');
    rec.setHook(async (ev) => {
      if (ev.phase === 'after' && ev.op === 'read') throw new Error('inject');
    });
    await expect(rec.read(fd, 100)).rejects.toThrow('inject');
    expect(rec.bytesRead).toBe(11);
  });
});
