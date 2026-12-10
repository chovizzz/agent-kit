import { describe, expect, it } from 'vitest';
import { RecordingFs } from '../../src/fs/recording-fs.js';
import { createLocalPointerStore } from '../../src/publish/store.js';
import type { Pointer, VerifiedRelease } from '../../src/publish/types.js';
import { STORE, currentText, journalRows, makePubEnv } from '../helpers/pub-env.js';

/** 直接对 compareAndSet 做确定性交错(T6.3 的 CAS 见证放在 PointerStore 层,不经 publish 的重读重试)。 */
async function setup() {
  const e = makePubEnv();
  const p = e.proc();
  for (const [g, r] of [[7, 0]] as const) await p.pub.publish(await e.req(g, r));
  // g8 / g9 的版本目录(已落盘的完整版本),但都未提交
  for (const g of [8, 9, 6]) {
    const rq = await e.req(g, 0);
    const pub2 = e.proc({
      store: {
        read: async () => null,
        highWaterMark: async () => null,
        compareAndSet: async () => ({ ok: false, actual: null }),
      },
    });
    await pub2.pub.publish(rq); // 以永远条件失败的存储走到 CAS_EXHAUSTED:版本目录已写好
  }
  const store = createLocalPointerStore(p.deps);
  const ptr = async (
    g: number,
  ): Promise<{ next: Omit<Pointer, 'commit_seq'>; proof: VerifiedRelease }> => {
    const rel = JSON.parse(e.mem.readText(`${STORE}/releases/r-g${g}-v0/RELEASE.json`)) as {
      release_sha256: string;
    };
    const next = {
      v: 1 as const,
      release_id: `r-g${g}-v0`,
      generation: g,
      revision: 0,
      release_sha256: rel.release_sha256,
    };
    return {
      next,
      proof: {
        release_id: next.release_id,
        release_sha256: next.release_sha256,
      } as unknown as VerifiedRelease,
    };
  };
  return { e, store, ptr };
}

describe('LocalPointerStore.compareAndSet', () => {
  it('T6.3 CAS 见证:g8、g9 都读到 current=g7;g8 先提交;g9 用旧 expect 提交 -> 条件失败,current 仍为 g8、字节不动', async () => {
    const { e, store, ptr } = await setup();
    const cur = (await store.read()) as Pointer;
    const g8 = await ptr(8);
    const g9 = await ptr(9);
    expect(
      await store.compareAndSet(
        { commit_seq: cur.commit_seq },
        { ...g8.next, commit_seq: cur.commit_seq + 1 },
        g8.proof,
      ),
    ).toEqual({ ok: true });
    const bytes = currentText(e.mem);
    const r = await store.compareAndSet(
      { commit_seq: cur.commit_seq },
      { ...g9.next, commit_seq: cur.commit_seq + 1 },
      g9.proof,
    );
    expect(r).toMatchObject({ ok: false, actual: { release_id: 'r-g8-v0' } });
    expect(currentText(e.mem)).toBe(bytes);
  });

  it('T6.3 高水位见证(与 CAS 独立):g9 先提交,g8 带正确 expect 后到 -> E_STALE_REJECTED,current 不动', async () => {
    const { e, store, ptr } = await setup();
    const cur = (await store.read()) as Pointer;
    const g9 = await ptr(9);
    await store.compareAndSet(
      { commit_seq: cur.commit_seq },
      { ...g9.next, commit_seq: cur.commit_seq + 1 },
      g9.proof,
    );
    const bytes = currentText(e.mem);
    const g8 = await ptr(8);
    await expect(
      store.compareAndSet(
        { commit_seq: cur.commit_seq + 1 },
        { ...g8.next, commit_seq: cur.commit_seq + 2 },
        g8.proof,
      ),
    ).rejects.toMatchObject({ code: 'E_STALE_REJECTED' });
    expect(currentText(e.mem)).toBe(bytes);
    expect(
      journalRows(e.mem).filter((r) => r.t === 'intent' && r.release_id === 'r-g8-v0'),
    ).toEqual([]);
  });

  it('期望 absent 但 journal 有 done -> E_STORE_CORRUPT(指针缺失不得当首次创建)', async () => {
    const { e, store, ptr } = await setup();
    e.mem.removeTree(`${STORE}/current`);
    const g9 = await ptr(9);
    await expect(
      store.compareAndSet({ absent: true }, { ...g9.next, commit_seq: 2 }, g9.proof),
    ).rejects.toMatchObject({ code: 'E_STORE_CORRUPT' });
    expect(e.mem.exists(`${STORE}/current`)).toBe(false);
  });

  it('期望 absent 但 current 已存在 -> 条件失败(锁内比较;link 的 EEXIST 只是第二道防线)', async () => {
    const e = makePubEnv();
    const p = e.proc();
    // 模拟「读 current 时不存在、锁内之前另一进程已建」:直接把 current 放好并伪造 journal 一致性不成立 -> 走 absent 的 EEXIST 分支需要锁内读到 null;
    // 因此这里用 pub2 的 store 在 read 返回 null 后抢先发布。
    const rq = await e.req(1, 0);
    const store = createLocalPointerStore(p.deps);
    const ok = await p.pub.publish(rq);
    expect(ok.kind).toBe('committed');
    const rel = JSON.parse(e.mem.readText(`${STORE}/releases/r-g1-v0/RELEASE.json`)) as {
      release_sha256: string;
    };
    const proof = {
      release_id: 'r-g1-v0',
      release_sha256: rel.release_sha256,
    } as unknown as VerifiedRelease;
    const r = await store.compareAndSet(
      { absent: true },
      {
        v: 1,
        release_id: 'r-g1-v0',
        generation: 1,
        revision: 0,
        release_sha256: rel.release_sha256,
        commit_seq: 1,
      },
      proof,
    );
    expect(r).toMatchObject({ ok: false, actual: { commit_seq: 1 } });
  });

  it('next 的 commit_seq 或 proof 与 next 不符 -> 内部错误(E_INTERNAL),不写任何东西', async () => {
    const { e, store, ptr } = await setup();
    const cur = (await store.read()) as Pointer;
    const g8 = await ptr(8);
    const j = e.mem.readText(`${STORE}/journal.jsonl`);
    await expect(
      store.compareAndSet({ commit_seq: cur.commit_seq }, { ...g8.next, commit_seq: 99 }, g8.proof),
    ).rejects.toMatchObject({ code: 'E_INTERNAL' });
    const g9 = await ptr(9);
    await expect(
      store.compareAndSet(
        { commit_seq: cur.commit_seq },
        { ...g8.next, commit_seq: cur.commit_seq + 1 },
        g9.proof,
      ),
    ).rejects.toMatchObject({ code: 'E_INTERNAL' });
    expect(e.mem.readText(`${STORE}/journal.jsonl`)).toBe(j);
  });

  it('锁:持锁者活着时第二个提交者 E_LOCK_TIMEOUT;死亡持锁者被回收且其残局(C3)先被 repair', async () => {
    const { e, store, ptr } = await setup();
    const cur = (await store.read()) as Pointer;
    e.mem.writeFile(
      `${STORE}/.lock`,
      JSON.stringify({ pid: 4242, host: 'h', nonce: 'zz', ts: 'x' }),
    );
    const g8 = await ptr(8);
    await expect(
      store.compareAndSet(
        { commit_seq: cur.commit_seq },
        { ...g8.next, commit_seq: cur.commit_seq + 1 },
        g8.proof,
      ),
    ).rejects.toMatchObject({ code: 'E_LOCK_TIMEOUT' });
    const dead = createLocalPointerStore(e.proc({ pid: 5, alive: (pid) => pid !== 4242 }).deps);
    await expect(
      dead.compareAndSet(
        { commit_seq: cur.commit_seq },
        { ...g8.next, commit_seq: cur.commit_seq + 1 },
        g8.proof,
      ),
    ).resolves.toEqual({ ok: true });
  });

  it('围栏:写 current 之前锁已被别人换走 -> E_LOCK_LOST,current 字节不变(不得带着失效的锁线性化)', async () => {
    const { e, ptr } = await setup();
    const rec = new RecordingFs(e.mem);
    const store = createLocalPointerStore(e.proc({ fs: rec }).deps);
    const cur = (await store.read()) as Pointer;
    const before = currentText(e.mem);
    rec.setHook((ev) => {
      if (ev.phase === 'after' && ev.op === 'close' && ev.path.includes('current.tmp-')) {
        e.mem.removeTree(`${STORE}/.lock`);
        e.mem.writeFile(
          `${STORE}/.lock`,
          JSON.stringify({ pid: 99, host: 'h', nonce: 'thief', ts: 'x' }),
          0o600,
        );
      }
      return Promise.resolve();
    });
    const g8 = await ptr(8);
    await expect(
      store.compareAndSet(
        { commit_seq: cur.commit_seq },
        { ...g8.next, commit_seq: cur.commit_seq + 1 },
        g8.proof,
      ),
    ).rejects.toMatchObject({ code: 'E_LOCK_LOST' });
    expect(currentText(e.mem)).toBe(before);
  });

  it('highWaterMark:取 journal done 与 current 的最大值;从未提交为 null', async () => {
    const e = makePubEnv();
    const store = createLocalPointerStore(e.proc().deps);
    expect(await store.highWaterMark()).toBeNull();
    await e.proc().pub.publish(await e.req(3, 2));
    expect(await store.highWaterMark()).toEqual({ generation: 3, revision: 2 });
  });
});

describe('RevisionAllocator(§11.2)', () => {
  it('首次修订 = 0,之后 +1,按代际分开;文件损坏 -> E_STATE_CORRUPT 且不重置', async () => {
    const { createRevisionAllocator } = await import('../../src/alloc/revision.js');
    const e = makePubEnv();
    e.mem.mkdirp('/d');
    let n = 0;
    const mk = (): ReturnType<typeof createRevisionAllocator> =>
      createRevisionAllocator({
        fs: e.mem,
        stateDir: '/d/state',
        newNonce: () => `x${++n}`,
        lock: {
          clock: { now: () => new Date(0) },
          host: 'h',
          pid: 1,
          isPidAlive: () => true,
          sleep: async () => undefined,
          newNonce: () => `l${++n}`,
          timeoutMs: 0,
        },
      });
    const a = mk();
    expect([
      await a.allocate(4),
      await a.allocate(4),
      await a.allocate(5),
      await mk().allocate(4),
    ]).toEqual([0, 1, 0, 2]);
    expect(JSON.parse(e.mem.readText('/d/state/revisions.json'))).toEqual({ '4': 2, '5': 0 });
    e.mem.overwrite('/d/state/revisions.json', '{oops');
    await expect(mk().allocate(4)).rejects.toMatchObject({ code: 'E_STATE_CORRUPT' });
    expect(e.mem.readText('/d/state/revisions.json')).toBe('{oops');
  });
});
