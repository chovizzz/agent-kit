import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { NodeFs } from '../../src/fs/node-fs.js';
import { createLocalPointerStore } from '../../src/publish/store.js';
import { verifyPrefix } from '../../src/publish/verify.js';
import type { ReleaseJson } from '../../src/render/types.js';
import { canonicalJson, sha256Hex } from '../../src/util/hash.js';
import { runNode, tmpRoot, transpileClosure } from '../helpers/real-process.js';

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
/** 最小但自洽的真版本目录(files 为空;RELEASE.json 按正文复算摘要)——证明由真 verifyPrefix 签发(KW1h #10)。 */
function writeRelease(root: string, id: string, gen: number): ReleaseJson {
  const body = {
    kw_contract: 1,
    release_id: id,
    snapshot_id: 's',
    generation: gen,
    revision: 0,
    snapshot_created_at: '2026-06-01T00:00:00.000Z',
    merger_version: 'm',
    renderer_version: 'r',
    files: [],
    counts: { facts: 0, current: 0, conflict: 0, unconfirmed: 0, superseded: 0 },
  };
  const rel = { ...body, release_sha256: sha256Hex(canonicalJson(body)) } as ReleaseJson;
  mkdirSync(join(root, 'releases', id), { mode: 0o700 });
  writeFileSync(join(root, 'releases', id, 'RELEASE.json'), canonicalJson(rel));
  return rel;
}

/**
 * 只转译子进程脚本动态导入的入口及其相对导入闭包(不再整棵 src 同步转译:后者随 src 增长,在满负载验证机上把用例顶到超时)。
 * 子进程若导入了清单外的模块，动态 import 直接失败、用例变红(不会静默漏转)。
 */
function transpileFor(outDir: string, entries: readonly string[]): string {
  let src = '';
  for (const e of entries) src = transpileClosure(outDir, e);
  return src;
}

describe('真子进程(NodeFs + 临时目录)', () => {
  it('T6.3 真进程:两个子进程并发提交 g8 / g9,提交序列严格单调,最终 current = g9', async () => {
    const base = tmpRoot('kw-t63-');
    roots.push(base);
    const src = transpileFor(join(base, 'dist'), [
      'fs/node-fs.ts',
      'publish/store.ts',
      'publish/commit.ts',
      'publish/verify.ts',
      'publish/release-json.ts',
    ]);
    const root = join(base, 'store');
    mkdirSync(join(root, 'releases'), { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
    const rels = new Map<string, ReleaseJson>();
    for (const [id, g] of [
      ['r7', 7],
      ['r8', 8],
      ['r9', 9],
    ] as const)
      rels.set(id, writeRelease(root, id, g));
    const fs = new NodeFs();
    const store = createLocalPointerStore({
      fs,
      root,
      clock: { now: () => new Date() },
      host: 'real',
      pid: process.pid,
      isPidAlive: () => true,
      sleep: async () => undefined,
      newNonce: () => `parent-${Math.random().toString(36).slice(2)}`,
      lockTimeoutMs: 20000,
    });
    const r7 = rels.get('r7') as ReleaseJson;
    await store.compareAndSet(
      { absent: true },
      {
        v: 1,
        release_id: 'r7',
        generation: 7,
        revision: 0,
        release_sha256: r7.release_sha256,
        commit_seq: 1,
      },
      await verifyPrefix(fs, join(root, 'releases', 'r7'), r7),
    );
    const start = join(base, 'go');
    const script = join(import.meta.dirname, 'child', 'cas-child.mjs');
    const mk = (id: string, gen: number) =>
      runNode(script, [
        src,
        JSON.stringify({ root, id, gen, sha: (rels.get(id) as ReleaseJson).release_sha256, start }),
      ]);
    const p8 = mk('r8', 8);
    const p9 = mk('r9', 9);
    writeFileSync(start, '');
    const [o8, o9] = await Promise.all([p8, p9]);
    expect([o8.code, o9.code], o8.err + o9.err).toEqual([0, 0]);
    const k8 = (JSON.parse(o8.out) as { kind: string }).kind;
    expect((JSON.parse(o9.out) as { kind: string }).kind).toBe('ok');
    expect(['ok', 'stale']).toContain(k8);
    const rows = readFileSync(join(root, 'journal.jsonl'), 'utf8')
      .split('\n')
      .filter((x) => x !== '')
      .map((x) => JSON.parse(x) as { t: string; commit_seq: number; generation: number });
    const dones = rows.filter((r) => r.t === 'done');
    dones.forEach((d, i) => expect(d.commit_seq).toBe(i + 1));
    expect(dones.map((d) => d.generation)).toEqual(k8 === 'ok' ? [7, 8, 9] : [7, 9]);
    expect(JSON.parse(readFileSync(join(root, 'current'), 'utf8'))).toMatchObject({
      release_id: 'r9',
      generation: 9,
    });
    expect(existsSync(join(root, '.lock'))).toBe(false);
  });

  it('T6.3b 真进程:读者进程无锁循环 read / highWaterMark,同时写者连续 rename 覆盖 current:读者从不见 E_STORE_CORRUPT(KW1h readSmallFile 重试的真盘见证)', async () => {
    const base = tmpRoot('kw-t63b-');
    roots.push(base);
    const src = transpileFor(join(base, 'dist'), ['fs/node-fs.ts', 'publish/store.ts']);
    const root = join(base, 'store');
    mkdirSync(join(root, 'releases'), { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
    const N = 120;
    const rels: ReleaseJson[] = [];
    for (let i = 1; i <= N; i++) rels.push(writeRelease(root, `r${i}`, i));
    const store = createLocalPointerStore({
      fs: new NodeFs(),
      root,
      clock: { now: () => new Date() },
      host: 'real',
      pid: process.pid,
      isPidAlive: () => true,
      sleep: async () => undefined,
      newNonce: () => `w-${Math.random().toString(36).slice(2)}`,
      lockTimeoutMs: 20000,
    });
    const ready = join(base, 'ready');
    const stop = join(base, 'stop');
    const reader = runNode(join(import.meta.dirname, 'child', 'read-child.mjs'), [
      src,
      JSON.stringify({ root, ready, stop }),
    ]);
    const fs = new NodeFs();
    const commit = async (i: number, expectSeq: number | null): Promise<void> => {
      const rel = rels[i - 1] as ReleaseJson;
      const r = await store.compareAndSet(
        expectSeq === null ? { absent: true } : { commit_seq: expectSeq },
        {
          v: 1,
          release_id: rel.release_id,
          generation: rel.generation,
          revision: 0,
          release_sha256: rel.release_sha256,
          commit_seq: i,
        },
        await verifyPrefix(fs, join(root, 'releases', rel.release_id), rel),
      );
      expect(r).toEqual({ ok: true });
    };
    await commit(1, null);
    for (let t = 0; !existsSync(ready) && t < 2000; t++) await new Promise((r) => setTimeout(r, 5));
    for (let i = 2; i <= N; i++) await commit(i, i - 1);
    writeFileSync(stop, '');
    const out = await reader;
    expect(out.code, out.err).toBe(0);
    const res = JSON.parse(out.out) as { reads: number; nbad: number; bad: string[] };
    expect(res.bad).toEqual([]);
    expect(res.reads).toBeGreaterThan(0);
  }, 90_000);

  it('T7.5 真进程:两个进程共享 data_dir,每日上限只够其一:合计 charged ≤ daily_max,第二个 Denied(daily)', async () => {
    const base = tmpRoot('kw-t75-');
    roots.push(base);
    const src = transpileFor(join(base, 'dist'), [
      'fs/node-fs.ts',
      'budget/ledger.ts',
      'budget/gate.ts',
    ]);
    const dir = join(base, 'ledger');
    mkdirSync(dir, { mode: 0o700 });
    const start = join(base, 'go');
    const hs = join(base, 'hs');
    mkdirSync(hs);
    const budget = {
      call_max_tokens: 1000,
      build_max_tokens: 1000,
      daily_max_tokens: 1000,
      max_concurrency: 4,
      timezone: 'UTC',
      unit: 'tokens',
    };
    const script = join(import.meta.dirname, 'child', 'ledger-child.mjs');
    const mk = (id: string, other: string) =>
      runNode(script, [
        src,
        JSON.stringify({
          dir,
          start,
          budget,
          build: `b-${id}`,
          now: '2026-06-01T08:00:00Z',
          hs,
          id,
          other,
          waitMs: 2500,
        }),
      ]);
    const pa = mk('A', 'B');
    const pb = mk('B', 'A');
    // 握手:两个子进程都已构造完毕(ready)才放行,保证二者在同一窗口竞争账本锁
    for (
      let t = 0;
      t < 4000 && !(existsSync(join(hs, 'ready-A')) && existsSync(join(hs, 'ready-B')));
      t++
    )
      await new Promise((r) => setTimeout(r, 5));
    expect(existsSync(join(hs, 'ready-A')) && existsSync(join(hs, 'ready-B'))).toBe(true);
    writeFileSync(start, '');
    const res = await Promise.all([pa, pb]);
    expect(
      res.map((r) => r.code),
      res.map((r) => r.err).join(),
    ).toEqual([0, 0]);
    const outs = res.map(
      (r) =>
        JSON.parse(r.out) as {
          r: { kind: string; layer?: string };
          hs: { hit: boolean; timedOut: boolean };
        },
    );
    // 交错见证:两个进程都走到了临界区内的握手点;恰一个在临界区里等满了超时(对方被锁挡在外面)。
    // 去掉账本锁(M-LEDGER-LOCK):两者同时在临界区内、互相看见,无人超时,且各自按旧状态放行 -> 本断言与下面的超额断言都红。
    expect(outs.map((o) => o.hs.hit)).toEqual([true, true]);
    expect(outs.filter((o) => o.hs.timedOut)).toHaveLength(1);
    expect(outs.filter((o) => o.r.kind === 'reserved')).toHaveLength(1);
    expect(outs.filter((o) => o.r.kind === 'denied').map((o) => o.r)).toEqual([
      { kind: 'denied', layer: 'daily' },
    ]);
    const reserved = readFileSync(join(dir, 'usage.jsonl'), 'utf8')
      .split('\n')
      .filter((x) => x !== '')
      .map((x) => JSON.parse(x) as { t: string; tokens?: number })
      .filter((r) => r.t === 'reserve');
    expect(reserved.reduce((n, r) => n + (r.tokens ?? 0), 0)).toBeLessThanOrEqual(1000);
  }, 60_000);
});
