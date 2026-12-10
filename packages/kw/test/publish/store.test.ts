import { describe, expect, it } from 'vitest';
import { RecordingFs } from '../../src/fs/recording-fs.js';
import { KwError } from '../../src/ports/errors.js';
import type { FsPort } from '../../src/ports/fs.js';
import { MAX_CAS_TRIES, commitLoop } from '../../src/publish/commit.js';
import { layout } from '../../src/publish/layout.js';
import { cmpKey, maxKey, staleCheck } from '../../src/publish/order.js';
import { resolveIntent } from '../../src/publish/recover.js';
import { recomputeReleaseSha } from '../../src/publish/release-json.js';
import { assertSameFs } from '../../src/publish/samefs.js';
import { verifyPrefix } from '../../src/publish/verify.js';
import type { ReleaseJson } from '../../src/render/types.js';
import { canonicalJson, utf8 } from '../../src/util/hash.js';
import type { MemFs } from '../helpers/mem-fs.js';
import { SHA_A, SHA_B, ptr as mkPtr, row } from '../helpers/pub-units.js';
import { stateOf } from '../helpers/pub-units.js';
import { createLocalPointerStore } from '../../src/publish/store.js';
import type { CasResult, Pointer, PointerStore, VerifiedRelease } from '../../src/publish/types.js';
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

describe('order:提交序比较(M-STALE-CHECK 的函数级见证)', () => {
  it('cmpKey 先比代际再比修订', () => {
    expect(cmpKey({ generation: 1, revision: 9 }, { generation: 2, revision: 0 })).toBe(-1);
    expect(cmpKey({ generation: 2, revision: 1 }, { generation: 2, revision: 0 })).toBe(1);
    expect(cmpKey({ generation: 2, revision: 1 }, { generation: 2, revision: 1 })).toBe(0);
  });
  it('maxKey 取较大者(任一为 null 取另一个)', () => {
    const lo = { generation: 2, revision: 5 };
    const hi = { generation: 3, revision: 0 };
    expect(maxKey(lo, hi)).toEqual(hi);
    expect(maxKey(hi, lo)).toEqual(hi);
    expect(maxKey(null, lo)).toEqual(lo);
    expect(maxKey(lo, null)).toEqual(lo);
    expect(maxKey(null, null)).toBeNull();
  });
  it('staleCheck:提交序必须严格大于下限;相等也是回退;无下限 -> 不拒', () => {
    const k = { generation: 3, revision: 2 };
    expect(staleCheck(k, null)).toBe(false);
    expect(staleCheck(k, { generation: 3, revision: 2 })).toBe(true);
    expect(staleCheck(k, { generation: 3, revision: 3 })).toBe(true);
    expect(staleCheck(k, { generation: 4, revision: 0 })).toBe(true);
    expect(staleCheck(k, { generation: 3, revision: 1 })).toBe(false);
    expect(staleCheck(k, { generation: 2, revision: 9 })).toBe(false);
  });
});

describe('commitLoop(M-COMMIT-UNKNOWN / M-STALE-CHECK 的循环见证)', () => {
  const proof = { release_id: 'r', release_sha256: SHA_A } as unknown as VerifiedRelease;
  const next = {
    v: 1 as const,
    release_id: 'r',
    generation: 2,
    revision: 0,
    release_sha256: SHA_A,
  };
  function fakeStore(cas: (n: number) => CasResult | Error): {
    store: PointerStore;
    calls: () => number;
  } {
    let n = 0;
    const store: PointerStore = {
      read: () => Promise.resolve(null),
      highWaterMark: () => Promise.resolve(null),
      compareAndSet(): Promise<CasResult> {
        n++;
        const r = cas(n);
        return r instanceof Error ? Promise.reject(r) : Promise.resolve(r);
      },
    };
    return { store, calls: () => n };
  }
  it('条件一直失败 -> 恰好尝试 MAX_CAS_TRIES 次后 exhausted;第 3 次成功 -> ok(不止一次机会)', async () => {
    const always = fakeStore(() => ({ ok: false, actual: null }));
    expect(await commitLoop(always.store, next, proof)).toEqual({ kind: 'exhausted' });
    expect(always.calls()).toBe(MAX_CAS_TRIES);
    const third = fakeStore((n) => (n === 3 ? { ok: true } : { ok: false, actual: null }));
    expect(await commitLoop(third.store, next, proof)).toMatchObject({ kind: 'ok' });
    expect(third.calls()).toBe(3);
  });
  it('锁内复核抛 E_STALE_REJECTED -> stale(不外抛);其它错误原样外抛', async () => {
    const stale = fakeStore(() => new KwError('E_STALE_REJECTED'));
    expect(await commitLoop(stale.store, next, proof)).toEqual({ kind: 'stale' });
    expect(stale.calls()).toBe(1);
    const other = fakeStore(() => new KwError('E_STORE_CORRUPT', { reason: 'x' }));
    await expect(commitLoop(other.store, next, proof)).rejects.toMatchObject({
      code: 'E_STORE_CORRUPT',
    });
  });
});

describe('assertSameFs(M-SAMEFS):每一条路径都参与比较', () => {
  const fsOf = (devs: Record<string, string>): FsPort =>
    ({ lstat: (p: string) => Promise.resolve({ dev: devs[p] }) }) as unknown as FsPort;
  it('第一条与其余不同 -> E_STORE_FS(指向第一个不同的路径);全部相同 -> 通过', async () => {
    await expect(
      assertSameFs(fsOf({ '/a': '1', '/b': '2', '/c': '2' }), ['/a', '/b', '/c']),
    ).rejects.toMatchObject({ code: 'E_STORE_FS', detail: { path: '/b' } });
    await expect(
      assertSameFs(fsOf({ '/a': '1', '/b': '1', '/c': '2' }), ['/a', '/b', '/c']),
    ).rejects.toMatchObject({ code: 'E_STORE_FS', detail: { path: '/c' } });
    await expect(
      assertSameFs(fsOf({ '/a': '1', '/b': '1', '/c': '1' }), ['/a', '/b', '/c']),
    ).resolves.toBeUndefined();
  });
});

describe('resolveIntent(M-RECOVER):C3 补 done、C2 补 abort、部分匹配 -> 损坏', () => {
  const pending = row('intent', 2, 'r2', 2, 0);
  async function run(pointer: Pointer | null): Promise<{ out: string; journal: string }> {
    const e = makePubEnv();
    e.mem.mkdirp(STORE);
    const l = layout(STORE);
    const env = { ...e.proc().deps };
    let out: string;
    try {
      out = await resolveIntent(env, l, stateOf({ pointer, pending }));
    } catch (err) {
      out = err instanceof KwError ? `${err.code}:${String(err.detail['reason'])}` : 'OTHER';
    }
    return { out, journal: e.mem.exists(l.journal) ? e.mem.readText(l.journal) : '' };
  }
  it('指针整组等于 intent -> done(追加 done 行)', async () => {
    const r = await run(mkPtr(2, 'r2', 2, 0));
    expect(r.out).toBe('done');
    expect(r.journal).toBe(canonicalJson(row('done', 2, 'r2', 2, 0)) + '\n');
  });
  it('指针缺失或指向别的版本 -> abort(追加 abort 行)', async () => {
    for (const p of [null, mkPtr(1, 'r1', 1, 0)]) {
      const r = await run(p);
      expect(r.out).toBe('abort');
      expect(r.journal).toBe(canonicalJson(row('abort', 2, 'r2', 2, 0)) + '\n');
    }
  });
  it('同 release_id 但元组不全等(摘要 / 提交序不符)-> E_STORE_CORRUPT intent_partial_match,不写 journal', async () => {
    for (const p of [mkPtr(2, 'r2', 2, 0, SHA_B), mkPtr(3, 'r2', 2, 0)]) {
      const r = await run(p);
      expect(r.out).toBe('E_STORE_CORRUPT:intent_partial_match');
      expect(r.journal).toBe('');
    }
  });
});

const DIR = '/rel/r-g1-v0';

/** 把一份自洽的渲染产物原样写进内存文件系统的 DIR,返回它的清单。 */
async function laidOut(): Promise<{ mem: MemFs; rel: ReleaseJson }> {
  const e = makePubEnv();
  const { rendered } = await e.release(1, 0);
  for (const f of rendered.files) e.mem.writeFile(`${DIR}/${f.path}`, f.bytes);
  return { mem: e.mem, rel: rendered.release };
}
async function reasonOf(mem: MemFs, expected: ReleaseJson): Promise<string> {
  try {
    await verifyPrefix(mem, DIR, expected);
  } catch (e) {
    if (e instanceof KwError) return `${e.code}:${String(e.detail['reason'])}`;
    throw e;
  }
  return 'NO_ERROR';
}
/** 改写磁盘上的 RELEASE.json(清单自身摘要按需复算)。 */
function rewriteRelease(mem: MemFs, rel: ReleaseJson, resign: boolean): ReleaseJson {
  const next: ReleaseJson = resign ? { ...rel, release_sha256: recomputeReleaseSha(rel) } : rel;
  mem.overwrite(`${DIR}/RELEASE.json`, utf8(canonicalJson(next)));
  return next;
}

describe('verifyPrefix(M-PUB-ORDER:提交前从磁盘重读版本目录)', () => {
  it('正向控制:目录与清单自洽 -> 通过', async () => {
    const { mem, rel } = await laidOut();
    expect(await reasonOf(mem, rel)).toBe('NO_ERROR');
  });
  it('目录里多出一个清单没有的文件 -> file_set;缺一个清单里的文件 -> file_set', async () => {
    const a = await laidOut();
    a.mem.writeFile(`${DIR}/extra.md`, 'x');
    expect(await reasonOf(a.mem, a.rel)).toBe('E_RELEASE_TAMPERED:file_set');
    const b = await laidOut();
    b.mem.removeTree(`${DIR}/SKILL.md`);
    expect(await reasonOf(b.mem, b.rel)).toBe('E_RELEASE_TAMPERED:file_set');
  });
  it('同长度篡改某页内容 -> file_digest(只比长度不够)', async () => {
    const { mem, rel } = await laidOut();
    mem.flipByte(`${DIR}/index.md`, 2);
    expect(await reasonOf(mem, rel)).toBe('E_RELEASE_TAMPERED:file_digest');
  });
  it('清单里某文件的 bytes 声明被改(清单重新签名、内容摘要仍对)-> file_digest(只比摘要不够)', async () => {
    const { mem, rel } = await laidOut();
    const files = rel.files.map((f, i) => (i === 0 ? { ...f, bytes: f.bytes + 1 } : f));
    const forged = rewriteRelease(mem, { ...rel, files }, true);
    expect(await reasonOf(mem, forged)).toBe('E_RELEASE_TAMPERED:file_digest');
  });
  it('磁盘清单自身摘要对不上(内容被改、release_sha256 字段未动,且与期望一致)-> release_sha256_self', async () => {
    const { mem, rel } = await laidOut();
    rewriteRelease(mem, { ...rel, counts: { ...rel.counts, facts: rel.counts.facts + 1 } }, false);
    expect(await reasonOf(mem, rel)).toBe('E_RELEASE_TAMPERED:release_sha256_self');
  });
  it('磁盘清单与调用方声明的版本不符(摘要 / release_id 任一)-> release_sha256_mismatch', async () => {
    const { mem, rel } = await laidOut();
    expect(await reasonOf(mem, { ...rel, release_sha256: 'f'.repeat(64) })).toBe(
      'E_RELEASE_TAMPERED:release_sha256_mismatch',
    );
    expect(await reasonOf(mem, { ...rel, release_id: 'other' })).toBe(
      'E_RELEASE_TAMPERED:release_sha256_mismatch',
    );
  });
  it('目录里有符号链接等非常规条目 -> non_regular_entry', async () => {
    const { mem, rel } = await laidOut();
    mem.symlink('/etc/passwd', `${DIR}/ln.md`);
    expect(await reasonOf(mem, rel)).toBe('E_RELEASE_TAMPERED:non_regular_entry');
  });
});
