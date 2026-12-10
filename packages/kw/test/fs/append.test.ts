import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeFs } from '../../src/fs/node-fs.js';
import type { FsPort } from '../../src/ports/fs.js';
import { FsNotFoundError } from '../../src/ports/fs.js';
import { MemFs } from '../helpers/mem-fs.js';

/** 1b 新增的 FsPort 能力(append 打开 + ftruncate)的契约套件:NodeFs 与 MemFs 同一份(LSP)。 */
let root = '';
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'kw-append-')));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

async function suite(fs: FsPort, dir: string, text: (p: string) => string): Promise<void> {
  const f = `${dir}/led.jsonl`;
  // append 不创建:不存在 -> FsNotFoundError
  await expect(fs.open(f, 'append')).rejects.toBeInstanceOf(FsNotFoundError);
  const c = await fs.open(f, 'create_excl', 0o600);
  await fs.write(c, enc('a\n'));
  await fs.close(c);
  const a = await fs.open(f, 'append');
  await fs.write(a, enc('b\n'));
  await fs.fsync(a);
  await fs.close(a);
  expect(text(f)).toBe('a\nb\n');
  // ftruncate 截去尾部,之后继续追加落在新末尾
  const t = await fs.open(f, 'append');
  await fs.ftruncate(t, 2);
  await fs.write(t, enc('c\n'));
  await fs.close(t);
  expect(text(f)).toBe('a\nc\n');
}

describe('FsPort append / ftruncate', () => {
  it('NodeFs', async () => {
    await suite(new NodeFs(), root, (p) => readFileSync(p, 'utf8'));
  });
  it('MemFs', async () => {
    const mem = new MemFs();
    mem.mkdirp('/d');
    await suite(mem, '/d', (p) => mem.readText(p));
  });
  it('NodeFs:append 不跟随符号链接', async () => {
    writeFileSync(join(root, 'real'), 'x');
    symlinkSync(join(root, 'real'), join(root, 'lnk'));
    await expect(new NodeFs().open(join(root, 'lnk'), 'append')).rejects.toThrow();
    expect(readFileSync(join(root, 'real'), 'utf8')).toBe('x');
  });
  it('MemFs:append 不跟随符号链接', async () => {
    const mem = new MemFs();
    mem.writeFile('/d/real', 'x');
    mem.symlink('/d/real', '/d/lnk');
    await expect(mem.open('/d/lnk', 'append')).rejects.toThrow();
  });
});
