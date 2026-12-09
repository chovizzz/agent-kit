import { describe, expect, it } from 'vitest';
import { createGenerationAllocator } from '../../src/alloc/generation.js';
import { KwError } from '../../src/ports/errors.js';
import { MemFs } from '../helpers/mem-fs.js';
import { clock } from '../helpers/world.js';

function mk(mem: MemFs): ReturnType<typeof createGenerationAllocator> {
  let n = 0;
  return createGenerationAllocator({
    fs: mem,
    stateDir: '/d/state',
    newNonce: () => `x${++n}`,
    lock: {
      clock,
      host: 'h',
      pid: 1,
      isPidAlive: () => true,
      sleep: async () => undefined,
      newNonce: () => `l${++n}`,
      timeoutMs: 0,
    },
  });
}

describe('GenerationAllocator(§11.2)', () => {
  it('从 1 起严格递增,不读时钟;文件缺失视为 last=0', async () => {
    const mem = new MemFs();
    mem.mkdirp('/d');
    const a = mk(mem);
    expect(await a.allocate()).toBe(1);
    expect(await a.allocate()).toBe(2);
    expect(await mk(mem).allocate()).toBe(3);
    expect(JSON.parse(mem.readText('/d/state/generation.json'))).toEqual({ last: 3 });
  });
  it('文件存在但无法解析 -> E_STATE_CORRUPT,不重置为 0', async () => {
    const mem = new MemFs();
    mem.writeFile('/d/state/generation.json', '{not json', 0o600);
    await expect(mk(mem).allocate()).rejects.toMatchObject({ code: 'E_STATE_CORRUPT' });
    mem.overwrite('/d/state/generation.json', '{"last":-1}');
    await expect(mk(mem).allocate()).rejects.toMatchObject({ code: 'E_STATE_CORRUPT' });
    expect(mem.readText('/d/state/generation.json')).toBe('{"last":-1}');
  });
  it('代际上界:last 超出安全整数(或 last+1 不可安全表示)-> E_STATE_CORRUPT,旧状态字节不变,不返回重复代际', async () => {
    for (const bad of ['{"last":9007199254740992}', '{"last":9007199254740991}', '{"last":1.5}', '{"last":"7"}', '{}']) {
      const mem = new MemFs();
      mem.writeFile('/d/state/generation.json', bad, 0o600);
      await expect(mk(mem).allocate()).rejects.toMatchObject({ code: 'E_STATE_CORRUPT' });
      expect(mem.readText('/d/state/generation.json')).toBe(bad);
    }
    const ok = new MemFs();
    ok.writeFile('/d/state/generation.json', '{"last":9007199254740989}', 0o600);
    expect(await mk(ok).allocate()).toBe(9007199254740990);
  });
  it('分配完成后锁已释放(无 .lock 残留)', async () => {
    const mem = new MemFs();
    mem.mkdirp('/d');
    await mk(mem).allocate();
    expect(mem.exists('/d/state/.lock')).toBe(false);
  });
});
