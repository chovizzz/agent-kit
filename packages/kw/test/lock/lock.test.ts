import { describe, expect, it } from 'vitest';
import { KwError } from '../../src/ports/errors.js';
import type { Clock } from '../../src/ports/fs.js';
import { acquireOwnedLock } from '../../src/lock/owned-lock.js';
import type { OwnedLockOptions } from '../../src/lock/owned-lock.js';
import { MemFs } from '../helpers/mem-fs.js';

function env(): {
  mem: MemFs;
  tick: (ms: number) => void;
  clock: Clock;
  mk: (o: Partial<OwnedLockOptions> & { pid: number }) => OwnedLockOptions;
} {
  const mem = new MemFs();
  mem.mkdirp('/s');
  let t = Date.parse('2026-06-01T00:00:00Z');
  const clock: Clock = { now: () => new Date(t) };
  let n = 0;
  return {
    mem,
    tick: (ms) => {
      t += ms;
    },
    clock,
    mk: (o) => ({
      fs: mem,
      clock,
      path: '/s/.lock',
      host: 'h1',
      timeoutMs: 100,
      isPidAlive: () => true,
      sleep: async (ms) => {
        t += ms;
      },
      newNonce: () => `n${++n}`,
      ...o,
    }),
  };
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof KwError) return e.code;
    throw e;
  }
  return 'NO_ERROR';
}
/** 同 codeOf,但非 KwError 也折成可断言的字符串(回收误走别处路径时抛的 fs 错误要落成断言失败)。 */
async function outcomeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof KwError) return e.code;
    return `THREW:${e instanceof Error ? e.name : typeof e}`;
  }
  return 'NO_ERROR';
}

describe('OwnedLock(§0)', () => {
  it('owner 内容随锁文件原子出现;持有者复核通过;释放后可再取', async () => {
    const e = env();
    const h = await acquireOwnedLock(e.mk({ pid: 10 }));
    const owner = JSON.parse(e.mem.readText('/s/.lock')) as { pid: number; nonce: string };
    expect(owner.pid).toBe(10);
    expect(owner.nonce).toBe(h.nonce);
    await h.assertHeld();
    await h.release();
    expect(e.mem.exists('/s/.lock')).toBe(false);
    const h2 = await acquireOwnedLock(e.mk({ pid: 11 }));
    await h2.release();
  });
  it('活持有者无论多久都不被偷:等待超时即失败', async () => {
    const e = env();
    await acquireOwnedLock(e.mk({ pid: 10 }));
    e.tick(10 * 60 * 60 * 1000); // 十小时
    expect(await codeOf(acquireOwnedLock(e.mk({ pid: 11, isPidAlive: () => true })))).toBe(
      'E_LOCK_TIMEOUT',
    );
    expect((JSON.parse(e.mem.readText('/s/.lock')) as { pid: number }).pid).toBe(10);
  });
  it('持有者已死(同主机 pid 不存在)才回收', async () => {
    const e = env();
    await acquireOwnedLock(e.mk({ pid: 10 }));
    const h = await acquireOwnedLock(e.mk({ pid: 11, isPidAlive: (p) => p !== 10 }));
    expect((JSON.parse(e.mem.readText('/s/.lock')) as { pid: number }).pid).toBe(11);
    await h.release();
  });
  it('不同主机的持有者即使 pid 不存在也不回收', async () => {
    const e = env();
    await acquireOwnedLock(e.mk({ pid: 10, host: 'other' }));
    expect(await codeOf(acquireOwnedLock(e.mk({ pid: 11, isPidAlive: () => false })))).toBe(
      'E_LOCK_TIMEOUT',
    );
  });
  it('无法解析 owner(旧崩溃遗留 / 人工损坏)-> E_LOCK_UNCLASSIFIED,不回收', async () => {
    const e = env();
    e.mem.writeFile('/s/.lock', 'garbage', 0o600);
    expect(await codeOf(acquireOwnedLock(e.mk({ pid: 11 })))).toBe('E_LOCK_UNCLASSIFIED');
    expect(e.mem.readText('/s/.lock')).toBe('garbage');
  });
  // MUTATION-ANCHOR(测试侧): M-LOCK-NONCE-GRAMMAR
  it.each([['../../x'], ['a/b'], ['a.b'], [''], ['x'.repeat(65)]])(
    '陈旧锁的 nonce 不合文法 %j -> E_LOCK_UNCLASSIFIED,不回收、不在别处建删文件',
    async (nonce) => {
      const e = env();
      const body = JSON.stringify({ host: 'h1', nonce, pid: 9, ts: '2026-06-01T00:00:00.000Z' });
      e.mem.writeFile('/s/.lock', body, 0o600);
      const dead = (): boolean => false;
      expect(await outcomeOf(acquireOwnedLock(e.mk({ pid: 11, isPidAlive: dead })))).toBe(
        'E_LOCK_UNCLASSIFIED',
      );
      expect(e.mem.readText('/s/.lock')).toBe(body);
      expect(e.mem.list('/s')).toEqual(['.lock']);
    },
  );
  it('陈旧锁的 nonce 合文法(字母数字、_、-,64 个以内)-> 照常回收', async () => {
    const e = env();
    const nonce = `A_b-9${'z'.repeat(59)}`;
    e.mem.writeFile(
      '/s/.lock',
      JSON.stringify({ host: 'h1', nonce, pid: 9, ts: '2026-06-01T00:00:00.000Z' }),
      0o600,
    );
    const h = await acquireOwnedLock(e.mk({ pid: 11, isPidAlive: (p) => p !== 9 }));
    expect((JSON.parse(e.mem.readText('/s/.lock')) as { nonce: string }).nonce).toBe(h.nonce);
    expect(e.mem.list('/s')).toEqual(['.lock']);
  });
  it('屏障:两个回收者读到同一陈旧锁 A,其一回收并由继任者持新锁 B,另一个因 nonce 不符放弃', async () => {
    const e = env();
    await acquireOwnedLock(e.mk({ pid: 10 })); // A,持有者将被判死
    const dead = (p: number): boolean => p !== 10;
    let releaseX: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      releaseX = r;
    });
    let xRead = false;
    // X:读到陈旧锁 A 后停在屏障上
    const x = acquireOwnedLock(
      e.mk({
        pid: 20,
        isPidAlive: dead,
        timeoutMs: 1000,
        onStaleRead: async () => {
          xRead = true;
          await gate;
        },
      }),
    );
    while (!xRead) await new Promise((r) => setTimeout(r, 1));
    // Y:回收 A 并取得新锁 B(继任者)
    const y = await acquireOwnedLock(e.mk({ pid: 30, isPidAlive: dead }));
    const nonceB = y.nonce;
    releaseX();
    // X 继续:持互斥后重读,nonce 已是 B != A -> 放弃回收;B 的持有者活着 -> X 最终超时
    expect(await codeOf(x)).toBe('E_LOCK_TIMEOUT');
    expect((JSON.parse(e.mem.readText('/s/.lock')) as { nonce: string }).nonce).toBe(nonceB);
  });
  it('持有者复核:锁被换走后 assertHeld -> E_LOCK_LOST', async () => {
    const e = env();
    const h = await acquireOwnedLock(e.mk({ pid: 10 }));
    e.mem.removeTree('/s/.lock');
    e.mem.writeFile(
      '/s/.lock',
      JSON.stringify({ pid: 99, host: 'h1', nonce: 'other', ts: 'x' }),
      0o600,
    );
    expect(await codeOf(h.assertHeld())).toBe('E_LOCK_LOST');
  });
});

describe('写锁临时文件失败', () => {
  // MUTATION-ANCHOR(测试侧): M-LOCK-TMP-CLEANUP
  it.each(['write', 'fsync'])('%s 失败:抛原错误,锁未取得,不留临时文件;再取照常', async (op) => {
    const e = env();
    let armed = true;
    const fs = new Proxy(e.mem, {
      get(t, k) {
        const v = Reflect.get(t, k) as unknown;
        if (typeof v !== 'function') return v;
        return (...a: unknown[]) => {
          if (armed && k === op) {
            armed = false;
            return Promise.reject(new Error('injected'));
          }
          return (v as (...x: unknown[]) => unknown).apply(t, a);
        };
      },
    });
    await expect(acquireOwnedLock(e.mk({ pid: 10, fs }))).rejects.toThrow('injected');
    expect(e.mem.list('/s')).toEqual([]);
    const h = await acquireOwnedLock(e.mk({ pid: 11 }));
    expect(e.mem.list('/s')).toEqual(['.lock']);
    await h.release();
  });
  it('临时文件名已被占用(create_excl 失败):抛错,不删那个不是自己建的文件', async () => {
    const e = env();
    e.mem.writeFile('/s/.lock.tmp-n1', 'other');
    await expect(acquireOwnedLock(e.mk({ pid: 10 }))).rejects.toThrow();
    // 先断言文件还在:被删时红在断言上,而不是读取抛错
    expect(e.mem.exists('/s/.lock.tmp-n1')).toBe(true);
    expect(e.mem.readText('/s/.lock.tmp-n1')).toBe('other');
    expect(e.mem.exists('/s/.lock')).toBe(false);
  });
});

describe('回收目录被占用时不空转', () => {
  it('陈旧锁 + 已有 .reclaim 目录:受总超时约束,抛 E_LOCK_TIMEOUT', async () => {
    const e = env();
    e.mem.writeFile(
      '/s/.lock',
      JSON.stringify({ host: 'h1', nonce: 'dead', pid: 9, ts: '2026-06-01T00:00:00.000Z' }),
      0o600,
    );
    e.mem.mkdirp('/s/.lock.reclaim', 0o700);
    const r = await codeOf(
      acquireOwnedLock(e.mk({ pid: 1, isPidAlive: () => false, timeoutMs: 100 })),
    );
    expect(r).toBe('E_LOCK_TIMEOUT');
  });
});
