/**
 * `auto-view.json` 的生产接线(W0-22 第 7 条 / W0-52):
 *  A 组装出的 worker(与 `worker-entry` 同形:`bindWorkerPersonal(stage, makeViewRefresher())`,仅 phase / wired 两个测试缝;入口本身的接线见 `w10a-view-entry.test.ts`)+ 真私有仓库 → 视图生成、0600、内容与权威记录一致;
 *  B 写入方:个人锁占用不写、rsi 失锁不写且上抛、来源损坏保留旧视图;
 *  C worker:写入时机(S 阶段末;purge 续做后再一次)与失败处置(记一行、其余步骤照常)。
 */
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import { RSI_ASSEMBLY_CAPS } from '../../../src/contracts/rsi-phase-caps.js';
import type { AutoView, PersonalLifecycleRecord } from '../../../src/contracts/rsi-personal.js';
import { RSI_LIFECYCLE_STATES } from '../../../src/contracts/rsi.js';
import { canonicalJson } from '../../../src/io/canonical-json.js';
import { exists, readText, stat } from '../../../src/io/read-fs.js';
import { mkdirp, remove, rename, symlink, writeFile } from '../../../src/io/safe-fs.js';
import { assembleWorkerStage, bindWorkerPersonal } from '../../../src/rsi/assemble-worker.js';
import { makeViewRefresher } from '../../../src/rsi/assemble-view.js';
import { interpretView } from '../../../src/rsi/auto/read/view-read.js';
import { RsiLockError } from '../../../src/rsi/lock-error.js';
import { commitPersonal, openPersonalRepo } from '../../../src/rsi/personal/commit.js';
import { ownerRepoFingerprints, personalHome } from '../../../src/rsi/personal/home-state.js';
import { acquirePersonalLock } from '../../../src/rsi/personal/personal-lock.js';
import type { PersonalRound, PersonalStage } from '../../../src/rsi/personal/stage/types.js';
import { runPurgeUnderLock } from '../../../src/rsi/services/purge-engine.js';
import { recoverUnderLock } from '../../../src/rsi/services/commit.js';
import { planPurgeTargets } from '../../../src/rsi/services/purge-plan.js';
import type { PortViewCtx, WorkerViewPort } from '../../../src/rsi/worker-personal-port.js';
import { runWorker, type RsiWorkerRunDeps } from '../../../src/rsi/worker.js';
import { makeA4World } from '../a4-fixture.js';
import { makeTickFx, type TickFx } from '../b5a-fixture.js';
import { makeSc } from '../b5c-fixture.js';
import {
  T1,
  T2,
  gitIn,
  lifecycleFiles,
  makeEd1World,
  recordOf,
  withRealHome,
  type Ed1World,
} from '../d3d/ed1-fixture.js';
import { entry, rec } from '../personal/transition-fixture.js';
import { NOW } from '../ro-fixture.js';
import { CrashError, KEY_A, crashAt, withLock } from '../services-fixture.js';

const CAPS = new Set<string>(RSI_ASSEMBLY_CAPS);
const viewFile = (rsiDir: string): string => path.join(rsiDir, 'auto-view.json');

async function readView(rsiDir: string): Promise<AutoView> {
  expect(await exists(viewFile(rsiDir)), '视图文件存在').toBe(true);
  const r = interpretView({ kind: 'ok', text: await readText(viewFile(rsiDir)) }, new Date(T2));
  expect(r.state === 'fresh' || r.state === 'stale', r.state).toBe(true);
  if (r.state !== 'fresh' && r.state !== 'stale') throw new Error('unreachable');
  return r.view;
}

async function tick(e: Ed1World, nowMs: number, personal: RsiWorkerRunDeps['personal']) {
  return withRealHome(e.home, () =>
    runWorker({
      env: e.w.env,
      writeAudit: () => undefined,
      now: () => new Date(nowMs),
      nowMs: () => nowMs,
      ...(personal === undefined ? {} : { personal }),
    }),
  );
}

async function seedRecords(e: Ed1World, rs: PersonalLifecycleRecord[], txn = '3'): Promise<void> {
  const h = personalHome(e.w.s.io, e.home);
  const deps = {
    h,
    ownerRepoFp: (await ownerRepoFingerprints(e.w.s.f.repo)).current,
    now: () => new Date(T1),
  };
  await withRealHome(e.home, async () => {
    const lock = await acquirePersonalLock(h);
    try {
      const locks = { personal: lock };
      const open = await openPersonalRepo(deps, locks, { mode: 'read' });
      expect(open.kind).toBe('ready');
      const res = await commitPersonal(deps, locks, {
        kind: 'transition',
        txnId: txn.padEnd(16, '0'),
        candidateIds: rs.map((r) => r.id),
        upserts: rs.map((r) => ({ path: `lifecycle/${r.id}.json`, content: canonicalJson(r) })),
      });
      expect(res.status).toBe('committed');
    } finally {
      await lock.release();
    }
  });
}

/**
 * A 用的最小世界:A4 世界(auto 开、无信号、无暂存提案、无观测会话)+ 库入口建好的私有仓库。
 * 不用 ED1 世界:它的第 1 轮只建仓、按设计不产生任何记录(G6 `taint_unavailable`,见 `ed1-e2e` E1-a),「与权威记录一致」会变成空比较。
 */
async function makeRepoWorld(prefix: string): Promise<Ed1World> {
  const w = await makeA4World(prefix, {
    noSignals: true,
    rsiExtra: '\n[rsi.auto]\nenabled = true\nprofile = "lite"\n',
  });
  const e: Ed1World = { w, home: w.s.f.home, atomId: '', evidenceSigs: [] };
  const h = personalHome(w.s.io, e.home);
  const fps = await ownerRepoFingerprints(w.s.f.repo);
  await withRealHome(e.home, async () => {
    const lock = await acquirePersonalLock(h);
    try {
      const open = await openPersonalRepo(
        { h, ownerRepoFp: fps.current, ownerRepoFpLegacy: fps.legacy, now: () => new Date(T1) },
        { personal: lock },
        { mode: 'bootstrap', auth: { authorize: async () => undefined } },
      );
      expect(open.kind).toBe('ready');
    } finally {
      await lock.release();
    }
  });
  return e;
}

function expectMatchesAuthority(e: Ed1World, v: AutoView): void {
  const files = lifecycleFiles(e);
  expect(files?.length ?? 0, '前置:有权威记录').toBeGreaterThan(0);
  const states = (files ?? []).map((f) => recordOf(e, f)['lifecycle']);
  expect(v.record_oid).toBe(gitIn(e, ['rev-parse', 'HEAD']));
  for (const s of RSI_LIFECYCLE_STATES) {
    expect(v.pipeline.states[s], s).toBe(states.filter((x) => x === s).length);
  }
}

/** 一轮真 worker 之后拿到写入方的 ctx(此后 rsi 锁已释放:测试自带假锁句柄) */
async function capture(e: Ed1World): Promise<PortViewCtx> {
  let ctx: PortViewCtx | undefined;
  const real = makeViewRefresher();
  const view: WorkerViewPort = {
    refresh: (c) => {
      ctx = c;
      return real.refresh(c);
    },
  };
  const stage = assembleWorkerStage({ phase: 1, wired: CAPS });
  await tick(e, T1, bindWorkerPersonal(stage, view));
  expect(ctx).toBeDefined();
  const c = ctx as PortViewCtx;
  return { ...c, lock: { ...c.lock, assertHeld: async () => undefined } };
}

describe('A 生产装配:worker 一轮写出视图', () => {
  it(
    'w10a_view_written_0600_and_matches_authoritative_records',
    async () => {
      const e = await makeRepoWorld('w10a-view-');
      // 终态记录必须带进入该终态的转移,否则汇总按 history_incomplete 拒绝产出视图
      const kept = rec('rejected', {
        id: 'ra_0000000000aa',
        transitions: [entry(1), entry(2, 'rejected', '2026-11-05T00:00:00Z')],
      });
      await seedRecords(e, [kept], '2');
      expect(await exists(viewFile(e.w.s.rsi)), '前置:跑之前没有视图').toBe(false);
      const personal = bindWorkerPersonal(
        assembleWorkerStage({ phase: 1, wired: CAPS }),
        makeViewRefresher(),
      );
      const r1 = await tick(e, T1, personal);
      expect(r1).toMatchObject({ kind: 'ran', outcome: 'ok' });
      // 先断言存在性:没接写入方时应在断言上失败,而不是 stat 抛 ENOENT
      expect(await exists(viewFile(e.w.s.rsi)), '本轮写出了视图').toBe(true);
      expect(((await stat(viewFile(e.w.s.rsi))).mode & 0o777).toString(8)).toBe('600');
      expectMatchesAuthority(e, await readView(e.w.s.rsi));
      expect(lifecycleFiles(e)).toHaveLength(1);

      const gone = rec('rolled_back', {
        terminal_reason: 'auto_rollback',
        transitions: [entry(1), entry(2, 'rolled_back', '2026-11-10T10:00:00Z')],
      });
      await seedRecords(e, [gone]);
      const r2 = await tick(e, T2, personal);
      expect(r2).toMatchObject({ kind: 'ran', outcome: 'ok' });
      const v = await readView(e.w.s.rsi);
      expectMatchesAuthority(e, v);
      expect(lifecycleFiles(e)).toHaveLength(2);
      expect(v.as_of).toBe(new Date(T2).toISOString());
      expect(v.last_rollback).toMatchObject({ id: gone.id });
      expect(v.pipeline.last30d.rolled_back).toBe(1);
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});

describe('B 写入方:锁与来源', () => {
  it(
    'w10a_view_not_written_without_locks_or_with_bad_sources',
    async () => {
      const e = await makeEd1World('w10a-view-lock-');
      const ctx = await capture(e);
      const file = viewFile(e.w.s.rsi);
      const first = await readText(file);
      const refresh = (c: PortViewCtx) =>
        withRealHome(e.home, () => makeViewRefresher().refresh(c));

      // 个人锁被别的进程持有(照真实锁文件的内容放回去):跳过,旧视图原样
      const h = personalHome(e.w.s.io, e.home);
      const { lockPath, doc } = await withRealHome(e.home, async () => {
        const held = await acquirePersonalLock(h, { pid: 4242 });
        const lockPath = held.path as string;
        const doc = await readText(lockPath);
        await held.release();
        return { lockPath, doc };
      });
      await writeFile(e.w.s.f.fx, lockPath, doc, { mode: 0o600 });
      const busy = await withRealHome(e.home, () =>
        makeViewRefresher({ lock: { isAlive: () => true } }).refresh(ctx),
      );
      await remove(e.w.s.f.fx, lockPath);
      expect(busy).toEqual({ kind: 'skipped', why: 'personal_busy' });
      expect(await readText(file)).toBe(first);

      // 只有第 k 次 rsi 复核失败(之后又读得出,k 遍历):一律上抛 lock_lost,且不写
      let failures = 0;
      let reached = false;
      for (let k = 0; k < 40; k++) {
        let n = 0;
        const lock = {
          ...ctx.lock,
          assertHeld: async () => {
            if (n++ === k) throw new RsiLockError('lock_lost');
          },
        };
        const later = { ...ctx, lock, now: () => new Date(T2) };
        let err: unknown;
        let out: unknown;
        try {
          out = await refresh(later);
        } catch (x) {
          err = x;
        }
        if (err === undefined) {
          expect(out).toEqual({ kind: 'written' });
          reached = true;
          break;
        }
        failures += 1;
        expect(err).toMatchObject({ kind: 'lock_lost' });
        expect(await readText(file), `k=${k}`).toBe(first);
      }
      expect(failures).toBeGreaterThan(2);
      expect(reached, '遍历走到了成功提交').toBe(true);

      // 第 k 次复核时个人锁丢失(k 遍历):丢失之后一律不提交
      const stable = await readText(file);
      let removedRuns = 0;
      for (let k = 0; k < 40; k++) {
        let n = 0;
        let removed = false;
        const lock = {
          ...ctx.lock,
          assertHeld: async () => {
            if (n++ === k) {
              // `withRealHome` 内 `fx` 写根是「真实 HOME」的上级,写口会拒删(抛错 = 锁根本没丢,用例空过):删的这一下撤掉记号
              vi.unstubAllEnvs();
              try {
                await remove(e.w.s.f.fx, lockPath);
              } finally {
                vi.stubEnv('KIT_REAL_HOME_OVERRIDE', e.home);
              }
              removed = !(await exists(lockPath));
            }
          },
        };
        const out = await refresh({ ...ctx, lock, now: () => new Date(T2 + 60_000) });
        if (!removed) {
          // 走完了所有复核点;删锁本身若抛错,这里拿到的是 failed 而不是 written
          expect(out, `k=${k}`).toEqual({ kind: 'written' });
          break;
        }
        removedRuns += 1;
        expect(out.kind, `k=${k}`).toBe('failed');
        expect(await readText(file), `k=${k}`).toBe(stable);
      }
      expect(removedRuns).toBeGreaterThan(2);

      // 来源损坏:保留旧视图
      const before = await readText(file);
      for (const [name, bad, why] of [
        ['canary-ledger.jsonl', 'not json\n', 'ledger_invalid'],
        ['audit.jsonl', 'not json\n', 'audit_invalid'],
        ['audit.jsonl', '{"at":"2026-11-01T00:00:00Z"', 'audit_invalid'],
      ] as const) {
        const p = path.join(e.w.s.rsi, name);
        const old = (await exists(p)) ? await readText(p) : '';
        await writeFile(e.w.s.f.fx, p, bad, { mode: 0o600 });
        expect(await refresh(ctx), name).toEqual({ kind: 'failed', why });
        expect(await readText(file), name).toBe(before);
        await writeFile(e.w.s.f.fx, p, old, { mode: 0o600 });
      }

      // 上一版视图读不出(路径被目录占住):不当成「没有历史」
      const bytes = await readText(file);
      await remove(e.w.s.f.fx, file);
      await mkdirp(e.w.s.f.fx, file, 0o700);
      expect(await refresh(ctx)).toEqual({ kind: 'failed', why: 'previous_view_unreadable' });
      await rename(e.w.s.f.fx, file, `${file}.aside`);
      await writeFile(e.w.s.f.fx, file, bytes, { mode: 0o600 });

      // 未来时间戳的上一版视图(读侧判 corrupt):其中的标记不接续
      const forged = JSON.parse(before) as AutoView;
      forged.as_of = '2027-01-01T00:00:00.000Z';
      forged.protection_marks = [
        { id: 'ra_0000000000ff', mark: 'protection_unknown', at: '2026-11-09T00:00:00Z' },
      ];
      await writeFile(e.w.s.f.fx, file, JSON.stringify(forged), { mode: 0o600 });
      expect(await refresh(ctx)).toEqual({ kind: 'written' });
      expect((await readView(e.w.s.rsi)).protection_marks).toEqual([]);
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});

describe('B2 写入方:来源完整性', () => {
  it(
    'w10a_view_protection_marks_survive_audit_compaction',
    async () => {
      const e = await makeEd1World('w10a-view-marks-');
      const ctx = await capture(e);
      const file = viewFile(e.w.s.rsi);
      // 回滚记录里找不到进入回滚的条目:权威记录派生 protection_unclassified
      const at = '2026-11-10T10:00:00Z';
      const marked = rec('rolled_back', {
        terminal_reason: 'auto_rollback',
        rollback: { phase: 'rollback_complete', reason: 'vetoed', target_terminal: 'rolled_back' },
        transitions: [entry(1), entry(2, 'rolled_back', at)],
      });
      await seedRecords(e, [marked]);
      // 审计行已被压缩掉;上一版视图内容损坏(不可接续)
      const audit = path.join(e.w.s.rsi, 'audit.jsonl');
      await writeFile(e.w.s.f.fx, audit, '', { mode: 0o600 });
      await writeFile(e.w.s.f.fx, file, 'not json', { mode: 0o600 });
      const out = await withRealHome(e.home, () =>
        makeViewRefresher().refresh({ ...ctx, now: () => new Date(T2) }),
      );
      expect(out).toEqual({ kind: 'written' });
      expect((await readView(e.w.s.rsi)).protection_marks).toEqual([
        { id: marked.id, mark: 'protection_unclassified', at },
      ]);
    },
    SLOW_TEST_TIMEOUT_MS,
  );

  it(
    'w10a_view_not_written_when_a_copy_name_is_not_a_regular_file',
    async () => {
      const e = await makeEd1World('w10a-view-copy-');
      const ctx = await capture(e);
      const file = viewFile(e.w.s.rsi);
      const before = await readText(file);
      const dir = path.join(e.w.s.rsi, 'candidates');
      await mkdirp(e.w.s.f.fx, dir, 0o700);
      const refresh = () =>
        withRealHome(e.home, () =>
          makeViewRefresher().refresh({ ...ctx, now: () => new Date(T2) }),
        );
      const bad = path.join(dir, 'ra_000000000abc.json');
      const target = path.join(dir, 'elsewhere');
      await writeFile(e.w.s.f.fx, target, '{}', { mode: 0o600 });
      for (const [name, plant] of [
        ['symlink', () => symlink(e.w.s.f.fx, target, bad)],
        ['directory', () => mkdirp(e.w.s.f.fx, bad, 0o700)],
      ] as const) {
        await plant();
        expect(await refresh(), name).toEqual({ kind: 'failed', why: 'working_invalid' });
        expect(await readText(file), name).toBe(before);
        await rename(e.w.s.f.fx, bad, path.join(dir, `aside-${name}`));
      }
      // 无关文件名(上面挪开的链接 / 目录、elsewhere)照常忽略
      expect(await refresh()).toEqual({ kind: 'written' });
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});

const CLEAN = {
  growth: { kind: 'denied', code: 'growth_unwired' },
  faults: [],
  unsettled: [],
  l0DueNow: false,
  flags: { diverged: false, owner_changed: false },
  rollback_stalled: [],
  protection_marks: [],
} as unknown as PersonalRound;

const fakeStage = (eligible: boolean): PersonalStage => ({
  eligible: () => eligible,
  run: async () => CLEAN,
  safetyFallback: async () => ({ kind: 'muted' }) as never,
});

async function logCodes(rsiDir: string): Promise<string[]> {
  const p = path.join(rsiDir, 'log.jsonl');
  if (!(await exists(p))) return [];
  return (await readText(p))
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => (JSON.parse(l) as { code: string }).code);
}

const tickFx = (f: TickFx, view: WorkerViewPort, eligible = true) =>
  runWorker({
    env: f.env,
    now: () => new Date(Date.parse(NOW)),
    nowMs: () => Date.parse(NOW),
    personal: bindWorkerPersonal(fakeStage(eligible), view),
  });

describe('C worker:时机与失败处置', () => {
  it('个人步可用:S 阶段末恰写一次;不可用:不写', async () => {
    let calls = 0;
    const view: WorkerViewPort = {
      refresh: async () => {
        calls += 1;
        return { kind: 'written' };
      },
    };
    await tickFx(await makeTickFx('w10a-once-', { confirmed: true }), view);
    expect(calls).toBe(1);
    await tickFx(await makeTickFx('w10a-off-', { confirmed: true }), view, false);
    expect(calls).toBe(1);
  });

  it('失败(返回或抛错)记一行 auto_view_*,L0 照常跑完;跳过不记;rsi 失锁不吞', async () => {
    for (const [name, refresh, code] of [
      [
        'ret',
        async () => ({ kind: 'failed', why: 'write_failed' }) as const,
        'auto_view_write_failed',
      ],
      [
        'throw',
        async () => {
          throw new Error('boom');
        },
        'auto_view_internal',
      ],
      ['skip', async () => ({ kind: 'skipped', why: 'repo_absent' }) as const, null],
    ] as const) {
      const f = await makeTickFx(`w10a-fail-${name}-`, { confirmed: true });
      const r = await tickFx(f, { refresh });
      expect(r, name).toMatchObject({ kind: 'ran', outcome: 'ok' });
      const codes = await logCodes(f.rsiDir);
      expect(
        codes.filter((c) => c.startsWith('auto_view_')),
        name,
      ).toEqual(code === null ? [] : [code]);
    }
    const f = await makeTickFx('w10a-lost-', { confirmed: true });
    const r = await tickFx(f, {
      refresh: async () => {
        throw new RsiLockError('lock_lost');
      },
    });
    expect(r).toEqual({ kind: 'ran', outcome: 'lock_lost', recorded: false });
  });

  it('本轮续做了 purge:purge 之后再写一次(此时 journal 已删)', async () => {
    const sc = await makeSc('w10a-purge-', { state: 'confirmed' });
    const jfile = path.join(sc.s.rsi, 'purge-journal.json');
    let crashed: unknown;
    try {
      await withLock(sc.s, async (lock) => {
        await recoverUnderLock(sc.s.ctx, lock);
        const targets = await planPurgeTargets(sc.s.io, [KEY_A]);
        await runPurgeUnderLock(
          sc.s.ctx,
          lock,
          { keys: [KEY_A], targets },
          { hooks: { point: crashAt('before:remove:purge-journal').point } },
        );
      });
    } catch (x) {
      crashed = x;
    }
    expect(crashed).toBeInstanceOf(CrashError);
    expect(await exists(jfile)).toBe(true);
    const seen: boolean[] = [];
    const view: WorkerViewPort = {
      refresh: async () => {
        seen.push(await exists(jfile));
        return { kind: 'written' };
      },
    };
    await runWorker({ env: sc.cf.env, personal: bindWorkerPersonal(fakeStage(true), view) });
    expect(seen).toEqual([true, false]);
  });
});
