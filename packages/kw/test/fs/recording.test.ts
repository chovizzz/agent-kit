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
