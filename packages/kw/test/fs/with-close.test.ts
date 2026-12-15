import { describe, expect, it } from 'vitest';
import { readSmallFile, withClose, writeNewFile } from '../../src/fs/util.js';
import type { FsPort } from '../../src/ports/fs.js';
import { MemFs } from '../helpers/mem-fs.js';

/** 包一层:`close` 恒失败并计数;其余方法按 `override` 覆盖。 */
function withFailingClose(
  mem: MemFs,
  closeErr: Error,
  override: Partial<Record<string, (...a: unknown[]) => unknown>> = {},
): { fs: FsPort; closes: () => number } {
  let closes = 0;
  const fs: FsPort = new Proxy(mem, {
    get(t, k, r) {
      if (k === 'close')
        return () => {
          closes++;
          return Promise.reject(closeErr);
        };
      const o = typeof k === 'string' ? override[k] : undefined;
      if (o !== undefined) return o;
      const v = Reflect.get(t, k, r) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
  return { fs, closes: () => closes };
}

describe('withClose:在途错误优先', () => {
  it('body 失败 + close 也失败 -> 抛出的是原始错误对象,close 恰调用一次', async () => {
    const orig = new Error('orig');
    let closes = 0;
    const e = await withClose(
      () => Promise.reject(orig),
      () => {
        closes++;
        return Promise.reject(new Error('close-boom'));
      },
    ).then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toBe(orig);
    expect(closes).toBe(1);
  });
  it('body 成功 + close 失败 -> 抛出 close 的错误(无在途错误才抛清理错误)', async () => {
    const boom = new Error('close-boom');
    const e = await withClose(
      () => Promise.resolve(1),
      () => Promise.reject(boom),
    ).then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toBe(boom);
  });
});

describe('writeNewFile / readSmallFile:close 失败不替换在途错误', () => {
  it('writeNewFile:write 失败 + close 失败 -> 原始 write 错误;close 恰一次', async () => {
    const mem = new MemFs();
    mem.mkdirp('/d');
    const writeErr = new Error('write-boom');
    const { fs, closes } = withFailingClose(mem, new Error('close-boom'), {
      write: () => Promise.reject(writeErr),
    });
    const e = await writeNewFile(fs, '/d/f', new Uint8Array([1])).then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toBe(writeErr);
    expect(closes()).toBe(1);
  });
  it('readSmallFile:read 失败 + close 失败 -> 原始 read 错误;close 恰一次', async () => {
    const mem = new MemFs();
    mem.writeFile('/d/f', 'abc');
    const readErr = new Error('read-boom');
    const { fs, closes } = withFailingClose(mem, new Error('close-boom'), {
      read: () => Promise.reject(readErr),
    });
    const e = await readSmallFile(fs, '/d/f').then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toBe(readErr);
    expect(closes()).toBe(1);
  });
  it('readSmallFile:read 成功 + close 失败 -> 抛 close 的错误', async () => {
    const mem = new MemFs();
    mem.writeFile('/d/f', 'abc');
    const boom = new Error('close-boom');
    const { fs } = withFailingClose(mem, boom);
    const e = await readSmallFile(fs, '/d/f').then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toBe(boom);
  });
});
