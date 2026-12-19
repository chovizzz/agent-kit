import { describe, expect, it } from 'vitest';
import { publishOnce } from '../../src/fs/publish-once.js';
import { DurableFs } from '../leak/durable-fs.js';

/** `publishOnce`(CONTRACT §19.23):临时文件 -> link 不覆盖 -> fsyncDir;已存在的目标不删不覆盖、不做目录同步。 */
const mk = (): DurableFs => {
  const fs = new DurableFs();
  fs.mkdirp('/d', 0o700);
  fs.commit();
  return fs;
};
const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);

describe('publishOnce', () => {
  it('新建:写序固定;目标 0600、已持久化;临时名清掉', async () => {
    const fs = mk();
    expect(await publishOnce(fs, '/d', 'x.json', bytes('one'), 'n1')).toBe('created');
    expect(fs.trace.map((t) => t.op)).toEqual([
      'open:create_excl',
      'write',
      'fsync',
      'link',
      'fsyncDir',
      'unlink',
    ]);
    expect(fs.text('/d/x.json')).toBe('one');
    expect(fs.modeOf('/d/x.json') & 0o777).toBe(0o600);
    expect(fs.names('/d')).toEqual(['x.json']);
    const after = fs.crash();
    expect(after.exists('/d/x.json'), '断电后目标仍在').toBe(true);
    expect(after.exists('/d/x.json') ? after.text('/d/x.json') : null).toBe('one');
  });
  it('已存在:返回 exists,原字节不变,不做目录同步,临时名清掉', async () => {
    const fs = mk();
    await publishOnce(fs, '/d', 'x.json', bytes('one'), 'n1');
    fs.trace.length = 0;
    expect(await publishOnce(fs, '/d', 'x.json', bytes('two'), 'n2')).toBe('exists');
    expect(fs.text('/d/x.json')).toBe('one');
    expect(fs.trace.map((t) => t.op)).toEqual([
      'open:create_excl',
      'write',
      'fsync',
      'link',
      'unlink',
    ]);
    expect(fs.names('/d')).toEqual(['x.json']);
  });
  it('link 之前崩溃:目标不存在(不会有半份记录)', async () => {
    const fs = mk();
    fs.crashAt = 4;
    const r = await Promise.allSettled([publishOnce(fs, '/d', 'x.json', bytes('one'), 'n1')]);
    expect(r[0]?.status).toBe('rejected');
    expect(fs.exists('/d/x.json')).toBe(false);
  });
});
