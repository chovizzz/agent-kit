import {
  mkdirSync,
  linkSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeFs } from '../../src/fs/node-fs.js';
import { KwError } from '../../src/ports/errors.js';
import { FsNotFoundError } from '../../src/ports/fs.js';

let root = '';
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'kw-nodefs-')));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof KwError) return e.code;
    throw e;
  }
  return 'NO_ERROR';
}

describe('NodeFs.opendir:枚举绑定到已核对身份的目录(§3.3)', () => {
  it('正向控制:未被换的目录正常枚举', async () => {
    mkdirSync(join(root, 'd'));
    writeFileSync(join(root, 'd', 'a.md'), 'x');
    const fs = new NodeFs();
    const h = await fs.opendir(join(root, 'd'));
    expect((await h.readdir()).map((e) => e.name)).toEqual(['a.md']);
    await h.close();
  });
  it('opendir 之后路径被换成指向别处的符号链接 -> readdir 抛 E_RACE,不返回外部目录的条目', async () => {
    mkdirSync(join(root, 'd'));
    writeFileSync(join(root, 'd', 'a.md'), 'x');
    mkdirSync(join(root, 'evil'));
    writeFileSync(join(root, 'evil', 'secret.md'), 'y');
    const fs = new NodeFs();
    const h = await fs.opendir(join(root, 'd'));
    renameSync(join(root, 'd'), join(root, 'd.orig'));
    symlinkSync(join(root, 'evil'), join(root, 'd'));
    expect(await codeOf(h.readdir())).toBe('E_RACE');
    await h.close();
  });
  it('opendir 之后路径被换成另一个真实目录(身份变了)-> E_RACE', async () => {
    mkdirSync(join(root, 'd'));
    const fs = new NodeFs();
    const h = await fs.opendir(join(root, 'd'));
    renameSync(join(root, 'd'), join(root, 'd.orig'));
    mkdirSync(join(root, 'd'));
    writeFileSync(join(root, 'd', 'planted.md'), 'z');
    expect(await codeOf(h.readdir())).toBe('E_RACE');
    await h.close();
  });
  it('路径末级本身是符号链接 -> opendir 拒绝(O_NOFOLLOW)', async () => {
    mkdirSync(join(root, 'real'));
    symlinkSync(join(root, 'real'), join(root, 'ln'));
    const fs = new NodeFs();
    await expect(fs.opendir(join(root, 'ln'))).rejects.toMatchObject({
      code: expect.stringMatching(/^(ELOOP|ENOTDIR)$/),
    });
  });
});

describe('NodeFs.lstat / fstat:报告 nlink(硬链接口径依赖它)', () => {
  it('真文件 nlink === 1;再 link 一次后两个名字都是 2', async () => {
    const a = join(root, 'a.md');
    const b = join(root, 'b.md');
    writeFileSync(a, 'x');
    const fs = new NodeFs();
    expect((await fs.lstat(a)).nlink).toBe(1);
    linkSync(a, b);
    expect((await fs.lstat(a)).nlink).toBe(2);
    expect((await fs.lstat(b)).nlink).toBe(2);
    const fd = await fs.open(a, 'read');
    try {
      expect((await fs.fstat(fd)).nlink).toBe(2);
    } finally {
      await fs.close(fd);
    }
  });
});

describe('NodeFs.lstat:祖先不是目录', () => {
  it('普通文件之下的路径 -> FsNotFoundError(ENOTDIR 与 ENOENT 同一语义)', async () => {
    writeFileSync(join(root, 'afile'), 'x');
    await expect(new NodeFs().lstat(join(root, 'afile', 'child'))).rejects.toBeInstanceOf(
      FsNotFoundError,
    );
  });
});

describe('NodeFs.fsyncDir:O_NOFOLLOW 且错误映射', () => {
  it('正向控制:真实目录可 fsync', async () => {
    mkdirSync(join(root, 'd'));
    await expect(new NodeFs().fsyncDir(join(root, 'd'))).resolves.toBeUndefined();
  });
  it('符号链接目录 -> 拒绝(不跟随)', async () => {
    mkdirSync(join(root, 'real'));
    symlinkSync(join(root, 'real'), join(root, 'ln'));
    await expect(new NodeFs().fsyncDir(join(root, 'ln'))).rejects.toMatchObject({
      code: expect.stringMatching(/^(ELOOP|ENOTDIR)$/),
    });
  });
  it('不存在 -> FsNotFoundError(与其他操作同一错误语义)', async () => {
    await expect(new NodeFs().fsyncDir(join(root, 'nope'))).rejects.toBeInstanceOf(FsNotFoundError);
  });
});
