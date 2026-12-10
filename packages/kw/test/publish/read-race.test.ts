import { describe, expect, it } from 'vitest';
import { readSmallFile } from '../../src/fs/util.js';
import { acquireOwnedLock } from '../../src/lock/owned-lock.js';
import { isKwError } from '../../src/ports/errors.js';
import type { FsPort } from '../../src/ports/fs.js';
import { layout } from '../../src/publish/layout.js';
import { pointerBytes } from '../../src/publish/journal.js';
import { readPointer } from '../../src/publish/state.js';
import type { Pointer } from '../../src/publish/types.js';
import { MemFs } from '../helpers/mem-fs.js';

// KW1h Seg4:无锁读取与「rename 覆盖 current」的交错(T6.3 真进程偶发 E_STORE_CORRUPT 的根因)。
// 读者 lstat 到旧 inode、open 时 current 已被换成新 inode -> identity_changed;这是合法的并发,不是损坏。
const ROOT = '/s';
const sha = (c: string): string => c.repeat(64);
const ptr = (seq: number, c: string): Pointer => ({
  v: 1,
  release_id: `r${seq}`,
  generation: seq,
  revision: 0,
  release_sha256: sha(c),
  commit_seq: seq,
});

type Setup = { mem: MemFs; fs: FsPort; swaps: () => number };

/** 包装 MemFs:对 `current` 的前 `times` 次 open(read),先把一份新指针 rename 覆盖上去(落在 lstat 与 open 之间)。 */
function racing(times: number, mode: 'rename' | 'unlink' = 'rename'): Setup {
  const mem = new MemFs();
  const l = layout(ROOT);
  mem.mkdirp(ROOT);
  mem.writeFile(l.current, new TextDecoder().decode(pointerBytes(ptr(1, 'a'))));
  let n = 0;
  const fs = Object.create(mem) as FsPort;
  (fs as { open: FsPort['open'] }).open = async (p, m, perm) => {
    if (p === l.current && m === 'read' && n < times) {
      n++;
      if (mode === 'rename') {
        mem.writeFile(
          `${ROOT}/current.tmp-x${n}`,
          new TextDecoder().decode(pointerBytes(ptr(1 + n, 'b'))),
        );
        await mem.rename(`${ROOT}/current.tmp-x${n}`, l.current);
      } else {
        await mem.unlink(l.current);
      }
    }
    return mem.open(p, m, perm);
  };
  return { mem, fs, swaps: () => n };
}

describe('无锁读取与 rename 覆盖的交错(KW1h Seg4)', () => {
  it('readSmallFile:lstat 与 open 之间文件被换 -> 重试后读到新内容,而不是抛 identity_changed', async () => {
    const s = racing(1);
    const b = await readSmallFile(s.fs, layout(ROOT).current);
    expect(s.swaps()).toBe(1);
    expect(b).not.toBeNull();
    expect(JSON.parse(new TextDecoder().decode(b as Uint8Array))).toMatchObject({ commit_seq: 2 });
  });

  it('readPointer:同一交错下返回新指针,不抛 E_STORE_CORRUPT(pointer_not_regular)', async () => {
    const s = racing(2);
    const p = await readPointer(s.fs, layout(ROOT));
    expect(p).toMatchObject({ commit_seq: 3, release_id: 'r3' });
  });

  it('文件在 lstat 之后被删除(open 时不存在)-> 重试,第二轮 lstat 报不存在 -> null', async () => {
    const s = racing(1, 'unlink');
    expect(await readPointer(s.fs, layout(ROOT))).toBeNull();
  });

  it('持续翻转(每次 open 都被换)-> 有界重试后仍以 E_STORE_CORRUPT 失败,不无限循环', async () => {
    const s = racing(1000);
    await expect(readPointer(s.fs, layout(ROOT))).rejects.toSatisfy((e: unknown) =>
      isKwError(e, 'E_STORE_CORRUPT'),
    );
    expect(s.swaps()).toBeLessThan(50);
  });

  it('非常规文件(目录)仍立即失败,不重试:读取闸未被放宽', async () => {
    const mem = new MemFs();
    const l = layout(ROOT);
    await mem.mkdir('/s', 0o700);
    await mem.mkdir(l.current, 0o700);
    await expect(readPointer(mem, l)).rejects.toSatisfy((e: unknown) =>
      isKwError(e, 'E_STORE_CORRUPT'),
    );
  });
});

describe('锁文件读取与对方 release / 重新加锁的交错(readOwner 经 readSmallFile)', () => {
  it('持锁者在 lstat 与 open 之间解锁 -> 重试后读到「无锁」,本方取得锁,而不是 E_LOCK_UNCLASSIFIED', async () => {
    const mem = new MemFs();
    mem.mkdirp(ROOT);
    const lock = `${ROOT}/.lock`;
    mem.writeFile(lock, JSON.stringify({ pid: 4242, host: 'h', nonce: 'other', ts: 'x' }));
    let n = 0;
    const fs = Object.create(mem) as FsPort;
    (fs as { open: FsPort['open'] }).open = async (p, m, perm) => {
      if (p === lock && m === 'read' && n++ === 0) await mem.unlink(lock);
      return mem.open(p, m, perm);
    };
    let now = 0;
    const h = await acquireOwnedLock({
      fs,
      clock: { now: () => new Date(now) },
      path: lock,
      host: 'h',
      pid: 1,
      timeoutMs: 1000,
      isPidAlive: () => true,
      sleep: async (ms) => {
        now += ms;
      },
      newNonce: () => `n${++now}`,
    });
    expect(h.nonce).toMatch(/^n/);
    expect(n).toBeGreaterThan(0);
  });
});
