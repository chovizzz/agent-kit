import { describe, expect, it } from 'vitest';
import type { FsPort } from '../../src/ports/fs.js';
import { assertRootLocation } from '../../src/realcorpus/locations.js';
import { MemFs } from '../helpers/mem-fs.js';

/**
 * KW5 S5.3 前置 b(CONTRACT §19.15 第 4 条):G3 对语料根与 `data_dir` / `storage.local.root` 的重叠判断
 * 取 realpath 化的结果(字面与 realpath 化各比一次,另做大小写折叠比较)。全部合成路径。
 */
const ROOT = '/safe/out/corpus';
const TOOL = '/tool';
function world(): MemFs {
  const mem = new MemFs(1000);
  mem.mkdirp(ROOT, 0o755);
  mem.mkdirp(TOOL, 0o755);
  mem.mkdirp('/data', 0o755);
  return mem;
}
type Over = { dataDir?: string; storageRoot?: string };
const check = (fs: FsPort, o: Over = {}): Promise<void> =>
  assertRootLocation({
    fs,
    uid: 1000,
    toolRepoRoot: TOOL,
    root: ROOT,
    dataDir: o.dataDir ?? '/data/kw',
    storageRoot: o.storageRoot ?? '/data/kw/store',
  });
const reasonOf = async (p: Promise<void>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    const x = e as { code?: string; detail?: { reason?: string; part?: string } };
    return `${x.code}:${x.detail?.reason}:${x.detail?.part}`;
  }
  return 'NO_ERROR';
};
const OVERLAP = 'E_REAL_CORPUS_GATE:root_location:overlap';
const UNRESOLVABLE = 'E_REAL_CORPUS_GATE:root_location:unresolvable';

describe('G3:位置重叠按 realpath 化后比较', () => {
  it('对照:互不相干(含同前缀的兄弟目录)-> 通过,目标不存在也通过', async () => {
    const mem = world();
    await check(mem);
    await check(mem, { dataDir: '/safe/out/corpus-data', storageRoot: '/safe/out/corpus2/store' });
  });
  it.each([
    ['data_dir 字面在根下', { dataDir: `${ROOT}/d` }],
    ['存储根字面在根下', { storageRoot: `${ROOT}/store` }],
    ['data_dir 是根的祖先', { dataDir: '/safe/out' }],
    ['存储根等于根', { storageRoot: ROOT }],
  ])('字面重叠:%s -> overlap', async (_n, o) => {
    expect(await reasonOf(check(world(), o))).toBe(OVERLAP);
  });
  it('符号链接别名:字面不重叠、realpath 化后重叠 -> overlap(data_dir 与存储根各一例)', async () => {
    const mem = world();
    mem.symlink('/safe/out', '/alias');
    // 只比字面路径时(M-S53-G3-REALPATH),下面两例都会放行
    expect(await reasonOf(check(mem, { dataDir: '/alias/corpus/data' }))).toBe(OVERLAP);
    expect(await reasonOf(check(mem, { storageRoot: '/alias/corpus' }))).toBe(OVERLAP);
  });
  it('语料根自己经链接别名给出:字面不重叠、根 realpath 化后与 data_dir 重叠 -> overlap(根不 realpath 就漏)', async () => {
    const mem = world();
    mem.symlink('/safe/out', '/ralias');
    await assertRootLocation({
      fs: mem,
      uid: 1000,
      toolRepoRoot: TOOL,
      root: '/ralias/corpus',
      dataDir: `${ROOT}/data`, // 字面上与 /ralias/corpus 无关,真实位置在语料根之下
      storageRoot: '/data/kw/store',
    }).then(
      () => {
        throw new Error('expected overlap');
      },
      (e: unknown) => {
        const x = e as { code?: string; detail?: { reason?: string; part?: string } };
        expect(`${x.code}:${x.detail?.reason}:${x.detail?.part}`).toBe(OVERLAP);
      },
    );
  });
  it('目标不存在、但已存在的祖先是链接:仍按解析结果判重叠', async () => {
    const mem = world();
    mem.symlink('/safe/out', '/alias');
    expect(await reasonOf(check(mem, { dataDir: '/alias/corpus/not/yet/created' }))).toBe(OVERLAP);
  });
  it('链接别名指向不相干目录 -> 通过(不误报)', async () => {
    const mem = world();
    mem.symlink('/data', '/alias2');
    await check(mem, { dataDir: '/alias2/kw', storageRoot: '/alias2/kw/store' });
  });
  it('只差大小写的别名:解析后字面不同,折叠后重叠 -> overlap(data_dir 与存储根各一例)', async () => {
    const mem = world();
    expect(await reasonOf(check(mem, { dataDir: '/SAFE/Out/CORPUS/data' }))).toBe(OVERLAP);
    expect(await reasonOf(check(mem, { storageRoot: '/safe/OUT/Corpus' }))).toBe(OVERLAP);
    // 折叠只作用于重叠判断:不相干的路径即使大小写不同也不误报
    await check(mem, { dataDir: '/DATA/kw', storageRoot: '/Data/KW/store' });
  });
  it('不规范路径(含 ..)-> unresolvable(不放行);悬空链接 -> unresolvable', async () => {
    const mem = world();
    expect(await reasonOf(check(mem, { dataDir: '/safe/out/../out/corpus/x' }))).toBe(UNRESOLVABLE);
    mem.symlink('/nowhere/at/all', '/dangle');
    expect(await reasonOf(check(mem, { storageRoot: '/dangle/store' }))).toBe(UNRESOLVABLE);
  });
  it('非 KwError(文件系统故障)原样传播,不被改写成闸的拒绝', async () => {
    const mem = world();
    const broken = new Proxy(mem as FsPort, {
      get(t, k, r) {
        const v = Reflect.get(t, k, r) as unknown;
        if (k !== 'lstat' || typeof v !== 'function') return v;
        return async (p: string) => {
          if (p === '/data') throw new Error('disk on fire');
          return (v as (x: string) => Promise<unknown>).call(t, p);
        };
      },
    });
    await expect(check(broken)).rejects.toThrow('disk on fire');
  });
});
