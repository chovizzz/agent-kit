import { describe, expect, it } from 'vitest';
import { answerFromWiki } from '../../src/eval/answerer.js';
import type { Question } from '../../src/eval/classify.js';
import { RecordingFs } from '../../src/fs/recording-fs.js';
import { isKwError } from '../../src/ports/errors.js';
import { parseJournal } from '../../src/publish/journal.js';
import { layout } from '../../src/publish/layout.js';
import { parseReleaseJson } from '../../src/publish/release-json.js';
import { assertConsistent, loadState } from '../../src/publish/state.js';
import { createLocalPointerStore } from '../../src/publish/store.js';
import type { Pointer, VerifiedRelease } from '../../src/publish/types.js';
import { verifyPrefix } from '../../src/publish/verify.js';
import { canonicalJson, sha256Hex, utf8 } from '../../src/util/hash.js';
import { FaultFs } from '../helpers/fault-fs.js';
import { STORE, currentText, journalRows, makePubEnv } from '../helpers/pub-env.js';

const rel = (id: string): string => `${STORE}/releases/${id}`;
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

/** g7 已提交;g8 / g9 版本目录已落盘但未提交(永远条件失败的存储走到 CAS_EXHAUSTED)。 */
async function setup() {
  const e = makePubEnv();
  const p = e.proc();
  await p.pub.publish(await e.req(7, 0));
  for (const g of [8, 9]) {
    const pub2 = e.proc({
      store: {
        read: async () => null,
        highWaterMark: async () => null,
        compareAndSet: async () => ({ ok: false, actual: null }),
      },
    });
    await pub2.pub.publish(await e.req(g, 0));
  }
  const store = createLocalPointerStore(p.deps);
  const prove = async (
    g: number,
  ): Promise<{ next: Omit<Pointer, 'commit_seq'>; proof: VerifiedRelease }> => {
    const dir = rel(`r-g${g}-v0`);
    const relJson = parseReleaseJson(utf8(e.mem.readText(`${dir}/RELEASE.json`)));
    const proof = await verifyPrefix(e.mem, dir, relJson);
    return {
      next: {
        v: 1,
        release_id: relJson.release_id,
        generation: relJson.generation,
        revision: relJson.revision,
        release_sha256: relJson.release_sha256,
      },
      proof,
    };
  };
  return { e, p, store, prove };
}

describe('#10 CAS 证明绑定目标前缀与 (generation, revision)', () => {
  it('手工强转的证明(未经 verifyPrefix 签发)-> E_INTERNAL proof_unissued;journal 与 current 字节不变', async () => {
    const { e, store, prove } = await setup();
    const cur = (await store.read()) as Pointer;
    const g8 = await prove(8);
    const forged = {
      release_id: g8.next.release_id,
      release_sha256: g8.next.release_sha256,
    } as unknown as VerifiedRelease;
    const j = e.mem.readText(`${STORE}/journal.jsonl`);
    const c = currentText(e.mem);
    await expect(
      store.compareAndSet(
        { commit_seq: cur.commit_seq },
        { ...g8.next, commit_seq: cur.commit_seq + 1 },
        forged,
      ),
    ).rejects.toMatchObject({ code: 'E_INTERNAL', detail: { reason: 'proof_unissued' } });
    expect(e.mem.readText(`${STORE}/journal.jsonl`)).toBe(j);
    expect(currentText(e.mem)).toBe(c);
  });

  it('别的存储根的证明 -> E_INTERNAL proof_unbound,且不在该根下建任何东西', async () => {
    const { e, p, prove } = await setup();
    const g8 = await prove(8);
    const other = createLocalPointerStore({ ...p.deps, root: '/other/store' });
    await expect(
      other.compareAndSet({ absent: true }, { ...g8.next, commit_seq: 1 }, g8.proof),
    ).rejects.toMatchObject({ code: 'E_INTERNAL', detail: { reason: 'proof_unbound' } });
    expect(e.mem.exists('/other')).toBe(false);
  });

  it('证明的 (generation, revision) 与 next 不符 -> proof_unbound,不写 intent', async () => {
    const { e, store, prove } = await setup();
    const cur = (await store.read()) as Pointer;
    const g8 = await prove(8);
    const j = e.mem.readText(`${STORE}/journal.jsonl`);
    for (const bad of [{ revision: 1 }, { generation: 9 }]) {
      await expect(
        store.compareAndSet(
          { commit_seq: cur.commit_seq },
          { ...g8.next, ...bad, commit_seq: cur.commit_seq + 1 },
          g8.proof,
        ),
      ).rejects.toMatchObject({ code: 'E_INTERNAL', detail: { reason: 'proof_unbound' } });
    }
    expect(e.mem.readText(`${STORE}/journal.jsonl`)).toBe(j);
  });

  it('Q8:验证之后、CAS 之前 RELEASE.json 被换走 -> 锁内复算拒绝(E_RELEASE_TAMPERED),不写 intent,current 不动', async () => {
    const { e, store, prove } = await setup();
    const cur = (await store.read()) as Pointer;
    const g8 = await prove(8);
    const j = e.mem.readText(`${STORE}/journal.jsonl`);
    const c = currentText(e.mem);
    const disk = JSON.parse(e.mem.readText(`${rel('r-g8-v0')}/RELEASE.json`)) as Record<
      string,
      unknown
    >;
    e.mem.overwrite(`${rel('r-g8-v0')}/RELEASE.json`, canonicalJson({ ...disk, generation: 99 }));
    await expect(
      store.compareAndSet(
        { commit_seq: cur.commit_seq },
        { ...g8.next, commit_seq: cur.commit_seq + 1 },
        g8.proof,
      ),
    ).rejects.toMatchObject({ code: 'E_RELEASE_TAMPERED' });
    expect(e.mem.readText(`${STORE}/journal.jsonl`)).toBe(j);
    expect(currentText(e.mem)).toBe(c);
  });

  it('对照:真证明 + 未被改动 -> 提交成功', async () => {
    const { store, prove } = await setup();
    const cur = (await store.read()) as Pointer;
    const g8 = await prove(8);
    await expect(
      store.compareAndSet(
        { commit_seq: cur.commit_seq },
        { ...g8.next, commit_seq: cur.commit_seq + 1 },
        g8.proof,
      ),
    ).resolves.toEqual({ ok: true });
  });
});

describe('#11 C3 恢复:先 fsync current 目录项,再写 done', () => {
  async function c3() {
    const e = makePubEnv();
    await e.proc().pub.publish(await e.req(1, 0));
    const f = new FaultFs(e.mem);
    f.crashWhen(
      (op, p) => op === 'fsyncDir' && p === STORE && (currentText(e.mem) ?? '').includes('r-g2-v0'),
    );
    await e.proc({ fs: f, pid: 200 }).pub.publish(await e.req(2, 0));
    expect(f.dead).toBe(true);
    expect(journalRows(e.mem).at(-1)).toMatchObject({ t: 'intent', release_id: 'r-g2-v0' });
    return e;
  }

  it('操作序:repair 里 fsyncDir(root) 先于追加 done 的 write', async () => {
    const e = await c3();
    const f = new FaultFs(e.mem);
    const rep = await e.proc({ fs: f, pid: 300, alive: (pid) => pid !== 200 }).pub.repair();
    expect(rep.intent_resolved).toBe('done');
    const jw = f.trace.findIndex((t) => t.op === 'write' && t.path === `${STORE}/journal.jsonl`);
    const fd = f.trace.findIndex((t) => t.op === 'fsyncDir' && t.path === STORE);
    expect(jw).toBeGreaterThanOrEqual(0);
    expect(fd).toBeGreaterThanOrEqual(0);
    expect(fd).toBeLessThan(jw);
  });

  it('fsyncDir 失败 -> 不写 done(journal 末行仍是 intent),重入仍是 C3 可再修', async () => {
    const e = await c3();
    const f = new FaultFs(e.mem);
    f.failWhen((op, p) => op === 'fsyncDir' && p === STORE);
    await expect(
      e.proc({ fs: f, pid: 300, alive: (pid) => pid !== 200 }).pub.repair(),
    ).rejects.toBeTruthy();
    expect(journalRows(e.mem).at(-1)).toMatchObject({ t: 'intent' });
    const again = await e.proc({ pid: 301, alive: (pid) => pid !== 200 }).pub.repair();
    expect(again.intent_resolved).toBe('done');
  });

  it('CAS 接管死亡持有者:先补写 done,再写自己的 intent(交接序)', async () => {
    const { e, p, prove } = await setup();
    const g8 = await prove(8);
    const g9 = await prove(9);
    const cur = (await createLocalPointerStore(p.deps).read()) as Pointer;
    // pid 100 提交 g8,在 fsync 目录(线性化之后、done 之前)被杀:current 已换、done 未写、锁仍在
    const f = new FaultFs(e.mem);
    f.crashWhen(
      (op, path) =>
        op === 'fsyncDir' && path === STORE && (currentText(e.mem) ?? '').includes('r-g8-v0'),
    );
    await expect(
      createLocalPointerStore({ ...p.deps, fs: f }).compareAndSet(
        { commit_seq: cur.commit_seq },
        { ...g8.next, commit_seq: cur.commit_seq + 1 },
        g8.proof,
      ),
    ).rejects.toBeTruthy();
    expect(journalRows(e.mem).at(-1)).toMatchObject({ t: 'intent', release_id: 'r-g8-v0' });
    const q = e.proc({ pid: 300, alive: (pid) => pid !== 100 });
    const store = createLocalPointerStore(q.deps);
    await expect(
      store.compareAndSet(
        { commit_seq: cur.commit_seq + 1 },
        { ...g9.next, commit_seq: cur.commit_seq + 2 },
        g9.proof,
      ),
    ).resolves.toEqual({ ok: true });
    const rows = journalRows(e.mem).map((r) => `${r.t}:${r.release_id}`);
    expect(rows.slice(-3)).toEqual(['done:r-g8-v0', 'intent:r-g9-v0', 'done:r-g9-v0']);
  });
});

describe('#12 X1:指针指向的版本清单做全量复算', () => {
  async function mutated(f: (o: Record<string, unknown>) => Record<string, unknown>) {
    const e = makePubEnv();
    const p = e.proc();
    await p.pub.publish(await e.req(1, 0));
    const path = `${rel('r-g1-v0')}/RELEASE.json`;
    const o = JSON.parse(e.mem.readText(path)) as Record<string, unknown>;
    e.mem.overwrite(path, canonicalJson(f(o)));
    return { e, p };
  }
  it('对照:未改动 -> inspect ok', async () => {
    const e = makePubEnv();
    const p = e.proc();
    await p.pub.publish(await e.req(1, 0));
    expect((await p.inspector.inspect()).status).toBe('ok');
  });
  it.each([
    [
      '改 generation(保留 release_sha256 字段)',
      (o: Record<string, unknown>) => ({ ...o, generation: 5 }),
    ],
    ['删 files(保留 release_sha256 字段)', (o: Record<string, unknown>) => ({ ...o, files: [] })],
    [
      '改 release_id(保留 release_sha256 字段)',
      (o: Record<string, unknown>) => ({ ...o, release_id: 'r-other' }),
    ],
  ])('%s -> inspect=corrupt(release_mismatch);CAS 拒绝', async (_n, f) => {
    const { e, p } = await mutated(f);
    const ins = await p.inspector.inspect();
    expect(ins).toMatchObject({ status: 'corrupt', corrupt_reason: 'release_mismatch' });
    const st = await loadState(e.mem, layout(STORE), { checkRelease: true });
    expect(() => assertConsistent(st, { allowPending: false, checkRelease: true })).toThrow();
    const out = await p.pub.publish(await e.req(2, 0));
    expect(out.kind).toBe('aborted');
  });
  // G-X1-TUPLE:清单自洽(release_sha256 已按新正文重算)但与指针元组不符 —— 只有元组比较能拦
  it.each([
    ['generation 与指针不符', { generation: 5 } as Record<string, unknown>],
    ['release_id 与指针目录不符', { release_id: 'r-other' } as Record<string, unknown>],
  ])('清单自洽但%s -> inspect=corrupt(release_mismatch);CAS 拒绝', async (_n, patch) => {
    const { e, p } = await mutated((o) => {
      const { release_sha256: _drop, ...body } = { ...o, ...patch };
      void _drop;
      return { ...body, release_sha256: sha256Hex(canonicalJson(body)) };
    });
    expect(await p.inspector.inspect()).toMatchObject({
      status: 'corrupt',
      corrupt_reason: 'release_mismatch',
    });
    expect((await p.pub.publish(await e.req(2, 0))).kind).toBe('aborted');
  });
});

describe('journal parseRow:行为 null / 非对象 -> E_STORE_CORRUPT,不是裸 TypeError', () => {
  it.each(['null', '1', '"x"', '[]'])('行内容 %s', (txt) => {
    let err: unknown;
    try {
      parseJournal(utf8(`${txt}\n`));
    } catch (e) {
      err = e;
    }
    expect(isKwError(err, 'E_STORE_CORRUPT')).toBe(true);
  });
});

describe('R4#5 readFact 形状(摘要自洽且已提交的 facts.json)', () => {
  const idOf = 'r-g1-v0';
  async function withFacts(facts: unknown) {
    const e = makePubEnv();
    const p = e.proc();
    const req = await e.req(1, 0, {
      extra: { 'facts.json': canonicalJson({ release_id: idOf, facts }) },
    });
    expect((await p.pub.publish(req)).kind).toBe('committed');
    return { e, p };
  }
  const GOOD = {
    page: 'p',
    anchor: 'a',
    entity: { type: 't', key: 'k' },
    attribute: 'a',
    scope: '',
    outcome: 'current',
    rows: [],
  };
  const ROW = { row_id: 'x', status: 'current', reason: '', value: 'v', evidence: [] };
  it.each([
    ['记录为 null', { 'f-1': null }],
    ['facts 是数组', [GOOD]],
    ['记录缺 entity', { 'f-1': { ...GOOD, entity: undefined } }],
    ['outcome 非法', { 'f-1': { ...GOOD, outcome: 'x' } }],
    ['rows 不是数组', { 'f-1': { ...GOOD, rows: {} } }],
    ['缺 page', { 'f-1': { ...GOOD, page: undefined } }],
    ['缺 scope', { 'f-1': { ...GOOD, scope: undefined } }],
    ['行缺 row_id', { 'f-1': { ...GOOD, rows: [{ ...ROW, row_id: undefined }] } }],
    ['行 evidence 含非对象', { 'f-1': { ...GOOD, rows: [{ ...ROW, evidence: [null] }] } }],
  ])('%s -> E_RELEASE_TAMPERED(fact_shape),不返回 null', async (_n, facts) => {
    const { p } = await withFacts(facts);
    const h = await p.reader().open();
    const id = Array.isArray(facts) ? '0' : 'f-1';
    await expect(h.readFact(id)).rejects.toMatchObject({
      code: 'E_RELEASE_TAMPERED',
      detail: { reason: 'fact_shape' },
    });
  });
  it('对照:形状正确的记录(含一行)照常返回', async () => {
    const good = { ...GOOD, rows: [ROW] };
    const { p } = await withFacts({ 'f-1': good });
    const h = await p.reader().open();
    await expect(h.readFact('f-1')).resolves.toEqual(good);
  });
  it('答题器:facts.json 索引里有 null 记录 -> E_RELEASE_TAMPERED(不是 TypeError)', async () => {
    const view = {
      readPage: async () => ({
        text: JSON.stringify({ release_id: idOf, facts: { 'f-1': null } }),
      }),
      readFact: async () => {
        throw new Error('unreachable');
      },
    };
    const q = { expect: { fact_key: 'task/a/status' } } as unknown as Question;
    await expect(answerFromWiki(view as never, q, async () => null)).rejects.toMatchObject({
      code: 'E_RELEASE_TAMPERED',
    });
  });
});

describe('租约续期竞态(R4 小项 / R8 小项)', () => {
  async function opened(rec: RecordingFs | null = null) {
    const e = makePubEnv();
    await e.proc().pub.publish(await e.req(1, 0));
    const pr = e.proc({ ...(rec ? { fs: rec } : {}) });
    const ticks: Array<() => void> = [];
    const h = await pr.reader({ every: (_ms, fn) => (ticks.push(fn), () => undefined) }).open();
    return { e, pr, ticks, h };
  }
  const leaseDir = `${STORE}/leases/r-g1-v0`;

  it('续期被观察到:推进注入时钟后触发一次,租约 expires_at 前推', async () => {
    const { e, pr, ticks, h } = await opened();
    const name = e.mem.list(leaseDir)[0] as string;
    const before = (JSON.parse(e.mem.readText(`${leaseDir}/${name}`)) as { expires_at: string })
      .expires_at;
    await pr.deps.sleep(60_000);
    ticks[0]?.();
    await flush();
    const after = (JSON.parse(e.mem.readText(`${leaseDir}/${name}`)) as { expires_at: string })
      .expires_at;
    expect(Date.parse(after)).toBeGreaterThan(Date.parse(before));
    await h.close();
  });

  it('close 等待在途续期:续期的 rename 完成之前 close 不返回,返回后租约目录为空(不被续期复活)', async () => {
    const e0 = makePubEnv();
    await e0.proc().pub.publish(await e0.req(1, 0));
    const rec = new RecordingFs(e0.mem);
    const pr = e0.proc({ fs: rec });
    const ticks: Array<() => void> = [];
    const h = await pr.reader({ every: (_ms, fn) => (ticks.push(fn), () => undefined) }).open();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    rec.setHook(async (ev) => {
      if (ev.phase === 'before' && ev.op === 'rename' && ev.path.includes('leases')) await gate;
    });
    ticks[0]?.();
    await flush();
    let done = false;
    const c1 = h.close();
    void c1.then(() => (done = true));
    const c2 = h.close();
    await flush();
    expect(done).toBe(false);
    release();
    await Promise.all([c1, c2]);
    expect(c2).toBe(c1);
    expect(e0.mem.list(leaseDir)).toHaveLength(0);
  });

  it('续期串行:上一次续期的 rename 尚在途时再到的 tick 不再起新续期(只发生一次 rename)', async () => {
    const e0 = makePubEnv();
    await e0.proc().pub.publish(await e0.req(1, 0));
    const rec = new RecordingFs(e0.mem);
    const pr = e0.proc({ fs: rec });
    const ticks: Array<() => void> = [];
    const h = await pr.reader({ every: (_ms, fn) => (ticks.push(fn), () => undefined) }).open();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let renames = 0;
    rec.setHook(async (ev) => {
      if (ev.phase === 'before' && ev.op === 'rename' && ev.path.includes('leases')) {
        renames++;
        await gate;
      }
    });
    ticks[0]?.();
    await flush();
    ticks[0]?.(); // 第一次续期的 rename 仍挂着
    await flush();
    ticks[0]?.();
    await flush();
    expect(renames).toBe(1);
    release();
    await h.close();
    expect(renames).toBe(1);
    expect(e0.mem.list(leaseDir)).toHaveLength(0);
  });

  it('close 之后到来的续期 tick 不再写任何文件', async () => {
    const { e, ticks, h } = await opened();
    await h.close();
    ticks[0]?.();
    await flush();
    expect(e.mem.list(leaseDir)).toHaveLength(0);
  });
});

describe('#10 另一个 FsPort 上签发的证明(同路径串)不能绕过锁内复算', () => {
  it('目标存储里没有该版本 -> E_RELEASE_TAMPERED(cas_release_missing),不写 intent', async () => {
    const { e, prove } = await setup();
    const g8 = await prove(8); // 证明在 e.mem 上签发
    const other = makePubEnv(); // 另一份存储(同样的根路径串),只发布了 g7
    await other.proc().pub.publish(await other.req(7, 0));
    const store = createLocalPointerStore(other.proc().deps);
    const cur = (await store.read()) as Pointer;
    const j = other.mem.readText(`${STORE}/journal.jsonl`);
    await expect(
      store.compareAndSet(
        { commit_seq: cur.commit_seq },
        { ...g8.next, commit_seq: cur.commit_seq + 1 },
        g8.proof,
      ),
    ).rejects.toMatchObject({
      code: 'E_RELEASE_TAMPERED',
      detail: { reason: 'cas_release_missing' },
    });
    expect(other.mem.readText(`${STORE}/journal.jsonl`)).toBe(j);
    expect(e.mem.exists(STORE)).toBe(true);
  });
});

describe('C5 崩溃重入复用 torn 备份:先 fsync 备份与目录项,再截断 journal(G-JOURNAL-TORN-REUSE-FSYNC)', () => {
  it('第二次 repair 的操作序:fsync(torn 备份) < fsyncDir(root) < ftruncate(journal)', async () => {
    const e = makePubEnv();
    await e.proc().pub.publish(await e.req(1, 0));
    // 撕裂写 intent(进程 200 死在 journal 的第一次 write 中途)
    const f = new FaultFs(e.mem);
    let nth = 0;
    f.before = (op, p) => {
      if (op === 'write' && p === `${STORE}/journal.jsonl` && ++nth === 1)
        f.crashAt(f.count - 1, true);
    };
    await e.proc({ fs: f, pid: 200 }).pub.publish(await e.req(2, 0));
    expect(f.dead).toBe(true);
    // 第一次 repair(进程 300):torn 备份已落盘,在 journal 的 ftruncate 处崩溃
    const f1 = new FaultFs(e.mem);
    f1.crashWhen((op, p) => op === 'ftruncate' && p === `${STORE}/journal.jsonl`);
    await expect(
      e.proc({ fs: f1, pid: 300, alive: (pid) => pid !== 200 }).pub.repair(),
    ).rejects.toBeTruthy();
    expect(f1.dead).toBe(true);
    expect(e.mem.list(STORE).filter((n) => n.startsWith('journal.jsonl.torn-'))).toHaveLength(1);
    // 第二次 repair(进程 301):复用备份
    const f2 = new FaultFs(e.mem);
    const rep = await e
      .proc({ fs: f2, pid: 301, alive: (pid) => pid !== 200 && pid !== 300 })
      .pub.repair();
    expect(rep.torn_journal_moved).toBe(true);
    expect(e.mem.list(STORE).filter((n) => n.startsWith('journal.jsonl.torn-'))).toHaveLength(1);
    const tr = f2.trace;
    const iTrunc = tr.findIndex((t) => t.op === 'ftruncate' && t.path === `${STORE}/journal.jsonl`);
    const iSync = tr.findIndex((t) => t.op === 'fsync' && /journal\.jsonl\.torn-/.test(t.path));
    const iDir = tr.findIndex((t, i) => i > iSync && t.op === 'fsyncDir' && t.path === STORE);
    expect(iSync).toBeGreaterThanOrEqual(0);
    expect(iSync).toBeLessThan(iDir);
    expect(iDir).toBeLessThan(iTrunc);
  });
});
