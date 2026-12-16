import { describe, expect, it } from 'vitest';
import type { FsPort } from '../../src/ports/fs.js';
import { KwError } from '../../src/ports/errors.js';
import { FsNotFoundError, identityOf } from '../../src/ports/fs.js';
import { createSealedFs } from '../../src/source/sealed-fs.js';
import { utf8 } from '../../src/util/hash.js';
import { MemFs } from '../helpers/mem-fs.js';

/**
 * KW5 S5.3 前置 a(CONTRACT §19.15 第 3 条):封存字节上的只读 FsPort 覆盖层。
 * 语料根之下的一切由私有副本字节回答、绝不回落到底层;根之外原样委托。全部合成路径与内容。
 */
const ROOT = '/c/corpus';
const FILES: Record<string, string> = {
  'README.md': '# readme\n',
  'docs/a.md': 'alpha\n',
  'docs/deep/b.md': 'beta\n',
};
const tree = (files: Record<string, string> = FILES) => ({
  root: ROOT,
  rootIdentity: '7:42',
  files: {
    keys: (): string[] => Object.keys(files),
    get: (k: string): Uint8Array | undefined =>
      files[k] === undefined ? undefined : utf8(files[k] as string),
  },
});
/** 任何调用都算「碰了底层」:覆盖层对根下路径不得调用它。 */
const touched: string[] = [];
const trapBase = (): FsPort =>
  new Proxy({} as FsPort, {
    get: (_t, k) => () => {
      touched.push(String(k));
      throw new Error(`base touched: ${String(k)}`);
    },
  });
const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    return e instanceof FsNotFoundError ? 'ENOENT' : (e as Error).message;
  }
  return 'NO_ERROR';
};
const readAll = async (fs: FsPort, fd: number): Promise<string> => {
  const parts: string[] = [];
  for (;;) {
    const b = await fs.read(fd, 4);
    if (b.length === 0) break;
    parts.push(new TextDecoder().decode(b));
  }
  return parts.join('');
};

describe('createSealedFs:根下读取全部来自封存字节', () => {
  it('lstat / opendir / open / fstat / read / close / realpath 都不碰底层;身份与字节一致', async () => {
    touched.length = 0;
    const fs = createSealedFs(trapBase(), tree());
    const root = await fs.lstat(ROOT);
    expect([root.kind, identityOf(root)]).toEqual(['dir', '7:42']);
    const h = await fs.opendir(ROOT);
    expect(h.identity).toBe('7:42');
    expect((await h.readdir()).map((e) => `${e.name}:${e.kind}`).sort()).toEqual([
      'README.md:file',
      'docs:dir',
    ]);
    await h.close();
    const dh = await fs.opendir(`${ROOT}/docs`);
    expect(dh.identity).toBe(identityOf(await fs.lstat(`${ROOT}/docs`)));
    expect((await dh.readdir()).map((e) => e.name).sort()).toEqual(['a.md', 'deep']);
    const fd = await fs.open(`${ROOT}/docs/deep/b.md`, 'read');
    const st = await fs.fstat(fd);
    expect([st.kind, st.size]).toEqual(['file', 5]);
    expect(identityOf(st)).toBe(identityOf(await fs.lstat(`${ROOT}/docs/deep/b.md`)));
    expect(await readAll(fs, fd)).toBe('beta\n');
    await fs.close(fd);
    expect(await fs.realpath(`${ROOT}/docs/a.md`)).toBe(`${ROOT}/docs/a.md`);
    expect(touched).toEqual([]);
  });
  it('根下缺失 / 不规范路径 / 目录被 open:拒,且不回落到底层', async () => {
    touched.length = 0;
    const fs = createSealedFs(trapBase(), tree());
    expect(await code(fs.lstat(`${ROOT}/nope.md`))).toBe('ENOENT');
    expect(await code(fs.realpath(`${ROOT}/docs/../README.md`))).toBe('ENOENT');
    expect(await code(fs.lstat(`${ROOT}/docs/./a.md`))).toBe('ENOENT');
    expect(await code(fs.open(`${ROOT}/nope.md`, 'read'))).toBe('ENOENT');
    expect(await code(fs.open(`${ROOT}/docs`, 'read'))).toBe('EISDIR');
    expect(await code(fs.opendir(`${ROOT}/README.md`))).toBe('ENOTDIR');
    expect(touched).toEqual([]);
  });
  it('写类操作在根下(含 rename / link 任一端)一律 EROFS,不碰底层', async () => {
    touched.length = 0;
    const fs = createSealedFs(trapBase(), tree());
    const p = `${ROOT}/docs/a.md`;
    expect(await code(fs.open(p, 'create_excl', 0o600))).toBe('EROFS');
    expect(await code(fs.open(p, 'append'))).toBe('EROFS');
    expect(await code(fs.unlink(p))).toBe('EROFS');
    expect(await code(fs.mkdir(`${ROOT}/new`, 0o700))).toBe('EROFS');
    expect(await code(fs.rmdir(`${ROOT}/docs`))).toBe('EROFS');
    expect(await code(fs.chmod(p, 0o600))).toBe('EROFS');
    expect(await code(fs.fsyncDir(`${ROOT}/docs`))).toBe('EROFS');
    expect(await code(fs.rename(p, '/elsewhere/x'))).toBe('EROFS');
    expect(await code(fs.rename('/elsewhere/x', p))).toBe('EROFS');
    expect(await code(fs.link('/elsewhere/x', p))).toBe('EROFS');
    expect(await code(fs.link(p, '/elsewhere/x'))).toBe('EROFS');
    const fd = await fs.open(p, 'read');
    expect(await code(fs.write(fd, utf8('x')))).toBe('EROFS');
    expect(await code(fs.fsync(fd))).toBe('EROFS');
    expect(await code(fs.ftruncate(fd, 0))).toBe('EROFS');
    expect(touched).toEqual([]);
  });
  it('封存 fd 关闭后再用 -> 抛错且不落到底层;重复关闭同样抛错', async () => {
    touched.length = 0;
    const fs = createSealedFs(trapBase(), tree());
    const fd = await fs.open(`${ROOT}/README.md`, 'read');
    await fs.close(fd);
    expect(await code(fs.read(fd, 4))).toMatch(/bad sealed fd/);
    expect(await code(fs.close(fd))).toMatch(/bad sealed fd/);
    expect(await code(fs.fstat(fd))).toMatch(/bad sealed fd/);
    expect(touched).toEqual([]);
  });
  it('读出的字节是副本(改读出物不影响后续读取);构造后改原树也不影响覆盖层', async () => {
    const files = { ...FILES };
    const fs = createSealedFs(trapBase(), tree(files));
    files['README.md'] = 'CHANGED\n';
    const fd = await fs.open(`${ROOT}/README.md`, 'read');
    const first = await fs.read(fd, 100);
    first.fill(0x7a);
    await fs.close(fd);
    const fd2 = await fs.open(`${ROOT}/README.md`, 'read');
    expect(await readAll(fs, fd2)).toBe('# readme\n');
  });
  it('根之外的路径(含同前缀的兄弟目录)与非封存 fd 原样委托底层', async () => {
    const mem = new MemFs(1000);
    mem.mkdirp('/c/corpus-sibling', 0o755);
    mem.writeFile('/c/corpus-sibling/f.md', utf8('outside'));
    mem.mkdirp('/data', 0o755);
    const fs = createSealedFs(mem, tree());
    expect((await fs.lstat('/c/corpus-sibling/f.md')).kind).toBe('file');
    const fd = await fs.open('/c/corpus-sibling/f.md', 'read');
    expect(fd).toBeLessThan(2 ** 30);
    expect(await readAll(fs, fd)).toBe('outside');
    await fs.close(fd);
    // 写在根之外:正常委托(reader 非 dryRun 时把快照写进 data_dir)
    await fs.mkdir('/data/snap', 0o700);
    expect(mem.exists('/data/snap')).toBe(true);
    // 封存 fd 与底层 fd 同时存在互不干扰
    const sealed = await fs.open(`${ROOT}/docs/a.md`, 'read');
    const real = await fs.open('/c/corpus-sibling/f.md', 'read');
    expect(sealed).toBeGreaterThanOrEqual(2 ** 30);
    expect(await readAll(fs, sealed)).toBe('alpha\n');
    expect(await readAll(fs, real)).toBe('outside');
  });
  it('构造参数不规范 -> 拒(根不是规范绝对路径 / 根身份缺失 / 条目路径含 ..)', () => {
    const t = tree();
    expect(() => createSealedFs(trapBase(), { ...t, root: 'rel/corpus' })).toThrow();
    expect(() => createSealedFs(trapBase(), { ...t, rootIdentity: 'noid' })).toThrow();
    expect(() => createSealedFs(trapBase(), tree({ '../x.md': 'x' }))).toThrow();
  });
});

/**
 * 根外写入的别名拒绝(§19.15 第 3 条):G3 只比较配置里的输出根;输出子目录若预置为指向语料根的符号链接
 * (或其祖先链接到根的祖先),根外路径解析后落进语料根 -> 拒,且不碰底层、语料根零新增。
 */
describe('createSealedFs:根外路径经符号链接解析落进语料根', () => {
  const reasonOf = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
    } catch (e) {
      return e instanceof KwError ? String(e.detail['reason']) : `other:${(e as Error).message}`;
    }
    return 'NO_ERROR';
  };
  const world = (): MemFs => {
    const mem = new MemFs(1000);
    mem.writeFile(`${ROOT}/README.md`, '# readme\n');
    mem.mkdirp('/data/kw', 0o700);
    mem.symlink(ROOT, '/data/kw/staged'); // 子目录预置为指向语料根的链接
    mem.symlink('/c', '/data/kw/up'); // 祖先链接:/data/kw/up/corpus/... 即语料根之下
    mem.mkdirp('/elsewhere', 0o755);
    mem.symlink('/elsewhere', '/data/kw/fine'); // 对照:链接到根外
    return mem;
  };
  it('mkdir / open(create) / rename / link / unlink / rmdir / chmod / fsyncDir / lstat / opendir / realpath 一律 output_alias,语料根零新增', async () => {
    const mem = world();
    const before = mem.walk(ROOT).join('|');
    // 记录底层被调用的方法:只允许解析探测(realpath),被拒绝的原操作不得先委托后抛错
    const calls: string[] = [];
    const rec = new Proxy(mem as FsPort, {
      get(t, k, r) {
        const v = Reflect.get(t, k, r) as unknown;
        if (typeof v !== 'function') return v;
        return (...a: unknown[]) => {
          calls.push(String(k));
          return (v as (...x: unknown[]) => unknown).apply(t, a);
        };
      },
    });
    const fs = createSealedFs(rec, tree());
    const a = '/data/kw/staged/new';
    const deep = '/data/kw/up/corpus/x/y';
    for (const p of [a, deep, '/data/kw/staged', '/data/kw/staged/a/b/c']) {
      expect(await reasonOf(fs.mkdir(p, 0o700)), `mkdir ${p}`).toBe('output_alias');
      expect(await reasonOf(fs.open(p, 'create_excl', 0o600)), `open ${p}`).toBe('output_alias');
      expect(await reasonOf(fs.unlink(p)), `unlink ${p}`).toBe('output_alias');
      expect(await reasonOf(fs.rmdir(p)), `rmdir ${p}`).toBe('output_alias');
      expect(await reasonOf(fs.chmod(p, 0o600)), `chmod ${p}`).toBe('output_alias');
      expect(await reasonOf(fs.fsyncDir(p)), `fsyncDir ${p}`).toBe('output_alias');
      expect(await reasonOf(fs.lstat(p)), `lstat ${p}`).toBe('output_alias');
      expect(await reasonOf(fs.opendir(p)), `opendir ${p}`).toBe('output_alias');
      expect(await reasonOf(fs.realpath(p)), `realpath ${p}`).toBe('output_alias');
      expect(await reasonOf(fs.open(p, 'read')), `open read ${p}`).toBe('output_alias');
    }
    // rename / link:任一端别名都拒
    expect(await reasonOf(fs.rename('/data/kw/fine/a', a))).toBe('output_alias');
    expect(await reasonOf(fs.rename(a, '/data/kw/fine/a'))).toBe('output_alias');
    expect(await reasonOf(fs.link('/data/kw/fine/a', a))).toBe('output_alias');
    expect(await reasonOf(fs.link(a, '/data/kw/fine/a'))).toBe('output_alias');
    expect(mem.walk(ROOT).join('|')).toBe(before);
    expect([...new Set(calls)]).toEqual(['realpath']);
  });
  it('解析故障(非「不存在」)fail-closed:不回退到更浅的祖先,原操作不被委托', async () => {
    const mem = world();
    const calls: string[] = [];
    const flaky = new Proxy(mem as FsPort, {
      get(t, k, r) {
        const v = Reflect.get(t, k, r) as unknown;
        if (typeof v !== 'function') return v;
        return (...a: unknown[]) => {
          calls.push(String(k));
          if (k === 'realpath' && a[0] === '/data/kw/fine/deeper')
            return Promise.reject(new Error('EIO'));
          return (v as (...x: unknown[]) => unknown).apply(t, a);
        };
      },
    });
    const fs = createSealedFs(flaky, tree());
    expect(await reasonOf(fs.mkdir('/data/kw/fine/deeper/x', 0o700))).toBe('output_unresolvable');
    expect(await reasonOf(fs.open('/data/kw/fine/deeper', 'create_excl', 0o600))).toBe(
      'output_unresolvable',
    );
    expect(calls.filter((c) => c !== 'realpath')).toEqual([]);
    // 对照:真正不存在的尾部仍按祖先解析后放行
    await fs.mkdir('/data/kw/fine/ok', 0o700);
    expect(mem.exists('/elsewhere/ok')).toBe(true);
  });
  it('构造时复制输入字节:构造后原地改写调用方持有的数组,读到的仍是原字节', async () => {
    const shared = utf8('original\n');
    const t = {
      root: ROOT,
      rootIdentity: '7:42',
      files: { keys: () => ['a.md'], get: () => shared },
    };
    const fs = createSealedFs(trapBase(), t);
    shared.fill(0x7a);
    const fd = await fs.open(`${ROOT}/a.md`, 'read');
    expect(await readAll(fs, fd)).toBe('original\n');
  });
  it('对照:指向根外的链接与普通目录的写入照常委托(不误拒)', async () => {
    const mem = world();
    const fs = createSealedFs(mem, tree());
    await fs.mkdir('/data/kw/fine/snap', 0o700);
    expect(mem.exists('/elsewhere/snap')).toBe(true);
    await fs.mkdir('/data/kw/plain', 0o700);
    const fd = await fs.open('/data/kw/plain/f', 'create_excl', 0o600);
    await fs.write(fd, utf8('x'));
    await fs.close(fd);
    expect(mem.readText('/data/kw/plain/f')).toBe('x');
  });
});

/**
 * 目录项类操作(rename / unlink)作用于「父目录里的名字」:父目录经链接落进语料目录、叶子自己是指向根外的链接时,
 * 整条路径解析后落在根外,但被删 / 被替换的是语料目录里的项 -> 必须拒(静态双层链接,不涉及检查与写入之间的换绑)。
 */
describe('createSealedFs:目录项操作按父目录解析(双层链接)', () => {
  const reasonOf = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
    } catch (e) {
      return e instanceof KwError ? String(e.detail['reason']) : `other:${(e as Error).message}`;
    }
    return 'NO_ERROR';
  };
  const world = (): MemFs => {
    const mem = new MemFs(1000);
    mem.writeFile(`${ROOT}/docs/a.md`, 'alpha\n');
    mem.writeFile('/ext/victim', 'outside\n');
    // 语料目录里的叶子是指向根外现存对象的链接
    mem.symlink('/ext/victim', `${ROOT}/docs/lnk`);
    mem.mkdirp('/out', 0o755);
    mem.symlink(`${ROOT}/docs`, '/out/up'); // 父目录链接指向语料目录
    mem.writeFile('/out/plain', 'p\n');
    return mem;
  };
  const snap = (mem: MemFs): string => [...mem.walk(ROOT), ...mem.walk('/ext')].join('|');
  it('unlink:/out/up/lnk 整条路径落在根外,但改的是语料目录项 -> output_alias,语料目录与外部对象不变', async () => {
    const mem = world();
    const before = snap(mem);
    const fs = createSealedFs(mem, tree());
    expect(await reasonOf(fs.unlink('/out/up/lnk'))).toBe('output_alias');
    expect(snap(mem)).toBe(before);
    expect(mem.exists('/ext/victim')).toBe(true);
    expect((await mem.lstat(`${ROOT}/docs/lnk`)).kind).toBe('symlink');
  });
  it('rename:两端都按父目录检查(源端 / 目标端为双层链接均拒);对照:普通路径照常委托', async () => {
    const mem = world();
    const before = snap(mem);
    const fs = createSealedFs(mem, tree());
    expect(await reasonOf(fs.rename('/out/up/lnk', '/out/moved'))).toBe('output_alias');
    expect(await reasonOf(fs.rename('/out/plain', '/out/up/lnk'))).toBe('output_alias');
    expect(await reasonOf(fs.link('/out/plain', '/out/up/lnk2'))).toBe('output_alias');
    expect(snap(mem)).toBe(before);
    expect(mem.readText('/out/plain')).toBe('p\n');
    await fs.rename('/out/plain', '/out/plain2'); // 不误拒
    expect(mem.exists('/out/plain2')).toBe(true);
    await fs.unlink('/out/plain2');
    expect(mem.exists('/out/plain2')).toBe(false);
  });
});

/**
 * 硬链接:根外名字与语料文件共享 inode 时,`realpath` 仍返回根外名字;改字节 / 改权限的操作在修改前就拒,
 * 拒绝之后原文件的字节与权限都不变。通过物没有逐文件 dev:ino,取保守口径(nlink > 1 的普通文件一律拒)。
 */
describe('createSealedFs:硬链接防线(改字节 / 改权限前拒)', () => {
  const reasonOf = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
    } catch (e) {
      return e instanceof KwError ? String(e.detail['reason']) : `other:${(e as Error).message}`;
    }
    return 'NO_ERROR';
  };
  it('open(append) / chmod 对 nlink>1 的普通文件 -> output_hardlink;原文件字节与权限不变', async () => {
    const mem = new MemFs(1000);
    mem.writeFile('/c/corpus-disk/a.md', 'alpha\n', 0o640);
    mem.mkdirp('/out', 0o755);
    await mem.link('/c/corpus-disk/a.md', '/out/alias'); // 根外名字与「语料文件」同一 inode
    const fs = createSealedFs(mem, tree());
    expect(await reasonOf(fs.open('/out/alias', 'append'))).toBe('output_hardlink');
    expect(await reasonOf(fs.chmod('/out/alias', 0o777))).toBe('output_hardlink');
    expect(mem.readText('/c/corpus-disk/a.md')).toBe('alpha\n');
    expect(mem.modeOf('/c/corpus-disk/a.md')).toBe(0o640);
    expect(mem.modeOf('/out/alias')).toBe(0o640);
    expect(mem.openHandleCount()).toBe(0); // 拒绝发生在 open 之前:没有留下底层句柄
  });
  it('对照:nlink=1 的普通文件 append / chmod 照常委托;不存在的路径交由底层报错;底层不报 nlink 时保守拒', async () => {
    const mem = new MemFs(1000);
    mem.writeFile('/out/solo', 'x\n', 0o600);
    const fs = createSealedFs(mem, tree());
    const fd = await fs.open('/out/solo', 'append');
    await fs.write(fd, utf8('y\n'));
    await fs.close(fd);
    await fs.chmod('/out/solo', 0o644);
    expect(mem.readText('/out/solo')).toBe('x\ny\n');
    expect(mem.modeOf('/out/solo')).toBe(0o644);
    expect(await code(fs.open('/out/none', 'append'))).toBe('ENOENT');
    const blind = new Proxy(mem as FsPort, {
      get(t, k, r) {
        const v = Reflect.get(t, k, r) as unknown;
        if (k !== 'lstat') return typeof v === 'function' ? v.bind(t) : v;
        return async (p: string) => ({ ...(await t.lstat(p)), nlink: undefined });
      },
    });
    const fs2 = createSealedFs(blind, tree());
    expect(await reasonOf(fs2.open('/out/solo', 'append'))).toBe('output_hardlink');
    expect(mem.readText('/out/solo')).toBe('x\ny\n');
  });
  it('unlink / rename 只动目录项:带第二个名字的临时文件(锁原语)照常 unlink', async () => {
    const mem = new MemFs(1000);
    mem.writeFile('/out/tmp', 't\n');
    await mem.link('/out/tmp', '/out/lock');
    const fs = createSealedFs(mem, tree());
    await fs.unlink('/out/tmp');
    expect(mem.exists('/out/tmp')).toBe(false);
    expect(mem.readText('/out/lock')).toBe('t\n');
  });
});

/** 覆盖层只收绝对路径(M-S53-ABS-PATH-ONLY):相对路径对每个带路径的入口都拒,底层零调用。 */
describe('createSealedFs:非绝对路径一律 relative_path', () => {
  const reasonOf = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
    } catch (e) {
      return e instanceof KwError ? String(e.detail['reason']) : `other:${(e as Error).message}`;
    }
    return 'NO_ERROR';
  };
  it('lstat / realpath / opendir / open(各模式) / rename / link / unlink / mkdir / rmdir / chmod / fsyncDir 对相对 / 空 / 根形相对路径全拒,底层零调用', async () => {
    touched.length = 0;
    const fs = createSealedFs(trapBase(), tree());
    // 含「相对于根的形态」与「按 cwd 会落进根的形态」
    for (const p of ['c/corpus/README.md', 'README.md', './x', '../c/corpus', '', 'out/a']) {
      expect(await reasonOf(fs.lstat(p)), `lstat ${p}`).toBe('relative_path');
      expect(await reasonOf(fs.realpath(p)), `realpath ${p}`).toBe('relative_path');
      expect(await reasonOf(fs.opendir(p)), `opendir ${p}`).toBe('relative_path');
      for (const m of ['read', 'create_excl', 'append'] as const)
        expect(await reasonOf(fs.open(p, m, 0o600)), `open ${m} ${p}`).toBe('relative_path');
      expect(await reasonOf(fs.rename(p, '/out/a')), `rename src ${p}`).toBe('relative_path');
      expect(await reasonOf(fs.rename('/out/a', p)), `rename dst ${p}`).toBe('relative_path');
      expect(await reasonOf(fs.link(p, '/out/a')), `link src ${p}`).toBe('relative_path');
      expect(await reasonOf(fs.link('/out/a', p)), `link dst ${p}`).toBe('relative_path');
      expect(await reasonOf(fs.unlink(p)), `unlink ${p}`).toBe('relative_path');
      expect(await reasonOf(fs.mkdir(p, 0o700)), `mkdir ${p}`).toBe('relative_path');
      expect(await reasonOf(fs.rmdir(p)), `rmdir ${p}`).toBe('relative_path');
      expect(await reasonOf(fs.chmod(p, 0o600)), `chmod ${p}`).toBe('relative_path');
      expect(await reasonOf(fs.fsyncDir(p)), `fsyncDir ${p}`).toBe('relative_path');
    }
    expect(touched).toEqual([]);
  });
  it('对照:绝对路径照常(根下由封存字节回答;根外委托底层)', async () => {
    const mem = new MemFs(1000);
    mem.writeFile('/out/a', 'x\n');
    const fs = createSealedFs(mem, tree());
    expect((await fs.lstat(`${ROOT}/README.md`)).kind).toBe('file');
    expect((await fs.lstat('/out/a')).kind).toBe('file');
    await fs.rename('/out/a', '/out/b');
    expect(mem.readText('/out/b')).toBe('x\n');
  });
});
