import { describe, expect, it } from 'vitest';
import { KwError } from '../../src/ports/errors.js';
import { createLocalPointerStore } from '../../src/publish/store.js';
import type { PointerStore, PublishOutcome } from '../../src/publish/types.js';
import { CrashError, FaultFs, InjectedIoError } from '../helpers/fault-fs.js';
import { STORE, currentText, journalRows, makePubEnv } from '../helpers/pub-env.js';

const codeOf = (o: PublishOutcome): string => (o.kind === 'aborted' ? o.code : o.kind);

describe('Publisher 状态机:正向', () => {
  it('首次发布:COMMITTED;current / journal(intent→done)/ 版本目录只读 / build_close(published)', async () => {
    const e = makePubEnv();
    const p = e.proc();
    const out = await p.pub.publish(await e.req(1, 0));
    expect(out).toMatchObject({ kind: 'committed', release_id: 'r-g1-v0' });
    const cur = JSON.parse(currentText(e.mem) as string) as Record<string, unknown>;
    expect(cur).toMatchObject({
      v: 1,
      release_id: 'r-g1-v0',
      generation: 1,
      revision: 0,
      commit_seq: 1,
    });
    expect(journalRows(e.mem).map((r) => r.t)).toEqual(['intent', 'done']);
    expect(e.mem.modeOf(`${STORE}/releases/r-g1-v0`)).toBe(0o555);
    expect(e.mem.modeOf(`${STORE}/releases/r-g1-v0/index.md`)).toBe(0o444);
    expect(e.budget.closed.at(-1)).toMatchObject({ outcome: 'published' });
    expect(
      e.mem.list(STORE).filter((n) => n.startsWith('.tmp-') || n.startsWith('current.tmp-')),
    ).toEqual([]);
    expect(await p.inspector.inspect()).toMatchObject({
      status: 'ok',
      pending: 'none',
      orphan_releases: [],
    });
  });

  it('连续发布:commit_seq 严格递增;同快照重建(同代际、更高修订)允许且不覆盖旧修订目录', async () => {
    const e = makePubEnv();
    const p = e.proc();
    await p.pub.publish(await e.req(1, 0));
    const before = e.mem.readText(`${STORE}/releases/r-g1-v0/index.md`);
    const o2 = await p.pub.publish(await e.req(1, 1, { salt: 'rebuilt' }));
    const o3 = await p.pub.publish(await e.req(2, 0));
    expect([o2.kind, o3.kind]).toEqual(['committed', 'committed']);
    expect(
      journalRows(e.mem)
        .filter((r) => r.t === 'done')
        .map((r) => r.commit_seq),
    ).toEqual([1, 2, 3]);
    expect(e.mem.readText(`${STORE}/releases/r-g1-v0/index.md`)).toBe(before);
    expect(e.mem.exists(`${STORE}/releases/r-g1-v1`)).toBe(true);
  });

  it('对已存在的版本目录再发布同 id -> E_RELEASE_EXISTS,不覆盖(T6.4 后半)', async () => {
    const e = makePubEnv();
    const p = e.proc();
    await p.pub.publish(await e.req(1, 0));
    const snap = e.mem.readText(`${STORE}/releases/r-g1-v0/index.md`);
    const out = await p.pub.publish(await e.req(1, 5, { id: 'r-g1-v0', salt: 'other' }));
    expect(out).toMatchObject({ kind: 'aborted', code: 'E_RELEASE_EXISTS' });
    expect(e.mem.readText(`${STORE}/releases/r-g1-v0/index.md`)).toBe(snap);
    expect(e.mem.list(STORE).filter((n) => n.startsWith('.tmp-'))).toEqual([]);
  });
});

describe('PRECHECK(§11.3 ①–⑦)与 T2.3 / T2.5 的发布侧断言', () => {
  it('T2.3:封存后 files/ 多出文件 -> 发布入口同样拒(E_SNAPSHOT_EXTRA_FILE),current 不变、无暂存残留', async () => {
    const e = makePubEnv();
    const p = e.proc();
    await p.pub.publish(await e.req(1, 0));
    const before = currentText(e.mem);
    const r = await e.req(2, 0);
    e.mem.writeFile(`${r.snapshotDir}/files/docs/extra.md`, 'x');
    expect(codeOf(await p.pub.publish(r))).toBe('E_SNAPSHOT_EXTRA_FILE');
    expect(currentText(e.mem)).toBe(before);
    expect(e.mem.exists(`${STORE}/releases/r-g2-v0`)).toBe(false);
  });
  it('T2.5:未封存(.partial)的快照 -> E_SNAPSHOT_UNSEALED(退出码 6),current 不变', async () => {
    const e = makePubEnv();
    const p = e.proc();
    const r = await e.req(1, 0);
    expect(codeOf(await p.pub.publish({ ...r, snapshotDir: `${r.snapshotDir}.partial` }))).toBe(
      'E_SNAPSHOT_UNSEALED',
    );
    expect(currentText(e.mem)).toBeNull();
  });
  it('发布与快照不符(snapshot_id) -> E_SNAPSHOT_MISMATCH', async () => {
    const e = makePubEnv();
    const p = e.proc();
    const a = await e.req(1, 0);
    const b = await e.req(2, 0);
    expect(codeOf(await p.pub.publish({ ...a, snapshotDir: b.snapshotDir }))).toBe(
      'E_SNAPSHOT_MISMATCH',
    );
  });
  it('否决发布:verdict 不 ok -> E_BUDGET_VETO,build_close(vetoed);verdict 由 Publisher 自己调用', async () => {
    const e = makePubEnv();
    e.budget.next = { ok: false, violations: [{ code: 'overrun', count: 1 }] };
    const out = await e.proc().pub.publish(await e.req(1, 0));
    expect(codeOf(out)).toBe('E_BUDGET_VETO');
    expect(e.budget.verdicts).toEqual(['b-1-0']);
    expect(e.budget.closed.at(-1)).toMatchObject({ outcome: 'vetoed' });
    expect(currentText(e.mem)).toBeNull();
  });
  it('构建不完整标记 -> E_BUILD_INCOMPLETE;非 local 后端 -> E_BACKEND_UNAVAILABLE', async () => {
    const e = makePubEnv();
    const p = e.proc();
    expect(codeOf(await p.pub.publish({ ...(await e.req(1, 0)), incomplete: true }))).toBe(
      'E_BUILD_INCOMPLETE',
    );
    expect(codeOf(await p.pub.publish({ ...(await e.req(1, 0)), backend: 'ssh' }))).toBe(
      'E_BACKEND_UNAVAILABLE',
    );
  });
  it('渲染产物不自洽(多一个未列出文件 / 摘要不符 / 悬空链接)-> 拒绝', async () => {
    const e = makePubEnv();
    const p = e.proc();
    const a = await e.req(1, 0);
    const extra = {
      ...a,
      rendered: {
        ...a.rendered,
        files: [...a.rendered.files, { path: 'zz.md', bytes: new Uint8Array([65]) }],
      },
    };
    expect(codeOf(await p.pub.publish(extra))).toBe('E_RENDER_INCONSISTENT');
    const files = a.rendered.files.map((f) =>
      f.path === 'index.md' ? { ...f, bytes: new Uint8Array([66]) } : f,
    );
    expect(codeOf(await p.pub.publish({ ...a, rendered: { ...a.rendered, files } }))).toBe(
      'E_RENDER_INCONSISTENT',
    );
    // 自洽(清单 / 摘要都对)但含悬空链接的产物:只有 PRECHECK ⑤ 的链接核对能拦下
    const dangling = await e.req(1, 0, {
      id: 'r-dang',
      extra: { 'dangling.md': '# d\n[x](missing.md)\n' },
    });
    expect(codeOf(await p.pub.publish(dangling))).toBe('E_RENDER_DANGLING_LINK');
  });
});

describe('T6.1 提交前任一点失败 / 杀进程:current 字节不变', () => {
  it('在每个变更类操作点注入 I/O 失败(进程继续):aborted 或 committed_unconfirmed;提交前的点 current 字节不变', async () => {
    // 先空跑数出操作数
    const base = makePubEnv();
    const probe = new FaultFs(base.mem);
    await base.proc({ fs: probe }).pub.publish(await base.req(1, 0));
    await base.proc({ fs: probe }).pub.publish(await base.req(2, 0));
    const total = probe.count;
    expect(total).toBeGreaterThan(20);
    // 每个注入点都从「已发布 g1」这同一个前置状态出发:前置(封存快照、首次发布)只做一次,
    // 各点在其深拷贝上独立运行(fork 的 mem / 预算 / 时钟各自一份),与逐点重做前置的状态内容相同(仅 inode 编号因快照提前封存而不同,用例不依赖它)。
    const seed = makePubEnv();
    await seed.proc().pub.publish(await seed.req(1, 0));
    await seed.req(2, 0);
    await seed.req(3, 0);
    for (let k = 0; k < total; k++) {
      const e = seed.fork();
      const before = currentText(e.mem);
      const f = new FaultFs(e.mem);
      let idx = 0;
      f.failWhen(() => idx++ === k);
      const out = await e.proc({ fs: f, pid: 200 }).pub.publish(await e.req(2, 0));
      const cur = currentText(e.mem);
      if (out.kind === 'committed_unconfirmed') {
        expect(JSON.parse(cur as string)).toMatchObject({ release_id: 'r-g2-v0' });
      } else if (out.kind === 'committed') {
        expect(JSON.parse(cur as string)).toMatchObject({ release_id: 'r-g2-v0' });
      } else {
        expect(cur, `fail@${k} ${f.trace[k]?.op}`).toBe(before);
        expect(out.kind).toBe('aborted');
      }
      // 之后可恢复并继续发布
      const p2 = e.proc({ pid: 300, alive: (pid) => pid !== 200 });
      await p2.pub.repair();
      const again = await p2.pub.publish(await e.req(3, 0, { id: `r-g3-k${k}` }));
      expect(again.kind).toBe('committed');
    }
  });

  it('VERIFIED 之前版本目录被篡改 -> aborted(E_RELEASE_TAMPERED)、目录被隔离、current 不变(M-PUB-ORDER 见证)', async () => {
    const e = makePubEnv();
    const p0 = e.proc();
    await p0.pub.publish(await e.req(1, 0));
    const before = currentText(e.mem);
    const f = new FaultFs(e.mem);
    f.before = async (op, path) => {
      // 版本目录 rename 之后、VERIFIED 之前:改一个页面(清单文件 RELEASE.json 不动)
      if (
        op === 'fsyncDir' &&
        path === `${STORE}/releases` &&
        e.mem.exists(`${STORE}/releases/r-g2-v0/index.md`)
      ) {
        e.mem.overwrite(`${STORE}/releases/r-g2-v0/index.md`, 'tampered');
      }
    };
    const out = await e.proc({ fs: f, pid: 200 }).pub.publish(await e.req(2, 0));
    expect(out).toMatchObject({ kind: 'aborted', code: 'E_RELEASE_TAMPERED' });
    expect(currentText(e.mem)).toBe(before);
    expect(e.mem.list(`${STORE}/releases`).some((n) => n.startsWith('.quarantine-r-g2-v0-'))).toBe(
      true,
    );
    expect(e.mem.exists(`${STORE}/releases/r-g2-v0`)).toBe(false);
  });
});

describe('T6.2 / T6.3 回退拒绝与 CAS(经 publish 的一侧)', () => {
  it('T6.2:先发布 (g5,r0) 再发布 (g4,r0) -> rejected_stale / E_STALE_REJECTED;current 仍为 g5;releases/g4 存在但未被指向', async () => {
    const e = makePubEnv();
    const p = e.proc();
    await p.pub.publish(await e.req(5, 0));
    const before = currentText(e.mem);
    const out = await p.pub.publish(await e.req(4, 0));
    expect(out).toMatchObject({ kind: 'rejected_stale', code: 'E_STALE_REJECTED' });
    expect(currentText(e.mem)).toBe(before);
    expect(e.mem.exists(`${STORE}/releases/r-g4-v0`)).toBe(true);
    expect((await p.inspector.inspect()).orphan_releases).toEqual(['r-g4-v0']);
    // 同代际更低修订同样拒
    await p.pub.publish(await e.req(5, 1));
    expect((await p.pub.publish(await e.req(5, 0, { id: 'r-again', salt: 'x' }))).kind).toBe(
      'rejected_stale',
    );
  });

  it('提交循环:两个发布者读到同一旧指针后另一者先提交 -> 本者重读重比,低版本被拒 / 高版本以新 expect 提交', async () => {
    const e = makePubEnv();
    const a = e.proc({ pid: 100 });
    const b = e.proc({ pid: 200 });
    await a.pub.publish(await e.req(7, 0));
    // b 的 store 在第一次 read 之后,让 a 先提交 g9;随后 b 提交 g8 -> stale
    const realStore = createLocalPointerStore(b.deps);
    let raced = false;
    const racing: PointerStore = {
      read: async () => {
        const c = await realStore.read();
        if (!raced) {
          raced = true;
          await a.pub.publish(await e.req(9, 0));
        }
        return c;
      },
      highWaterMark: () => realStore.highWaterMark(),
      compareAndSet: (x, n, pf) => realStore.compareAndSet(x, n, pf),
    };
    const bb = e.proc({ pid: 200, store: racing });
    expect((await bb.pub.publish(await e.req(8, 0))).kind).toBe('rejected_stale');
    expect(JSON.parse(currentText(e.mem) as string)).toMatchObject({ release_id: 'r-g9-v0' });
    // 高版本:g10 在同样的交错下重读重比后成功
    raced = false;
    const out = await bb.pub.publish(await e.req(10, 0));
    expect(out.kind).toBe('committed');
  });

  it('CAS 重试耗尽 -> aborted(E_CAS_EXHAUSTED),current 不变', async () => {
    const e = makePubEnv();
    const p = e.proc();
    await p.pub.publish(await e.req(1, 0));
    const real = createLocalPointerStore(p.deps);
    const always: PointerStore = {
      read: () => real.read(),
      highWaterMark: () => real.highWaterMark(),
      compareAndSet: async () => ({ ok: false, actual: await real.read() }),
    };
    const before = currentText(e.mem);
    const out = await e.proc({ store: always }).pub.publish(await e.req(2, 0));
    expect(out).toMatchObject({ kind: 'aborted', code: 'E_CAS_EXHAUSTED' });
    expect(currentText(e.mem)).toBe(before);
  });
});

describe('T6.5 current 被删 / 被写坏', () => {
  it('current 被删(journal 有 done)-> E_STORE_CORRUPT,不当首次创建(发布更高版本也拒);inspect 报 corrupt', async () => {
    const e = makePubEnv();
    const p = e.proc();
    await p.pub.publish(await e.req(1, 0));
    e.mem.removeTree(`${STORE}/current`);
    const out = await p.pub.publish(await e.req(2, 0));
    expect(out).toMatchObject({ kind: 'aborted', code: 'E_STORE_CORRUPT' });
    expect(e.mem.exists(`${STORE}/current`)).toBe(false);
    expect((await p.inspector.inspect()).status).toBe('corrupt');
  });
  it('current 被写坏 / 与 journal 不符 -> E_STORE_CORRUPT', async () => {
    const e = makePubEnv();
    const p = e.proc();
    await p.pub.publish(await e.req(1, 0));
    e.mem.overwrite(`${STORE}/current`, '{not json');
    expect(codeOf(await p.pub.publish(await e.req(2, 0)))).toBe('E_STORE_CORRUPT');
    const good = JSON.parse(
      e.mem.readText(`${STORE}/journal.jsonl`).split('\n')[1] as string,
    ) as Record<string, unknown>;
    e.mem.overwrite(
      `${STORE}/current`,
      JSON.stringify({
        v: 1,
        release_id: good['release_id'],
        generation: 1,
        revision: 0,
        release_sha256: 'a'.repeat(64),
        commit_seq: 1,
      }),
    );
    expect(codeOf(await p.pub.publish(await e.req(2, 0)))).toBe('E_STORE_CORRUPT');
  });
});

describe('T6.6 崩溃点 C2 / C3 重启后 repair()', () => {
  async function crashWhen(
    pred: (op: string, path: string, e: ReturnType<typeof makePubEnv>) => boolean,
  ) {
    const e = makePubEnv();
    await e.proc().pub.publish(await e.req(1, 0));
    const before = currentText(e.mem);
    const f = new FaultFs(e.mem);
    f.crashWhen((op, path) => pred(op, path, e));
    await e.proc({ fs: f, pid: 200 }).pub.publish(await e.req(2, 0));
    expect(f.dead).toBe(true);
    return { e, before };
  }
  const restart = (e: ReturnType<typeof makePubEnv>) =>
    e.proc({ pid: 300, alive: (pid) => pid !== 200 });

  it('C2:intent 已写、current 未换 -> repair 追加 abort,current 不变,删 current.tmp-*,可继续发布', async () => {
    const { e, before } = await crashWhen((op, p) => op === 'rename' && p.includes('current.tmp-'));
    expect(journalRows(e.mem).at(-1)).toMatchObject({ t: 'intent', release_id: 'r-g2-v0' });
    const p2 = restart(e);
    expect((await p2.inspector.inspect()).pending).toBe('c2');
    const rep = await p2.pub.repair();
    expect(rep).toMatchObject({ intent_resolved: 'abort', current_tmp_removed: 1 });
    expect(journalRows(e.mem).at(-1)).toMatchObject({ t: 'abort' });
    expect(currentText(e.mem)).toBe(before);
    expect((await p2.pub.repair()).intent_resolved).toBe('none');
    expect((await p2.pub.publish(await e.req(3, 0))).kind).toBe('committed');
  });

  it('C3:current 已换、done 未写 -> repair 追加 done,current 指向新版;inspect 先报 c3;之后可继续发布', async () => {
    const { e } = await crashWhen(
      (op, p, env) =>
        op === 'fsyncDir' && p === STORE && (currentText(env.mem) ?? '').includes('r-g2-v0'),
    );
    const p2 = restart(e);
    const ins = await p2.inspector.inspect();
    expect(ins).toMatchObject({ status: 'ok', pending: 'c3' });
    expect(ins.current?.release_id).toBe('r-g2-v0');
    expect((await p2.pub.repair()).intent_resolved).toBe('done');
    expect(journalRows(e.mem).at(-1)).toMatchObject({ t: 'done', release_id: 'r-g2-v0' });
    expect(JSON.parse(currentText(e.mem) as string)).toMatchObject({
      release_id: 'r-g2-v0',
      commit_seq: 2,
    });
    expect((await p2.pub.publish(await e.req(3, 0))).kind).toBe('committed');
  });

  it('C3 任一字段不符 -> E_STORE_CORRUPT(不按 release_id 猜)', async () => {
    const { e } = await crashWhen(
      (op, p, env) =>
        op === 'fsyncDir' && p === STORE && (currentText(env.mem) ?? '').includes('r-g2-v0'),
    );
    const cur = JSON.parse(currentText(e.mem) as string) as Record<string, unknown>;
    cur['release_sha256'] = 'b'.repeat(64);
    e.mem.overwrite(`${STORE}/current`, JSON.stringify(cur));
    await expect(restart(e).pub.repair()).rejects.toMatchObject({ code: 'E_STORE_CORRUPT' });
  });

  it('C0 / C1:死进程的暂存目录被清理;活进程 / owner 缺失的不删;C1 孤儿版本保留', async () => {
    const { e } = await crashWhen((op, p) => op === 'rename' && p.includes('/.tmp-p200'));
    const p2 = restart(e);
    const ins = await p2.inspector.inspect();
    expect(ins.tmp.map((t) => t.cls)).toEqual(['dead', 'dead']);
    e.mem.mkdirp(`${STORE}/.tmp-stray`);
    const rep = await p2.pub.repair();
    expect(rep.tmp_removed.length).toBe(2);
    expect(e.mem.exists(`${STORE}/.tmp-stray`)).toBe(true); // owner 缺失:不删
    expect((await p2.inspector.inspect()).tmp).toEqual([
      { name: '.tmp-stray', cls: 'unclassified' },
    ]);
  });

  it('C5:journal 末行撕裂 -> 移到 journal.jsonl.torn-*,按上一条 intent 判定;可重入', async () => {
    const e = makePubEnv();
    await e.proc().pub.publish(await e.req(1, 0));
    const f = new FaultFs(e.mem);
    f.crashWhen(() => false);
    // 撕裂写 intent:第 N 个变更操作是 journal 的 write
    let nth = 0;
    f.before = (op, p) => {
      if (op === 'write' && p === `${STORE}/journal.jsonl` && ++nth === 1)
        f.crashAt(f.count - 1, true);
    };
    await e.proc({ fs: f, pid: 200 }).pub.publish(await e.req(2, 0));
    expect(f.dead).toBe(true);
    expect(e.mem.readText(`${STORE}/journal.jsonl`).endsWith('\n')).toBe(false);
    const p2 = restart(e);
    expect((await p2.inspector.inspect()).torn_journal).toBe(true);
    const rep = await p2.pub.repair();
    expect(rep.torn_journal_moved).toBe(true);
    expect(e.mem.list(STORE).some((n) => n.startsWith('journal.jsonl.torn-'))).toBe(true);
    expect(e.mem.readText(`${STORE}/journal.jsonl`).endsWith('\n')).toBe(true);
    expect((await p2.pub.repair()).torn_journal_moved).toBe(false);
    expect((await p2.pub.publish(await e.req(3, 0))).kind).toBe('committed');
  });
});

describe('T6.10 线性化点之后的失败 -> committed_unconfirmed(M-COMMIT-UNKNOWN)', () => {
  async function failAfterCommitPoint(
    pred: (op: string, path: string, linearized: boolean) => boolean,
  ) {
    const e = makePubEnv();
    await e.proc().pub.publish(await e.req(1, 0));
    const f = new FaultFs(e.mem);
    f.failWhen((op, path) =>
      pred(
        op,
        path,
        journalRows(e.mem).at(-1)?.t === 'intent' &&
          JSON.parse(currentText(e.mem) as string).release_id === 'r-g2-v0',
      ),
    );
    const p = e.proc({ fs: f, pid: 200 });
    const out = await p.pub.publish(await e.req(2, 0));
    return { e, out, p };
  }
  it.each([
    [
      'fsync 目录',
      (op: string, path: string, lin: boolean) => lin && op === 'fsyncDir' && path === STORE,
    ],
    [
      '写 done',
      (op: string, path: string, lin: boolean) =>
        lin && op === 'write' && path === `${STORE}/journal.jsonl`,
    ],
  ])(
    '注入「%s」失败:返回 committed_unconfirmed,inspect 与 current 一致,不得是「指针不变」',
    async (_n, pred) => {
      const { e, out, p } = await failAfterCommitPoint(pred);
      expect(out).toEqual({ kind: 'committed_unconfirmed', release_id: 'r-g2-v0' });
      expect(JSON.parse(currentText(e.mem) as string)).toMatchObject({ release_id: 'r-g2-v0' });
      const ins = await p.inspector.inspect();
      expect(ins.current?.release_id).toBe('r-g2-v0');
      expect(ins.pending).toBe('c3');
      const q = e.proc({ pid: 300 });
      expect((await q.pub.repair()).intent_resolved).toBe('done');
      expect(journalRows(e.mem).at(-1)).toMatchObject({ t: 'done', release_id: 'r-g2-v0' });
    },
  );
  it('build_close 失败 -> committed_unconfirmed(回读之后)', async () => {
    const e = makePubEnv();
    e.budget.failClose = true;
    const out = await e.proc().pub.publish(await e.req(1, 0));
    expect(out).toEqual({ kind: 'committed_unconfirmed', release_id: 'r-g1-v0' });
    expect(JSON.parse(currentText(e.mem) as string)).toMatchObject({ release_id: 'r-g1-v0' });
  });
});

describe('T6.7 同文件系统检查(M-SAMEFS)', () => {
  it('暂存目录与 releases/ 不同设备 -> E_STORE_FS,拒绝,不降级拷贝,无残留', async () => {
    const e = makePubEnv();
    const f = new FaultFs(e.mem);
    const orig = f.lstat.bind(f);
    f.lstat = async (p: string) => {
      const st = await orig(p);
      return p.includes('/.tmp-') ? { ...st, dev: '999' } : st;
    };
    const out = await e.proc({ fs: f }).pub.publish(await e.req(1, 0));
    expect(out).toMatchObject({ kind: 'aborted', code: 'E_STORE_FS' });
    expect(currentText(e.mem)).toBeNull();
    expect(e.mem.exists(`${STORE}/releases/r-g1-v0`)).toBe(false);
  });
});

describe('杂项', () => {
  it('KwError 码表含本块新增码且退出码正确', () => {
    expect(new KwError('E_BUDGET_VETO').exitCode).toBe(4);
    expect(new KwError('E_BUILD_INCOMPLETE').exitCode).toBe(5);
    expect(new KwError('E_STALE_REJECTED').exitCode).toBe(7);
  });
  it('CrashError / InjectedIoError 可区分(测试基建自检)', () => {
    expect(new CrashError(1)).not.toBeInstanceOf(InjectedIoError);
  });
});
