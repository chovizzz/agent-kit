import { EventEmitter } from 'node:events';
import type { FSWatcher } from 'node:fs';
import { readdirSync, rmSync, utimesSync, watch as realWatch, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createFsWatchFactory, type WatchFn } from '../../src/adapters/fs-watch.js';
import { NodeFs } from '../../src/fs/node-fs.js';
import { createWorktreeWatch } from '../../src/leakscan/worktree-watch.js';
import type { FsWatchFactory, FsWatchHandle } from '../../src/ports/capture.js';
import { sha256Hex } from '../../src/util/hash.js';
import { holds } from '../helpers/prop.js';
import { settled } from '../helpers/settled.js';
import { mkPrivate } from './cap-env.js';
import { baseFs, LeakMemFs, synth } from './env.js';
import { reasonOf } from './seal-env.js';
import { tmpRoot } from '../helpers/real-process.js';

const MARK = `kwmark${synth('worktree-watch', 12)}`;

class FakeFactory implements FsWatchFactory {
  events: string[] = [];
  opened: string[] = [];
  closed = 0;
  throwOnOpen = false;
  throwOnClose = false;
  onEvent: () => void = () => undefined;
  onError: () => void = () => undefined;
  open(root: string, onEvent: () => void, onError: () => void): FsWatchHandle {
    this.events.push('open');
    if (this.throwOnOpen) throw new Error(MARK);
    this.opened.push(root);
    this.onEvent = onEvent;
    this.onError = onError;
    return {
      close: (): void => {
        this.closed++;
        if (this.throwOnClose) throw new Error(MARK);
      },
    };
  }
}

function world(): { fs: LeakMemFs; factory: FakeFactory } {
  const fs = baseFs();
  fs.mkdirp('/repo/src');
  fs.writeFile('/repo/a.txt', 'alpha');
  fs.writeFile('/repo/src/b.ts', 'beta!');
  const factory = new FakeFactory();
  fs.hooks.listdir = (_p, _c, names) => {
    factory.events.push('enumerate');
    return names;
  };
  return { fs, factory };
}

describe('WorktreeWatch:启动前基准 + 递归监视', () => {
  it('start:先枚举基准、再开监视(顺序);基准含文件 / 目录 / 字节数与根摘要;监视只开一次', async () => {
    const { fs, factory } = world();
    const h = await createWorktreeWatch({ fs, factory }).start('/repo');
    expect(factory.opened).toEqual(['/repo']);
    const firstOpen = factory.events.indexOf('open');
    expect(firstOpen).toBeGreaterThan(0);
    expect(factory.events.slice(0, firstOpen).every((e) => e === 'enumerate')).toBe(true);
    expect(h.root).toBe('/repo');
    expect(h.baseline).toMatchObject({
      root_sha256: sha256Hex('/repo'),
      files: 2,
      dirs: 2,
      bytes: 10,
    });
    expect(h.baseline.meta_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.isFrozen(h.baseline)).toBe(true);
    expect(h.triggered()).toBe(false);
    expect(await h.unchanged()).toBe(true);
  });

  it('事件 / 监视错误 -> triggered 为真且不复位', async () => {
    const a = world();
    const ha = await createWorktreeWatch(a).start('/repo');
    a.factory.onEvent();
    expect(ha.triggered()).toBe(true);
    expect(await ha.unchanged()).toBe(true); // 内容没变:见证与前后比较是两路独立证据
    expect(ha.triggered()).toBe(true);
    const b = world();
    const hb = await createWorktreeWatch(b).start('/repo');
    b.factory.onError();
    expect(hb.triggered()).toBe(true);
  });

  it('不支持递归 / 创建时出错 -> launch_refused(启动前就拒);错误不带原值', async () => {
    const { fs, factory } = world();
    factory.throwOnOpen = true;
    const r = await settled(createWorktreeWatch({ fs, factory }).start('/repo'));
    expect(reasonOf(r)).toBe('launch_refused');
    if (!r.ok) expect(JSON.stringify({ d: r.detail, m: r.message })).not.toContain(MARK);
  });

  it('根不合格:非规范路径 -> launch_refused;文件根 / 链接根 / 不存在 -> 失败(工作树必须是真实目录)', async () => {
    const { fs, factory } = world();
    fs.symlink('/repo-link', '/repo');
    const w = createWorktreeWatch({ fs, factory });
    expect(reasonOf(await settled(w.start('repo')))).toBe('launch_refused');
    expect(reasonOf(await settled(w.start('/repo/../repo')))).toBe('launch_refused');
    expect(reasonOf(await settled(w.start('/repo/a.txt')))).toBe('unsupported_kind');
    expect(reasonOf(await settled(w.start('/repo-link')))).toBe('unsupported_kind');
    expect((await settled(w.start('/nope'))).ok).toBe(false);
    expect(factory.opened).toEqual([]);
  });

  it('B1 就绪前窗口:同长改写并恢复 mtime(监视事件尚未交付)-> unchanged() 为 false(ctime);对照:不改为 true', async () => {
    const { fs, factory } = world();
    const h = await createWorktreeWatch({ fs, factory }).start('/repo');
    const before = await fs.lstat('/repo/a.txt');
    expect(await h.unchanged()).toBe(true); // 对照:什么都没动
    fs.overwrite('/repo/a.txt', 'ALPHA');
    fs.restoreMtime('/repo/a.txt', before.mtimeNs);
    const after = await fs.lstat('/repo/a.txt');
    // 前提钉住:大小、mtime 都与改写前逐项相同,只有 ctime 前进;且监视事件还没交付
    expect([after.size, after.mtimeNs]).toEqual([before.size, before.mtimeNs]);
    expect(after.ctimeNs).not.toBe(before.ctimeNs);
    expect(h.triggered()).toBe(false);
    expect(await h.unchanged()).toBe(false);
  });

  it('B1 端口不报 ctime -> start 失败(surface_unreadable,不静默降级);监视未开', async () => {
    const { fs, factory } = world();
    const noCtime = Object.create(fs) as LeakMemFs;
    noCtime.lstat = async (p: string) => {
      const { ctimeNs: _c, ...rest } = await fs.lstat(p);
      void _c;
      return rest;
    };
    expect(
      reasonOf(await settled(createWorktreeWatch({ fs: noCtime, factory }).start('/repo'))),
    ).toBe('surface_unreadable');
    expect(factory.opened).toEqual([]);
  });

  it('B2 基准测量中端口抛出非封闭错误(带独有标记)-> launch_refused,标记不外泄;监视未开', async () => {
    const { fs, factory } = world();
    const bad = Object.create(fs) as LeakMemFs;
    bad.lstat = async () =>
      ({
        get kind(): never {
          throw new Error(MARK);
        },
      }) as never;
    const r = await settled(createWorktreeWatch({ fs: bad, factory }).start('/repo'));
    expect(reasonOf(r)).toBe('launch_refused');
    if (!r.ok) expect(JSON.stringify({ d: r.detail, m: r.message, c: r.code })).not.toContain(MARK);
    expect(factory.opened).toEqual([]);
  });

  const MUTATIONS: Array<[string, (fs: LeakMemFs) => void]> = [
    ['改写同长内容(mtime 前进)', (fs) => fs.overwrite('/repo/a.txt', 'ALPHA')],
    ['追加', (fs) => fs.append('/repo/src/b.ts', 'x')],
    ['新增文件', (fs) => fs.writeFile('/repo/new.txt', 'n')],
    ['新增被忽略的隐藏文件', (fs) => fs.writeFile('/repo/.ignored', 'n')],
    ['删除文件', (fs) => fs.remove('/repo/a.txt')],
    ['换成另一个同名对象(新 ino)', (fs) => fs.replace('/repo/a.txt', 'alpha')],
    ['改权限位', (fs) => fs.setMode('/repo/a.txt', 0o644)],
    ['新增符号链接', (fs) => fs.symlink('/repo/ln', 'a.txt')],
    ['新增空目录', (fs) => fs.mkdirp('/repo/emptydir')],
  ];
  for (const [name, mutate] of MUTATIONS)
    it(`前后比较:${name} -> unchanged() 为 false;对照:没动时为 true`, async () => {
      const { fs, factory } = world();
      const h = await createWorktreeWatch({ fs, factory }).start('/repo');
      expect(await h.unchanged()).toBe(true);
      mutate(fs);
      expect(await h.unchanged()).toBe(false);
    });

  it('属性:对任意非空的变更组合 unchanged() 恒为 false;空组合恒为 true', async () => {
    await holds(
      fc.asyncProperty(fc.subarray(MUTATIONS.map((_, i) => i)), async (picked) => {
        const { fs, factory } = world();
        const h = await createWorktreeWatch({ fs, factory }).start('/repo');
        // 同一对象上的互斥操作(replace / remove 之后 overwrite)可能抛:只应用第一批能应用的
        let applied = 0;
        for (const i of picked) {
          try {
            (MUTATIONS[i] as [string, (f: LeakMemFs) => void])[1](fs);
            applied++;
          } catch {
            /* 前一步已删掉目标 */
          }
        }
        expect(await h.unchanged()).toBe(applied === 0);
      }),
      { numRuns: 80 },
    );
  });

  it('枚举失败按「已变」(fail-closed),close 幂等且不抛', async () => {
    const { fs, factory } = world();
    const h = await createWorktreeWatch({ fs, factory }).start('/repo');
    fs.hooks.throwOn = (op, p) => (op === 'lstat' && p === '/repo' ? new Error(MARK) : undefined);
    expect(await h.unchanged()).toBe(false);
    factory.throwOnClose = true;
    h.close();
    h.close();
    expect(factory.closed).toBe(1);
  });
});

describe('fs-watch 适配器', () => {
  function fakeWatch() {
    const em = new EventEmitter() as EventEmitter & { close: () => void; closed: number };
    em.closed = 0;
    em.close = (): void => {
      em.closed++;
      throw new Error(MARK);
    };
    const calls: Array<{ root: string; opts: unknown }> = [];
    let listener: (() => void) | null = null;
    const fn = ((root: string, opts: unknown, l: () => void) => {
      calls.push({ root, opts });
      listener = l;
      return em as unknown as FSWatcher;
    }) as unknown as WatchFn;
    return { em, calls, fn, fire: () => listener?.() };
  }

  it('以 recursive: true 监视;事件 / 错误转给回调;close 吞掉底层异常', () => {
    const f = fakeWatch();
    let events = 0;
    let errors = 0;
    const h = createFsWatchFactory(f.fn).open(
      '/x',
      () => events++,
      () => errors++,
    );
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toMatchObject({ root: '/x', opts: { recursive: true } });
    f.fire();
    f.em.emit('error', new Error(MARK));
    expect([events, errors]).toEqual([1, 1]);
    expect(() => h.close()).not.toThrow();
    expect(f.em.closed).toBe(1);
  });

  it('底层同步抛(平台不支持 recursive 等)-> open 抛,不吞', () => {
    const fn = (() => {
      throw new Error(MARK);
    }) as unknown as WatchFn;
    expect(() =>
      createFsWatchFactory(fn).open(
        '/x',
        () => undefined,
        () => undefined,
      ),
    ).toThrow();
  });
});

describe('真实 fs.watch + NodeFs', () => {
  let tmp = '';
  let root = '';
  beforeAll(() => {
    tmp = tmpRoot('kwwt-');
    root = join(tmp, 'repo');
    mkPrivate(join(root, 'sub'));
    writeFileSync(join(root, 'sub', 'f.txt'), 'abcdef');
  });
  afterAll(() => {
    if (tmp !== '') rmSync(tmp, { recursive: true, force: true });
  });

  it('⑥ 子目录里「同长改写并恢复 mtime」:监视事件能看见,前后比较也看得见(ctime 用户态恢复不了)', async () => {
    const f = join(root, 'sub', 'f.txt');
    // 整秒 mtime:恢复后与原值逐纳秒相等(Date 只有毫秒精度,会让「恢复」本身引入差异)
    utimesSync(f, 1_700_000_000, 1_700_000_000);
    const h = await createWorktreeWatch({
      fs: new NodeFs(),
      factory: createFsWatchFactory(),
    }).start(root);
    try {
      // 监视流的就绪是异步的(首个监视可能漏掉紧随其后的写入):每轮重做同一「同长改写并恢复」,直到事件被看见
      await vi.waitFor(
        () => {
          writeFileSync(f, 'zzzzzz');
          utimesSync(f, 1_700_000_000, 1_700_000_000);
          expect(h.triggered()).toBe(true);
        },
        { timeout: 15_000, interval: 50 },
      );
      expect(await h.unchanged()).toBe(false);
    } finally {
      h.close();
    }
  });

  it('⑥ 监视确认就绪(同一监视已送达过事件)之后:单次写入必送达,不靠重试写入', async () => {
    const names: string[] = [];
    let events = 0;
    const wrapped = ((r: string, o: object, l: (ev: string, name: unknown) => void) =>
      (
        realWatch as unknown as (
          a: string,
          b: object,
          c: (e: string, n: unknown) => void,
        ) => ReturnType<typeof realWatch>
      )(r, o, (ev, name) => {
        names.push(String(name));
        l(ev, name);
      })) as unknown as WatchFn;
    const handle = createFsWatchFactory(wrapped).open(
      root,
      () => events++,
      () => undefined,
    );
    try {
      let i = 0;
      // 就绪判定:只有就绪探针文件的事件到达才算(探针重试只用于「等就绪」)
      await vi.waitFor(
        () => {
          writeFileSync(join(root, `ready-${i++}.txt`), 'r');
          expect(names.some((n) => n.includes('ready-'))).toBe(true);
        },
        { timeout: 15_000, interval: 50 },
      );
      const seen = events;
      writeFileSync(join(root, 'single.txt'), 's'); // 就绪之后只写这一次
      await vi.waitFor(() => expect(names.some((n) => n.endsWith('single.txt'))).toBe(true), {
        timeout: 5_000,
        interval: 20,
      });
      expect(events).toBeGreaterThan(seen);
    } finally {
      handle.close();
      for (const n of readdirSync(root))
        if (n === 'single.txt' || n.startsWith('ready-')) rmSync(join(root, n), { force: true });
    }
  });

  it('⑥ 新增文件:监视事件触发,且前后比较也发现', async () => {
    const h = await createWorktreeWatch({
      fs: new NodeFs(),
      factory: createFsWatchFactory(),
    }).start(root);
    try {
      await vi.waitFor(
        () => {
          writeFileSync(join(root, 'added.txt'), 'x');
          expect(h.triggered()).toBe(true);
        },
        { timeout: 15_000, interval: 50 },
      );
      expect(await h.unchanged()).toBe(false);
    } finally {
      h.close();
      rmSync(join(root, 'added.txt'), { force: true });
    }
  });
});
