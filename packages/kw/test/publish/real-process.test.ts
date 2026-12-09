import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { NodeFs } from '../../src/fs/node-fs.js';
import { createLocalPointerStore } from '../../src/publish/store.js';
import type { VerifiedRelease } from '../../src/publish/types.js';
import { runNode, tmpRoot, transpileSrc } from '../helpers/real-process.js';

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
const sha = (c: string): string => c.repeat(64);

describe('真子进程(NodeFs + 临时目录)', () => {
  it('T6.3 真进程:两个子进程并发提交 g8 / g9,提交序列严格单调,最终 current = g9', async () => {
    const base = tmpRoot('kw-t63-');
    roots.push(base);
    const src = transpileSrc(join(base, 'dist'));
    const root = join(base, 'store');
    mkdirSync(join(root, 'releases'), { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
    for (const [id, c] of [
      ['r7', 'a'],
      ['r8', 'b'],
      ['r9', 'c'],
    ] as const) {
      mkdirSync(join(root, 'releases', id), { mode: 0o700 });
      writeFileSync(
        join(root, 'releases', id, 'RELEASE.json'),
        JSON.stringify({ release_sha256: sha(c) }),
      );
    }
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
    const proof = (id: string, c: string): VerifiedRelease =>
      ({ release_id: id, release_sha256: sha(c) }) as unknown as VerifiedRelease;
    await store.compareAndSet(
      { absent: true },
      {
        v: 1,
        release_id: 'r7',
        generation: 7,
        revision: 0,
        release_sha256: sha('a'),
        commit_seq: 1,
      },
      proof('r7', 'a'),
    );
    const start = join(base, 'go');
    const script = join(import.meta.dirname, 'child', 'cas-child.mjs');
    const mk = (id: string, gen: number, c: string) =>
      runNode(script, [src, JSON.stringify({ root, id, gen, sha: sha(c), start })]);
    const p8 = mk('r8', 8, 'b');
    const p9 = mk('r9', 9, 'c');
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

  it('T7.5 真进程:两个进程共享 data_dir,每日上限只够其一:合计 charged ≤ daily_max,第二个 Denied(daily)', async () => {
    const base = tmpRoot('kw-t75-');
    roots.push(base);
    const src = transpileSrc(join(base, 'dist'));
    const dir = join(base, 'ledger');
    mkdirSync(dir, { mode: 0o700 });
    const start = join(base, 'go');
    const budget = {
      call_max_tokens: 1000,
      build_max_tokens: 1000,
      daily_max_tokens: 1000,
      max_concurrency: 4,
      timezone: 'UTC',
      unit: 'tokens',
    };
    const script = join(import.meta.dirname, 'child', 'ledger-child.mjs');
    const mk = (b: string) =>
      runNode(script, [
        src,
        JSON.stringify({ dir, start, budget, build: b, now: '2026-06-01T08:00:00Z' }),
      ]);
    const pa = mk('b-A');
    const pb = mk('b-B');
    writeFileSync(start, '');
    const res = await Promise.all([pa, pb]);
    expect(
      res.map((r) => r.code),
      res.map((r) => r.err).join(),
    ).toEqual([0, 0]);
    const outs = res.map((r) => JSON.parse(r.out) as { kind: string; layer?: string });
    expect(outs.filter((o) => o.kind === 'reserved')).toHaveLength(1);
    expect(outs.filter((o) => o.kind === 'denied')).toEqual([{ kind: 'denied', layer: 'daily' }]);
    const reserved = readFileSync(join(dir, 'usage.jsonl'), 'utf8')
      .split('\n')
      .filter((x) => x !== '')
      .map((x) => JSON.parse(x) as { t: string; tokens?: number })
      .filter((r) => r.t === 'reserve');
    expect(reserved.reduce((n, r) => n + (r.tokens ?? 0), 0)).toBeLessThanOrEqual(1000);
  });
});
