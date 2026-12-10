import { describe, expect, it } from 'vitest';
import { KwError } from '../../src/ports/errors.js';
import type { FsPort } from '../../src/ports/fs.js';
import { MAX_CAS_TRIES, commitLoop } from '../../src/publish/commit.js';
import { pointerBytes } from '../../src/publish/journal.js';
import { layout } from '../../src/publish/layout.js';
import { cmpKey, maxKey, staleCheck } from '../../src/publish/order.js';
import { resolveIntent } from '../../src/publish/recover.js';
import {
  isEligible,
  matchesAnchor,
  verifyFactsBytes,
  verifyPageBytes,
} from '../../src/publish/reader.js';
import { assertSameFs } from '../../src/publish/samefs.js';
import { assertConsistent, loadState } from '../../src/publish/state.js';
import type { StoreState } from '../../src/publish/state.js';
import type {
  CasResult,
  JournalRow,
  Pointer,
  PointerStore,
  VerifiedRelease,
} from '../../src/publish/types.js';
import type { ReleaseFileEntry, ReleaseJson } from '../../src/render/types.js';
import { canonicalJson, sha256Hex } from '../../src/util/hash.js';
import { MemFs } from '../helpers/mem-fs.js';
import { STORE, makePubEnv } from '../helpers/pub-env.js';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

const row = (
  t: JournalRow['t'],
  seq: number,
  id: string,
  g: number,
  r: number,
  sha = SHA_A,
): JournalRow => ({
  t,
  commit_seq: seq,
  release_id: id,
  generation: g,
  revision: r,
  release_sha256: sha,
});
const ptr = (seq: number, id: string, g: number, r: number, sha = SHA_A): Pointer => ({
  v: 1,
  release_id: id,
  generation: g,
  revision: r,
  release_sha256: sha,
  commit_seq: seq,
});
const stateOf = (o: Partial<StoreState>): StoreState => ({
  pointer: null,
  journal: { rows: [], torn: '', goodBytes: 0, exists: true },
  lastDone: null,
  pending: null,
  hwm: null,
  pointerRelease: null,
  ...o,
});
function reasonOf(f: () => void): string {
  try {
    f();
  } catch (e) {
    if (e instanceof KwError) return `${e.code}:${String(e.detail['reason'])}`;
    throw e;
  }
  return 'NO_ERROR';
}

describe('assertConsistent(M-STORE-CORRUPT 的函数级见证):每条一致性检查各有独立的拒绝理由', () => {
  const done5 = row('done', 5, 'r5', 5, 0);
  const base = (): Partial<StoreState> => ({
    pointer: ptr(5, 'r5', 5, 0),
    lastDone: done5,
    pointerRelease: 'ok',
  });
  const strict = { allowPending: false, checkRelease: true };

  it('正向控制:指针 == 最后一个 done、版本核对 ok -> 通过;无指针无历史 -> 通过', () => {
    expect(reasonOf(() => assertConsistent(stateOf(base()), strict))).toBe('NO_ERROR');
    expect(reasonOf(() => assertConsistent(stateOf({}), strict))).toBe('NO_ERROR');
  });
  it('指针缺失但 journal 有 done -> pointer_missing_with_history', () => {
    expect(reasonOf(() => assertConsistent(stateOf({ lastDone: done5 }), strict))).toBe(
      'E_STORE_CORRUPT:pointer_missing_with_history',
    );
  });
  it('journal 末尾有未决 intent 且不允许 pending -> journal_pending;允许时通过', () => {
    const pending = row('intent', 6, 'r6', 6, 0);
    const st = stateOf({ ...base(), pending });
    expect(reasonOf(() => assertConsistent(st, strict))).toBe('E_STORE_CORRUPT:journal_pending');
    expect(reasonOf(() => assertConsistent(st, { ...strict, allowPending: true }))).toBe(
      'NO_ERROR',
    );
  });
  it('指针与 journal 元组不符(同键不同摘要;或有指针却无任何 journal 记录)-> pointer_journal_mismatch', () => {
    expect(
      reasonOf(() =>
        assertConsistent(stateOf({ ...base(), pointer: ptr(5, 'r5', 5, 0, SHA_B) }), strict),
      ),
    ).toBe('E_STORE_CORRUPT:pointer_journal_mismatch');
    expect(
      reasonOf(() =>
        assertConsistent(stateOf({ pointer: ptr(1, 'r1', 1, 0), pointerRelease: 'ok' }), strict),
      ),
    ).toBe('E_STORE_CORRUPT:pointer_journal_mismatch');
  });
  it('指针按未决 intent 对得上,但提交序低于最后一个 done -> pointer_below_hwm', () => {
    const pending = row('intent', 6, 'r4', 4, 0); // 回退的 intent
    const st = stateOf({ ...base(), pointer: ptr(6, 'r4', 4, 0), pending });
    expect(reasonOf(() => assertConsistent(st, { allowPending: true, checkRelease: true }))).toBe(
      'E_STORE_CORRUPT:pointer_below_hwm',
    );
  });
  it('版本目录核对非 ok(mismatch / missing / 未核对)-> release_<x>;checkRelease=false 时不查', () => {
    for (const rel of ['mismatch', 'missing', null] as const)
      expect(
        reasonOf(() => assertConsistent(stateOf({ ...base(), pointerRelease: rel }), strict)),
      ).toBe(`E_STORE_CORRUPT:release_${rel ?? 'unchecked'}`);
    expect(
      reasonOf(() =>
        assertConsistent(stateOf({ ...base(), pointerRelease: 'mismatch' }), {
          allowPending: false,
          checkRelease: false,
        }),
      ),
    ).toBe('NO_ERROR');
  });
});

describe('loadState 的版本清单核对:RELEASE.json 的 release_sha256 必须与指针一致', () => {
  async function pointerRelease(releaseJson: string | null): Promise<string | null> {
    const mem = new MemFs();
    const l = layout('/s');
    const p = ptr(1, 'r1', 1, 0);
    mem.writeFile(l.current, pointerBytes(p));
    mem.writeFile(
      l.journal,
      canonicalJson(row('intent', 1, 'r1', 1, 0)) +
        '\n' +
        canonicalJson(row('done', 1, 'r1', 1, 0)) +
        '\n',
    );
    if (releaseJson !== null) mem.writeFile(`${l.release('r1')}/RELEASE.json`, releaseJson);
    else mem.mkdirp(l.release('r1'));
    return (await loadState(mem, l, { checkRelease: true })).pointerRelease;
  }
  it('摘要一致 -> ok;摘要不同 / 不可解析 -> mismatch;文件缺失 -> missing', async () => {
    expect(await pointerRelease(JSON.stringify({ release_sha256: SHA_A }))).toBe('ok');
    expect(await pointerRelease(JSON.stringify({ release_sha256: SHA_B }))).toBe('mismatch');
    expect(await pointerRelease('not json')).toBe('mismatch');
    expect(await pointerRelease(null)).toBe('missing');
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
    const r = await run(ptr(2, 'r2', 2, 0));
    expect(r.out).toBe('done');
    expect(r.journal).toBe(canonicalJson(row('done', 2, 'r2', 2, 0)) + '\n');
  });
  it('指针缺失或指向别的版本 -> abort(追加 abort 行)', async () => {
    for (const p of [null, ptr(1, 'r1', 1, 0)]) {
      const r = await run(p);
      expect(r.out).toBe('abort');
      expect(r.journal).toBe(canonicalJson(row('abort', 2, 'r2', 2, 0)) + '\n');
    }
  });
  it('同 release_id 但元组不全等(摘要 / 提交序不符)-> E_STORE_CORRUPT intent_partial_match,不写 journal', async () => {
    for (const p of [ptr(2, 'r2', 2, 0, SHA_B), ptr(3, 'r2', 2, 0)]) {
      const r = await run(p);
      expect(r.out).toBe('E_STORE_CORRUPT:intent_partial_match');
      expect(r.journal).toBe('');
    }
  });
});

describe('读取侧的纯校验(M-READ-ANCHOR / M-READ-VERIFY / M-READ-FACT / M-READ-ELIGIBLE)', () => {
  const rel = (o: Partial<ReleaseJson> = {}): ReleaseJson =>
    ({
      release_id: 'r1',
      generation: 1,
      revision: 2,
      release_sha256: SHA_A,
      ...o,
    }) as unknown as ReleaseJson;
  const anchor = { release_id: 'r1', generation: 1, revision: 2, release_sha256: SHA_A };

  it('matchesAnchor:四个字段逐一核对,任一不符都拒绝', () => {
    expect(matchesAnchor(rel(), anchor)).toBe(true);
    expect(matchesAnchor(rel({ release_id: 'r9' }), anchor)).toBe(false);
    expect(matchesAnchor(rel({ generation: 9 }), anchor)).toBe(false);
    expect(matchesAnchor(rel({ revision: 9 }), anchor)).toBe(false);
    expect(matchesAnchor(rel({ release_sha256: SHA_B }), anchor)).toBe(false);
  });

  const bytes = new TextEncoder().encode('hello page');
  const entry = (o: Partial<ReleaseFileEntry> = {}): ReleaseFileEntry => ({
    path: 'p.md',
    sha256: sha256Hex(bytes),
    bytes: bytes.length,
    ...o,
  });
  for (const [name, fn, reason] of [
    ['verifyPageBytes', verifyPageBytes, 'page_digest'],
    ['verifyFactsBytes', verifyFactsBytes, 'facts_digest'],
  ] as const) {
    it(`${name}:字节数与摘要两项都必须相等(同长度改内容 / 摘要对但字节数声明错,各自都拒绝)`, () => {
      expect(reasonOf(() => fn(entry(), bytes))).toBe('NO_ERROR');
      const sameLen = new TextEncoder().encode('hellO page');
      expect(sameLen.length).toBe(bytes.length);
      expect(reasonOf(() => fn(entry(), sameLen))).toBe(`E_RELEASE_TAMPERED:${reason}`);
      expect(reasonOf(() => fn(entry({ bytes: bytes.length + 1 }), bytes))).toBe(
        `E_RELEASE_TAMPERED:${reason}`,
      );
      expect(reasonOf(() => fn(entry(), new Uint8Array([...bytes, 1])))).toBe(
        `E_RELEASE_TAMPERED:${reason}`,
      );
    });
  }

  it('isEligible:只有 done 行或 current 指向的版本才可读;intent / abort 行不算已提交历史', () => {
    const st = (rows: JournalRow[], pointer: Pointer | null): StoreState =>
      stateOf({ journal: { rows, torn: '', goodBytes: 0, exists: true }, pointer });
    expect(isEligible('r7', st([row('done', 1, 'r7', 1, 0)], null))).toBe(true);
    expect(isEligible('r7', st([], ptr(1, 'r7', 1, 0)))).toBe(true);
    expect(isEligible('r7', st([row('intent', 1, 'r7', 1, 0)], null))).toBe(false);
    expect(
      isEligible('r7', st([row('intent', 1, 'r7', 1, 0), row('abort', 1, 'r7', 1, 0)], null)),
    ).toBe(false);
    expect(isEligible('r7', st([row('done', 1, 'r1', 1, 0)], ptr(1, 'r1', 1, 0)))).toBe(false);
  });
});
