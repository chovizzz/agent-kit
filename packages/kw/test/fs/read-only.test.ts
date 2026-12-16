import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { fsPortOfReadOnly, readOnlyFsOf } from '../../src/fs/read-only.js';
import type { FsPort } from '../../src/ports/fs.js';
import { MemFs } from '../helpers/mem-fs.js';
import type { FsOp } from '../helpers/real-estimate-env.js';
import { isWriteOp, recordFs } from '../helpers/real-estimate-env.js';

/**
 * S5.3b-1:只读文件系统端口。类型层只有七个读方法;需要完整 `FsPort` 的旧签名处用显式垫片,
 * 垫片的写类方法与非 `read` 模式的 `open` 不触底层就抛。两层都测:垫片抛错 + 底层录制的写类调用为 0。
 */
const READ_METHODS = ['close', 'fstat', 'lstat', 'open', 'opendir', 'read', 'realpath'];
const WRITE_METHODS = [
  'chmod',
  'fsync',
  'fsyncDir',
  'ftruncate',
  'link',
  'mkdir',
  'rename',
  'rmdir',
  'unlink',
  'write',
] as const;

function world(): { mem: MemFs; log: FsOp[]; base: FsPort } {
  const mem = new MemFs(1000);
  mem.mkdirp('/d', 0o700);
  mem.writeFile('/d/f', 'abc');
  const log: FsOp[] = [];
  return { mem, log, base: recordFs(mem, log) };
}
const reason = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    const x = e as { code?: string; detail?: { reason?: string } };
    return `${String(x.code)}:${String(x.detail?.reason)}`;
  }
  return 'NO_ERROR';
};

describe('readOnlyFsOf', () => {
  it('对象上恰好是七个读方法(没有写类方法,也不透出底层的其它成员)', () => {
    const { base } = world();
    const ro = readOnlyFsOf(Object.assign(base, { extra: () => 1 }));
    expect(Object.keys(ro).sort()).toEqual(READ_METHODS);
  });
  it('读方法逐一转发:lstat / realpath / opendir / open(read) / fstat / read / close', async () => {
    const { base, log } = world();
    const ro = readOnlyFsOf(base);
    expect((await ro.lstat('/d/f')).kind).toBe('file');
    expect(await ro.realpath('/d/f')).toBe('/d/f');
    const h = await ro.opendir('/d');
    expect((await h.readdir()).map((e) => e.name)).toEqual(['f']);
    await h.close();
    const fd = await ro.open('/d/f', 'read');
    expect((await ro.fstat(fd)).size).toBe(3);
    expect(new TextDecoder().decode(await ro.read(fd, 10))).toBe('abc');
    await ro.close(fd);
    expect(log.filter(isWriteOp)).toEqual([]);
  });
  it('负:open 的 create_excl / append 模式不触底层就抛 read_only(底层 open 次数 0、文件系统不变)', async () => {
    const { base, log, mem } = world();
    const ro = readOnlyFsOf(base);
    const before = mem.walk('/').join('|');
    // 类型层只收 'read':下面两个写类模式是运行时绕过类型的非法入参(类型断言只用于喂入非法值)
    const openAny = ro.open as unknown as (
      p: string,
      mode: 'create_excl' | 'append',
    ) => Promise<number>;
    for (const m of ['create_excl', 'append'] as const)
      expect(await reason(openAny('/d/new', m))).toBe('E_REAL_CORPUS_GATE:read_only');
    expect(log.filter((o) => o.op === 'open')).toEqual([]);
    expect(mem.walk('/').join('|')).toBe(before);
  });
});

describe('fsPortOfReadOnly(旧签名处的垫片)', () => {
  it('写类方法全部抛 read_only,底层零调用、零变化', async () => {
    const { base, log, mem } = world();
    const port = fsPortOfReadOnly(readOnlyFsOf(base));
    const before = mem.walk('/').join('|');
    const args: Record<(typeof WRITE_METHODS)[number], unknown[]> = {
      chmod: ['/d/f', 0o600],
      fsync: [3],
      fsyncDir: ['/d'],
      ftruncate: [3, 0],
      link: ['/d/f', '/d/g'],
      mkdir: ['/d/x', 0o700],
      rename: ['/d/f', '/d/h'],
      rmdir: ['/d'],
      unlink: ['/d/f'],
      write: [3, new Uint8Array(1)],
    };
    for (const m of WRITE_METHODS) {
      const call = (port[m] as (...a: unknown[]) => Promise<unknown>).bind(port);
      expect(await reason(call(...args[m])), m).toBe('E_REAL_CORPUS_GATE:read_only');
    }
    expect(log).toEqual([]);
    expect(mem.walk('/').join('|')).toBe(before);
  });
  it('属性:任意路径 / 数据下写类方法与非 read 的 open 都拒,底层写类调用恒为 0', async () => {
    const { base, log } = world();
    const port = fsPortOfReadOnly(readOnlyFsOf(base));
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...WRITE_METHODS),
        fc.string({ maxLength: 20 }),
        async (m, p) => {
          const call = (port[m] as (...a: unknown[]) => Promise<unknown>).bind(port);
          expect(await reason(call(p, p))).toBe('E_REAL_CORPUS_GATE:read_only');
          expect(await reason(port.open(p, 'create_excl'))).toBe('E_REAL_CORPUS_GATE:read_only');
        },
      ),
      { numRuns: 60 },
    );
    expect(log.filter(isWriteOp)).toEqual([]);
  });
  it('垫片自己拒绝非 read 的 open,不依赖传入的视图已是 readOnlyFsOf 的产物:直接包一个完整底层(结构上满足 ReadOnlyFs)也不触底层(M-S53B-EST-READONLY-SHIM-OPEN)', async () => {
    const { base, log, mem } = world();
    const port = fsPortOfReadOnly(base);
    const before = mem.walk('/').join('|');
    for (const m of ['create_excl', 'append'] as const)
      expect(await reason(port.open('/d/new', m, 0o600)), m).toBe('E_REAL_CORPUS_GATE:read_only');
    expect(log.filter((o) => o.op === 'open')).toEqual([]);
    expect(mem.walk('/').join('|')).toBe(before);
    // 对照:read 模式照常转发
    const fd = await port.open('/d/f', 'read');
    await port.close(fd);
    expect(log.filter((o) => o.op === 'open')).toEqual([
      { op: 'open', path: '/d/f', mode: 'read' },
    ]);
  });
  it('读方法经垫片仍可用', async () => {
    const { base } = world();
    const port = fsPortOfReadOnly(readOnlyFsOf(base));
    expect((await port.lstat('/d/f')).kind).toBe('file');
  });
});
