import { mkdtempSync, openSync, closeSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readSmallFile } from '../../src/fs/util.js';
import { NodeFs } from '../../src/fs/node-fs.js';
import type { FsPort, StatLite } from '../../src/ports/fs.js';
import { readControlledOutsideRoot } from '../../src/realcorpus/locations.js';
import { utf8 } from '../../src/util/hash.js';
import { MemFs } from '../helpers/mem-fs.js';
import { makeFifoForTest } from '../helpers/real-process.js';

/**
 * KW5 S5.3 前置 c(CONTRACT §19.15 第 5 条):受控读取不阻塞,遇 FIFO 等非普通文件立即拒。
 * `NodeFs.open('read')` 自带 O_NONBLOCK,只读打开无写端的 FIFO 立即成功,拒绝发生在 open 之后的 fstat 类型检查。
 */
const P = '/ctl/f.json';
const ROOT = '/root';

/** lstat 谎报「普通文件」(身份与真实对象一致):模拟 lstat 判型之后路径上已是别的对象。 */
function lyingLstat(inner: FsPort, target: string, log: string[]): FsPort {
  return new Proxy(inner, {
    get(t, k, r) {
      const v = Reflect.get(t, k, r) as unknown;
      if (typeof v !== 'function') return v;
      return async (...a: unknown[]) => {
        log.push(String(k));
        const out = await (v as (...x: unknown[]) => Promise<unknown>).apply(t, a);
        if (k === 'lstat' && a[0] === target) return { ...(out as StatLite), kind: 'file' };
        return out;
      };
    },
  });
}
/** lstat 返回真实的「普通文件」之后,把路径换成 FIFO(真实的竞态窗口)。 */
function swapAfterLstat(mem: MemFs, target: string, log: string[]): FsPort {
  let armed = true;
  return new Proxy(mem as FsPort, {
    get(t, k, r) {
      const v = Reflect.get(t, k, r) as unknown;
      if (typeof v !== 'function') return v;
      return async (...a: unknown[]) => {
        log.push(String(k));
        const out = await (v as (...x: unknown[]) => Promise<unknown>).apply(t, a);
        if (k === 'lstat' && armed && a[0] === target) {
          armed = false;
          mem.removeTree(target);
          mem.mkfifo(target);
        }
        return out;
      };
    },
  });
}
function memWorld(): MemFs {
  const mem = new MemFs(1000);
  mem.mkdirp(ROOT, 0o755);
  mem.mkdirp('/ctl', 0o700);
  mem.writeFile(P, utf8('{"a":1}'));
  return mem;
}

describe('MemFs:lstat 之后路径变成 FIFO', () => {
  it('readSmallFile:lstat 谎报普通文件 -> fstat 判型即拒(not_regular),零 read,fd 已关闭', async () => {
    const mem = memWorld();
    mem.removeTree(P);
    mem.mkfifo(P);
    const log: string[] = [];
    const fs = lyingLstat(mem, P, log);
    await expect(readSmallFile(fs, P, 100)).rejects.toThrow('not_regular');
    expect(log.filter((x) => x === 'read')).toEqual([]);
    expect(mem.openHandleCount()).toBe(0);
  });
  it('readSmallFile:lstat 返回真实的普通文件之后被换成 FIFO -> 拒,零 read,fd 已关闭', async () => {
    const mem = memWorld();
    const log: string[] = [];
    await expect(readSmallFile(swapAfterLstat(mem, P, log), P, 100)).rejects.toThrow('not_regular');
    expect(log.filter((x) => x === 'read')).toEqual([]);
    expect(mem.openHandleCount()).toBe(0);
  });
  it('受控读取:lstat 谎报普通文件 -> unreadable;类型检查先于 realpath 复核与 read;fd 已关闭', async () => {
    const mem = memWorld();
    mem.removeTree(P);
    mem.mkfifo(P);
    const log: string[] = [];
    const r = await readControlledOutsideRoot(lyingLstat(mem, P, log), ROOT, [
      { role: 'f', path: P, maxBytes: 100 },
    ]);
    expect(r.get('f')).toEqual({ ok: false, why: 'unreadable' });
    // 位置检查阶段 1 次 realpath;打开之后若没有先判类型,复核还会再做 2 次(M-S53-KIND-BEFORE-READ)
    expect(log.filter((x) => x === 'realpath')).toHaveLength(1);
    expect(log.filter((x) => x === 'read')).toEqual([]);
    expect(mem.openHandleCount()).toBe(0);
  });
  it('受控读取:lstat 返回真实的普通文件之后被换成 FIFO -> unreadable,零 read,fd 已关闭', async () => {
    const mem = memWorld();
    const log: string[] = [];
    const r = await readControlledOutsideRoot(swapAfterLstat(mem, P, log), ROOT, [
      { role: 'f', path: P, maxBytes: 100 },
    ]);
    expect(r.get('f')).toEqual({ ok: false, why: 'unreadable' });
    expect(log.filter((x) => x === 'read')).toEqual([]);
    expect(mem.openHandleCount()).toBe(0);
  });
  it('对照:普通文件正常读到字节', async () => {
    const mem = memWorld();
    const r = await readControlledOutsideRoot(mem, ROOT, [{ role: 'f', path: P, maxBytes: 100 }]);
    const got = r.get('f');
    expect(got?.ok === true && new TextDecoder().decode(got.bytes)).toBe('{"a":1}');
    expect(new TextDecoder().decode((await readSmallFile(mem, P, 100)) as Uint8Array)).toBe(
      '{"a":1}',
    );
  });
});

describe('NodeFs:真 FIFO 上 open(read) 不阻塞(M-S53-READ-NONBLOCK)', () => {
  let dir = '';
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'kw-fifo-')));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  /** 限时竞速;超时则开一个读写端放走可能被卡住的 open,避免进程悬挂。 */
  async function within<T>(p: Promise<T>, fifo: string, ms = 2000): Promise<T | 'TIMEOUT'> {
    let timer: NodeJS.Timeout | undefined;
    const t = new Promise<'TIMEOUT'>((res) => {
      timer = setTimeout(() => res('TIMEOUT'), ms);
    });
    const r = await Promise.race([p, t]);
    clearTimeout(timer);
    if (r === 'TIMEOUT') {
      try {
        closeSync(openSync(fifo, 'r+'));
      } catch {
        /* 尽力放行 */
      }
    }
    return r;
  }
  it('无写端的 FIFO:open 限时返回 fd,fstat 判为 fifo,随后关闭', async () => {
    const fifo = join(dir, 'pipe');
    await makeFifoForTest(fifo);
    const fs = new NodeFs();
    const fd = await within(fs.open(fifo, 'read'), fifo);
    expect(fd).not.toBe('TIMEOUT');
    expect((await fs.fstat(fd as number)).kind).toBe('fifo');
    await fs.close(fd as number);
  });
  it('lstat 谎报普通文件、对象实为 FIFO:readSmallFile 与受控读取都限时拒绝(不卡住)', async () => {
    const fifo = join(dir, 'pipe');
    await makeFifoForTest(fifo);
    const fs = new NodeFs();
    const log: string[] = [];
    const lying = lyingLstat(fs, fifo, log);
    const a = await within(
      readSmallFile(lying, fifo, 100).then(
        () => 'READ_OK',
        (e: Error) => e.message,
      ),
      fifo,
    );
    expect(a).toBe('not_regular');
    const b = await within(
      readControlledOutsideRoot(lying, join(dir, 'nowhere-root'), [
        { role: 'f', path: fifo, maxBytes: 100 },
      ]),
      fifo,
    );
    expect(b).not.toBe('TIMEOUT');
    expect((b as Awaited<ReturnType<typeof readControlledOutsideRoot>>).get('f')).toEqual({
      ok: false,
      why: 'unreadable',
    });
    expect(log.filter((x) => x === 'read')).toEqual([]);
  });
  it('对照:普通文件经同一路径正常读取', async () => {
    const f = join(dir, 'plain.json');
    writeFileSync(f, '{"ok":true}');
    const fs = new NodeFs();
    const bytes = await readSmallFile(fs, f, 100);
    expect(new TextDecoder().decode(bytes as Uint8Array)).toBe('{"ok":true}');
  });
});
