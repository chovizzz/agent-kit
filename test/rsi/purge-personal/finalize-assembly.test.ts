/**
 * D3a:R7 的**生产** `finalize`(`assemble-purge.ts` 的 `makeCleanup`,经真 io / 真 home-fs / 真 txn 存储)的删除边界与写点丢锁(验收 1)。
 * 只删 F 的工作副本 `.state/rsi/candidates/<id>.json` 与 F 的**已完成**回滚 journal;保留非 F 的副本、未完成的 journal、撤销凭据与 rsi 目录里其它文件;
 * 每个删除写点之前复核 rsi 锁与 personal 锁,丢锁 → `lock_lost` 原样上抛,该写点不执行。
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  RSI_ROLLBACK_PHASES,
  RSI_TARGET_TERMINALS,
  RSI_TRANSITION_REASONS_NORMAL,
} from '../../../src/contracts/rsi.js';
import type { PersonalTxn } from '../../../src/contracts/rsi-personal.js';
import { exists, readDir, readText } from '../../../src/io/read-fs.js';
import { symlink } from '../../../src/io/safe-fs.js';
import { makeCleanup } from '../../../src/rsi/assemble-purge.js';
import { RsiLockError } from '../../../src/rsi/lock-error.js';
import { readRevocations } from '../../../src/rsi/personal/home-state.js';
import { homeRevocationWriter, homeTxnStore } from '../../../src/rsi/personal/rollback-ports.js';
import { makeWorld, slowTests, type World } from '../personal/repo-helpers.js';
import { ensureRsiDir, makeSvc, put, rm, withLock, type Svc } from '../services-fixture.js';
import { K, SHA_X, X, Y } from './git-fixture.js';

slowTests();

const txn = (n: number, candidate: string, phase: PersonalTxn['phase']): PersonalTxn => ({
  schema_version: 1,
  txn_id: n.toString(16).padStart(16, '0'),
  candidate_id: candidate,
  kind: 'rollback',
  reason: RSI_TRANSITION_REASONS_NORMAL[0],
  target_terminal: RSI_TARGET_TERMINALS[0],
  phase,
  identity12: null,
  at: '2026-11-10T00:00:00.000Z',
});
const DONE = RSI_ROLLBACK_PHASES[3];
const PENDING = RSI_ROLLBACK_PHASES[2];

interface Fx {
  svc: Svc;
  w: World;
  dir: string;
}
async function fixture(prefix: string, txns: readonly PersonalTxn[]): Promise<Fx> {
  const svc = await makeSvc(prefix);
  const w = await makeWorld(`${prefix}h-`);
  await ensureRsiDir(svc);
  const dir = path.join(svc.rsi, 'candidates');
  for (const id of [X, Y, K]) await put(svc, path.join(dir, `${id}.json`), `{"id":"${id}"}\n`);
  await put(svc, path.join(svc.rsi, 'counts.json'), '{"keep":true}\n');
  const store = homeTxnStore(w.h);
  for (const t of txns) await store.write(t);
  await homeRevocationWriter(w.h, async () => undefined).write({
    at: '2026-11-10T00:00:00.000Z',
    candidate_id: X,
    content_sha256: SHA_X,
    identity12: null,
    reason: 'cleared',
    by: 'clear',
  });
  return { svc, w, dir };
}

/** 两把锁都「前 n 次复核通过,之后丢失」(n = Infinity:永不丢) */
function locks(n: number): { held: { rsi: never; personal: never }; calls: () => number[] } {
  const c = { rsi: 0, personal: 0 };
  const mk = (k: 'rsi' | 'personal'): never =>
    ({
      assertHeld: async (): Promise<void> => {
        c[k] += 1;
        if (c[k] > n) throw new RsiLockError('lock_lost');
      },
    }) as never;
  return { held: { rsi: mk('rsi'), personal: mk('personal') }, calls: () => [c.rsi, c.personal] };
}

const names = async (d: string): Promise<string[]> => (await readDir(d)).map((e) => e.name).sort();

describe('生产 finalize 的删除边界', () => {
  it('finalize_deletes_only_f_copies_and_completed_txns:只删 F 的副本与 F 的已完成回滚 journal;保留非 F 副本、非 F 的 journal、F 的未完成 journal、凭据与 rsi 目录其它文件;有未完成 → pending', async () => {
    const f = await fixture('fa-bound-', [
      txn(1, X, DONE), // F 且已完成 → 删
      txn(2, K, DONE), // 非 F → 留
      txn(3, Y, PENDING), // F 但未完成 → 留,且结果为 pending
    ]);
    const revBefore = await readRevocations(f.w.h);
    expect(revBefore.kind, '前提:有一条撤销凭据').toBe('ok');
    const rsiBefore = await names(f.svc.rsi);
    const out = await makeCleanup(f.svc.ctx, f.w.h).finalize([X, Y], locks(Infinity).held);
    expect(out).toBe('pending');
    expect(await names(f.dir)).toEqual([`${K}.json`]);
    expect(await homeTxnStore(f.w.h).list()).toEqual([
      (2).toString(16).padStart(16, '0'),
      (3).toString(16).padStart(16, '0'),
    ]);
    expect(await readRevocations(f.w.h)).toEqual(revBefore);
    expect(await names(f.svc.rsi)).toEqual(rsiBefore); // candidates 目录仍在,别的文件不动
    expect(await readText(path.join(f.svc.rsi, 'counts.json'))).toBe('{"keep":true}\n');
  });

  it('finalize_done_when_all_completed:F 的 journal 全部已完成 → done', async () => {
    const f = await fixture('fa-done-', [txn(1, X, DONE), txn(2, Y, DONE)]);
    const out = await makeCleanup(f.svc.ctx, f.w.h).finalize([X, Y], locks(Infinity).held);
    expect(out).toBe('done');
    expect(await homeTxnStore(f.w.h).list()).toEqual([]);
    expect(await names(f.dir)).toEqual([`${K}.json`]);
  });

  it('finalize_rejects_malformed_id:id 形状不对 → 抛错,不拼路径、什么都不删', async () => {
    const f = await fixture('fa-badid-', []);
    await expect(
      makeCleanup(f.svc.ctx, f.w.h).finalize(['../x'], locks(Infinity).held),
    ).rejects.toBeInstanceOf(RsiLockError);
    expect(await names(f.dir)).toEqual([`${K}.json`, `${X}.json`, `${Y}.json`].sort());
  });
});

describe('生产 finalize 的单文件删除边界', () => {
  it('finalize_refuses_non_regular_candidate_path:候选路径上是目录(含内容)/ 符号链接 → fail-closed 抛错,不递归删除,目录内容与链接目标原样', async () => {
    const f = await fixture('fa-shape-', []);
    const xPath = path.join(f.dir, `${X}.json`);
    await rm(f.svc, xPath);
    await put(f.svc, path.join(xPath, 'inner.txt'), 'precious\n');
    await expect(
      makeCleanup(f.svc.ctx, f.w.h).finalize([X], locks(Infinity).held),
    ).rejects.toMatchObject({ kind: 'state_dir_unsafe' });
    expect(await readText(path.join(xPath, 'inner.txt'))).toBe('precious\n');

    const yPath = path.join(f.dir, `${Y}.json`);
    const target = path.join(f.dir, `${K}.json`);
    await rm(f.svc, yPath);
    await symlink(f.svc.f.fx, target, yPath);
    await expect(
      makeCleanup(f.svc.ctx, f.w.h).finalize([Y], locks(Infinity).held),
    ).rejects.toMatchObject({ kind: 'state_dir_unsafe' });
    expect(await readText(target)).toBe(`{"id":"${K}"}\n`);
  });

  it('finalize_refuses_symlinked_candidates_dir:candidates/ 本身是指向别处的符号链接 → fail-closed 抛错,链接目标里同名文件原样', async () => {
    const f = await fixture('fa-cdir-', []);
    const elsewhere = path.join(f.svc.rsi, 'elsewhere');
    await put(f.svc, path.join(elsewhere, `${X}.json`), 'must-survive\n');
    await rm(f.svc, f.dir);
    await symlink(f.svc.f.fx, elsewhere, f.dir);
    await expect(
      makeCleanup(f.svc.ctx, f.w.h).finalize([X], locks(Infinity).held),
    ).rejects.toMatchObject({ kind: 'state_dir_unsafe' });
    expect(await readText(path.join(elsewhere, `${X}.json`))).toBe('must-survive\n');
  });

  it('finalize_missing_candidate_copy_is_fine:F 的副本本来就不存在 → 不报错(已清),其余照常', async () => {
    const f = await fixture('fa-missing-', []);
    await rm(f.svc, path.join(f.dir, `${X}.json`));
    const out = await makeCleanup(f.svc.ctx, f.w.h).finalize([X, Y], locks(Infinity).held);
    expect(out).toBe('done');
    expect(await names(f.dir)).toEqual([`${K}.json`]);
  });
});

describe('生产 finalize 每个删除写点之前复核两把锁', () => {
  it('finalize_lost_before_first_copy:一开始就丢 → lock_lost 上抛,副本与 journal 一个都没删', async () => {
    const f = await fixture('fa-l0-', [txn(1, X, DONE)]);
    await expect(
      makeCleanup(f.svc.ctx, f.w.h).finalize([X, Y], locks(0).held),
    ).rejects.toMatchObject({ kind: 'lock_lost' });
    expect(await names(f.dir)).toEqual([`${K}.json`, `${X}.json`, `${Y}.json`].sort());
    expect(await homeTxnStore(f.w.h).list()).toHaveLength(1);
  });

  it('finalize_lost_between_copies:第一个副本删完后丢锁 → 第二个副本不删', async () => {
    const f = await fixture('fa-l1-', [txn(1, X, DONE)]);
    await expect(
      makeCleanup(f.svc.ctx, f.w.h).finalize([X, Y], locks(1).held),
    ).rejects.toMatchObject({ kind: 'lock_lost' });
    expect(await exists(path.join(f.dir, `${X}.json`))).toBe(false);
    expect(await exists(path.join(f.dir, `${Y}.json`))).toBe(true);
    expect(await homeTxnStore(f.w.h).list()).toHaveLength(1);
  });

  it('finalize_lost_before_txn_remove:副本删完后、删已完成 journal 之前丢锁(list / read 有异步间隙)→ journal 不删', async () => {
    const f = await fixture('fa-l2-', [txn(1, X, DONE)]);
    await expect(
      makeCleanup(f.svc.ctx, f.w.h).finalize([X, Y], locks(2).held),
    ).rejects.toMatchObject({ kind: 'lock_lost' });
    expect(await exists(path.join(f.dir, `${X}.json`))).toBe(false);
    expect(await exists(path.join(f.dir, `${Y}.json`))).toBe(false);
    expect(await homeTxnStore(f.w.h).list()).toHaveLength(1);
  });

  it('finalize_personal_lock_alone_is_enough:只丢 personal 锁(rsi 锁一直有效)同样拦住删除', async () => {
    const f = await fixture('fa-lp-', [txn(1, X, DONE)]);
    const l = locks(Infinity);
    const lost = locks(0);
    await expect(
      makeCleanup(f.svc.ctx, f.w.h).finalize([X], {
        rsi: l.held.rsi,
        personal: lost.held.personal,
      }),
    ).rejects.toMatchObject({ kind: 'lock_lost' });
    expect(await exists(path.join(f.dir, `${X}.json`))).toBe(true);
  });
});

describe('真实 rsi 锁句柄', () => {
  it('finalize_with_real_rsi_lock:持真实 rsi 锁 + 假 personal 句柄,删除边界同上', async () => {
    const f = await fixture('fa-real-', [txn(1, X, DONE)]);
    const personal = locks(Infinity).held.personal;
    const out = await withLock(f.svc, (rsi) =>
      makeCleanup(f.svc.ctx, f.w.h).finalize([X], { rsi, personal }),
    );
    expect(out).toBe('done');
    expect(await names(f.dir)).toEqual([`${K}.json`, `${Y}.json`].sort());
  });
});
