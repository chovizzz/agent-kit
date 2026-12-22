import { describe, expect, it } from 'vitest';
import { canonicalJson, sha256Hex, utf8 } from '../../src/util/hash.js';
import { RecordingFs } from '../../src/fs/recording-fs.js';
import { pointerBytes } from '../../src/publish/journal.js';
import { layout } from '../../src/publish/layout.js';
import {
  isEligible,
  matchesAnchor,
  verifyFactsBytes,
  verifyPageBytes,
} from '../../src/publish/reader.js';
import { assertConsistent, loadState } from '../../src/publish/state.js';
import type { StoreState } from '../../src/publish/state.js';
import type { JournalRow, Pointer } from '../../src/publish/types.js';
import type { ReleaseFileEntry, ReleaseJson } from '../../src/render/types.js';
import { MemFs } from '../helpers/mem-fs.js';
import { STORE, makePubEnv } from '../helpers/pub-env.js';
import { SHA_A, SHA_B, ptr, reasonOf, row, stateOf } from '../helpers/pub-units.js';

const rel = (id: string): string => `${STORE}/releases/${id}`;

async function published(n = 1) {
  const e = makePubEnv();
  const p = e.proc();
  for (let g = 1; g <= n; g++)
    expect((await p.pub.publish(await e.req(g, 0))).kind).toBe('committed');
  return { e, p };
}

describe('ReleaseReader.open / readPage / readFact', () => {
  it('缺省读 current;readPage 经逻辑 id(禁止路径);readFact 与 facts.json 解析值逐字段相等;租约写入并在 close 删除', async () => {
    const { e, p } = await published();
    const h = await p.reader().open();
    expect(h.release_id).toBe('r-g1-v0');
    const page = await h.readPage('index.md');
    expect(page.release_id).toBe('r-g1-v0');
    expect(page.text).toBe(e.mem.readText(`${rel('r-g1-v0')}/index.md`));
    const facts = JSON.parse(e.mem.readText(`${rel('r-g1-v0')}/facts.json`)) as {
      facts: Record<string, unknown>;
    };
    expect(await h.readFact('f-1')).toEqual(facts.facts['f-1']);
    await expect(h.readPage('../current')).rejects.toMatchObject({ code: 'E_PAGE_UNKNOWN' });
    await expect(h.readPage('/etc/passwd')).rejects.toMatchObject({ code: 'E_PAGE_UNKNOWN' });
    await expect(h.readFact('nope')).rejects.toMatchObject({ code: 'E_FACT_UNKNOWN' });
    expect(e.mem.list(`${STORE}/leases/r-g1-v0`)).toHaveLength(1);
    await h.close();
    expect(e.mem.list(`${STORE}/leases/r-g1-v0`)).toHaveLength(0);
  });

  it('租约:续期定时器被调度(注入的 timer),close 时停止', async () => {
    const { e, p } = await published();
    let ticks: Array<() => void> = [];
    let stopped = 0;
    const h = await p.reader({ every: (_ms, fn) => (ticks.push(fn), () => void stopped++) }).open();
    expect(ticks).toHaveLength(1);
    ticks[0]?.();
    await new Promise((r) => setImmediate(r));
    expect(e.mem.list(`${STORE}/leases/r-g1-v0`)).toHaveLength(1);
    await h.close();
    expect(stopped).toBe(1);
    ticks = [];
  });

  it('T6.8 读时摘要校验:篡改一个页面后 readPage -> E_RELEASE_TAMPERED', async () => {
    const { e, p } = await published();
    const h = await p.reader().open();
    e.mem.overwrite(`${rel('r-g1-v0')}/index.md`, 'tampered');
    await expect(h.readPage('index.md')).rejects.toMatchObject({ code: 'E_RELEASE_TAMPERED' });
    await expect(h.readPage('SKILL.md')).resolves.toBeTruthy();
  });

  it('T6.11 信任锚:同时重写页面与 RELEASE.json(含 release_sha256,自洽)-> open 报 E_RELEASE_TAMPERED;未重写的版本照常 open', async () => {
    const { e, p } = await published(2);
    // 重写 g1:页面 + 清单(files 摘要与 release_sha256 一起重算)
    const dir = rel('r-g1-v0');
    const newIndex = utf8('# forged\n');
    e.mem.overwrite(`${dir}/index.md`, newIndex);
    const old = JSON.parse(e.mem.readText(`${dir}/RELEASE.json`)) as {
      files: Array<{ path: string; sha256: string; bytes: number }>;
      release_sha256?: string;
    };
    const files = old.files.map((f) =>
      f.path === 'index.md' ? { ...f, sha256: sha256Hex(newIndex), bytes: newIndex.length } : f,
    );
    const { release_sha256: _x, ...body } = { ...old, files };
    void _x;
    const forged = { ...body, release_sha256: sha256Hex(canonicalJson(body)) };
    e.mem.overwrite(`${dir}/RELEASE.json`, canonicalJson(forged));
    await expect(p.reader().open({ release_id: 'r-g1-v0' })).rejects.toMatchObject({
      code: 'E_RELEASE_TAMPERED',
    });
    const ok = await p.reader().open({ release_id: 'r-g2-v0' });
    expect(ok.release_id).toBe('r-g2-v0');
    expect(e.mem.list(`${STORE}/leases/r-g1-v0`)).toHaveLength(0); // 失败的 open 不留租约
  });

  it('T6.12 readFact 读时校验:open 成功后单独改写 facts.json -> E_RELEASE_TAMPERED,不返回任何事实', async () => {
    const { e, p } = await published();
    const h = await p.reader().open();
    await expect(h.readFact('f-1')).resolves.toBeTruthy();
    e.mem.overwrite(
      `${rel('r-g1-v0')}/facts.json`,
      canonicalJson({ release_id: 'r-g1-v0', facts: { 'f-1': { forged: true } } }),
    );
    await expect(h.readFact('f-1')).rejects.toMatchObject({ code: 'E_RELEASE_TAMPERED' });
  });

  it('版本目录缺失 -> E_RELEASE_GONE,报错不换版', async () => {
    const { e, p } = await published(2);
    const h = await p.reader().open({ release_id: 'r-g1-v0' });
    e.mem.removeTree(rel('r-g1-v0'));
    await expect(h.readPage('index.md')).rejects.toMatchObject({ code: 'E_RELEASE_GONE' });
  });
});

describe('T6.9 读取资格(M-READ-ELIGIBLE)', () => {
  it('(a) PREFIX_WRITTEN 后未提交的完整目录 (b) REJECTED_STALE 孤儿 -> E_RELEASE_UNPUBLISHED;(c) 已提交历史修订成功;quarantine 同样拒', async () => {
    const { e, p } = await published();
    await p.pub.publish(await e.req(5, 0));
    // (b) 孤儿:g4 被拒但目录在
    expect((await p.pub.publish(await e.req(4, 0))).kind).toBe('rejected_stale');
    // (a) 未提交:CAS 永远失败的存储走到 CAS_EXHAUSTED,目录已落盘
    const stuck = e.proc({
      store: {
        read: async () => null,
        highWaterMark: async () => null,
        compareAndSet: async () => ({ ok: false, actual: null }),
      },
    });
    expect((await stuck.pub.publish(await e.req(6, 0))).kind).toBe('aborted');
    expect(e.mem.exists(rel('r-g6-v0'))).toBe(true);
    for (const id of ['r-g4-v0', 'r-g6-v0'])
      await expect(p.reader().open({ release_id: id })).rejects.toMatchObject({
        code: 'E_RELEASE_UNPUBLISHED',
      });
    e.mem.mkdirp(`${STORE}/releases/.quarantine-x-1`);
    await expect(p.reader().open({ release_id: '.quarantine-x-1' })).rejects.toMatchObject({
      code: 'E_RELEASE_UNPUBLISHED',
    });
    await expect(p.reader().open({ release_id: '../x' })).rejects.toMatchObject({
      code: 'E_RELEASE_UNPUBLISHED',
    });
    expect((await p.reader().open({ release_id: 'r-g1-v0' })).release_id).toBe('r-g1-v0'); // (c)
  });
  it('C3(current 已换而 done 未写):显式 open 该版本取 current 的元组,成功', async () => {
    const { e, p } = await published();
    const lines = e.mem.readText(`${STORE}/journal.jsonl`).split('\n');
    e.mem.overwrite(`${STORE}/journal.jsonl`, `${lines[0]}\n`); // 去掉 done:只剩 intent
    const h = await p.reader().open({ release_id: 'r-g1-v0' });
    expect(h.release_id).toBe('r-g1-v0');
  });
  it('从未发布 -> E_RELEASE_UNPUBLISHED;current 被删而 journal 有 done -> E_STORE_CORRUPT', async () => {
    const e0 = makePubEnv();
    await expect(e0.proc().reader().open()).rejects.toMatchObject({
      code: 'E_RELEASE_UNPUBLISHED',
    });
    const { e, p } = await published();
    e.mem.removeTree(`${STORE}/current`);
    await expect(p.reader().open()).rejects.toMatchObject({ code: 'E_STORE_CORRUPT' });
  });
});

describe('T6.4 读者固定版本(M-READER-PIN)', () => {
  it('读者读到一半,同快照重建发布 X.r1 并切 current;读者后续页面字节与摘要不变,release_id 仍为 X;X 目录无任何文件被改', async () => {
    const { e, p } = await published();
    const dirFiles = (): Record<string, string> =>
      Object.fromEntries(
        e.mem
          .walk(rel('r-g1-v0'))
          .filter((n) => !n.endsWith('/'))
          .map((n) => [n, sha256Hex(e.mem.readBytes(`${rel('r-g1-v0')}/${n}`))]),
      );
    const before = dirFiles();
    const h = await p.reader().open();
    const first = await h.readPage('index.md');
    expect((await p.pub.publish(await e.req(1, 1, { salt: 'rebuilt' }))).kind).toBe('committed');
    const cur = (await p.reader().open()).release_id;
    expect(cur).toBe('r-g1-v1');
    const again = await h.readPage('index.md');
    expect(again).toEqual(first);
    const sk = await h.readPage('SKILL.md');
    expect(sk.release_id).toBe('r-g1-v0');
    expect(sk.text).toContain('r-g1-v0');
    expect(dirFiles()).toEqual(before);
  });
});

describe('inspect 只读(§11.5)', () => {
  it('inspect 不持锁、无任何写类操作;损坏时不抛而报告 corrupt', async () => {
    const { e, p } = await published();
    const rec = new RecordingFs(e.mem);
    const q = e.proc({ fs: rec });
    await q.inspector.inspect();
    const writeOps = new Set([
      'write',
      'rename',
      'link',
      'unlink',
      'mkdir',
      'rmdir',
      'chmod',
      'ftruncate',
      'fsync',
      'fsyncDir',
    ]);
    expect(rec.events.filter((x) => writeOps.has(x.op))).toEqual([]);
    expect(e.mem.exists(`${STORE}/.lock`)).toBe(false);
    e.mem.overwrite(`${STORE}/current`, '{bad');
    expect(await p.inspector.inspect()).toMatchObject({ status: 'corrupt' });
  });
  it('inspect 报告:orphan_releases、quarantined、tmp 分类、stale_lock', async () => {
    const { e, p } = await published(2);
    expect((await p.pub.publish(await e.req(1, 5, { id: 'r-orph' }))).kind).toBe('rejected_stale'); // 低于高水位 -> 孤儿
    e.mem.mkdirp(`${STORE}/releases/.quarantine-a-1`);
    e.mem.writeFile(`${STORE}/.tmp-n1.owner`, JSON.stringify({ pid: 77, host: 'h', ts: 'x' }));
    e.mem.mkdirp(`${STORE}/.tmp-n1`);
    e.mem.writeFile(`${STORE}/.lock`, JSON.stringify({ pid: 77, host: 'h', nonce: 'a', ts: 'x' }));
    const q = e.proc({ alive: (pid) => pid !== 77 });
    const r = await q.inspector.inspect();
    expect(r.orphan_releases).toEqual(['r-orph']);
    expect(r.quarantined).toEqual(['.quarantine-a-1']);
    expect(r.tmp).toEqual([
      { name: '.tmp-n1', cls: 'dead' },
      { name: '.tmp-n1.owner', cls: 'dead' },
    ]);
    expect(r.stale_lock).toBe(true);
  });
});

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
  it('指针缺失、journal 只有未决 intent(首次发布中途崩溃)且不允许 pending -> journal_pending,不得放行;允许时通过', () => {
    const st = stateOf({ pending: row('intent', 1, 'r1', 1, 0) });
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

describe('loadState 的版本清单核对:RELEASE.json 按正文复算,并与指针元组逐字段一致(KW1h #12)', () => {
  const goodRelease = (o: Partial<ReleaseJson> = {}): ReleaseJson => {
    const { release_sha256: _d, ...body } = {
      kw_contract: 1,
      release_id: 'r1',
      snapshot_id: 's',
      generation: 1,
      revision: 0,
      snapshot_created_at: '2026-06-01T00:00:00Z',
      merger_version: 'm',
      renderer_version: 'r',
      files: [],
      counts: { facts: 0, current: 0, conflict: 0, unconfirmed: 0, superseded: 0 },
      release_sha256: '',
      ...o,
    } as ReleaseJson;
    void _d;
    return { ...body, release_sha256: sha256Hex(canonicalJson(body)) } as ReleaseJson;
  };
  async function pointerRelease(releaseJson: string | null, sha: string): Promise<string | null> {
    const mem = new MemFs();
    const l = layout('/s');
    const p = ptr(1, 'r1', 1, 0, sha);
    mem.writeFile(l.current, pointerBytes(p));
    mem.writeFile(
      l.journal,
      canonicalJson(row('intent', 1, 'r1', 1, 0, sha)) +
        '\n' +
        canonicalJson(row('done', 1, 'r1', 1, 0, sha)) +
        '\n',
    );
    if (releaseJson !== null) mem.writeFile(`${l.release('r1')}/RELEASE.json`, releaseJson);
    else mem.mkdirp(l.release('r1'));
    return (await loadState(mem, l, { checkRelease: true })).pointerRelease;
  }
  it('复算一致且元组一致 -> ok;摘要不同 / 不可解析 -> mismatch;文件缺失 -> missing', async () => {
    const good = goodRelease();
    expect(await pointerRelease(canonicalJson(good), good.release_sha256)).toBe('ok');
    expect(await pointerRelease(canonicalJson(good), SHA_B)).toBe('mismatch');
    expect(await pointerRelease('not json', SHA_A)).toBe('mismatch');
    expect(await pointerRelease(JSON.stringify({ release_sha256: SHA_A }), SHA_A)).toBe('mismatch'); // 只有摘要字段不再算数
    expect(await pointerRelease(null, SHA_A)).toBe('missing');
  });
});

describe('读取侧的纯校验(M-READ-ANCHOR / M-READ-VERIFY / M-READ-FACT / M-READ-ELIGIBLE)', () => {
  const relOf = (o: Partial<ReleaseJson> = {}): ReleaseJson =>
    ({
      release_id: 'r1',
      generation: 1,
      revision: 2,
      release_sha256: SHA_A,
      ...o,
    }) as unknown as ReleaseJson;
  const anchor = { release_id: 'r1', generation: 1, revision: 2, release_sha256: SHA_A };

  it('matchesAnchor:四个字段逐一核对,任一不符都拒绝', () => {
    expect(matchesAnchor(relOf(), anchor)).toBe(true);
    expect(matchesAnchor(relOf({ release_id: 'r9' }), anchor)).toBe(false);
    expect(matchesAnchor(relOf({ generation: 9 }), anchor)).toBe(false);
    expect(matchesAnchor(relOf({ revision: 9 }), anchor)).toBe(false);
    expect(matchesAnchor(relOf({ release_sha256: SHA_B }), anchor)).toBe(false);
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
