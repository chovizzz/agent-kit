/**
 * `auto-view.json` 的**生产装配**(契约 §21.24 W0-22 第 7 条:写入方 = worker;口径与写入时机见 W0-52 注记)。
 * 只被 `assemble-worker.ts` import;worker 经叶子端口 `WorkerViewPort` 调它(依赖倒置:`worker.ts` 不认识个人层)。
 *
 * 一次 `refresh`:(调用方已持 `rsi/lock`)试取 `personal/lock` → **纯读**权威记录(零写;不恢复 journal、不改仓库)→ 由权威记录派生保护标记 → 读分组账 / 审计 / 工作副本 / 上一版视图
 * → 纯汇总 → `buildAutoView` → `writeAutoView`(每个写点复核两把锁)。
 *
 * fail-closed:任何来源读不出 / 不合规 = 不写,旧视图原样保留、`as_of` 不前进(读侧仍按既有陈旧阈值判定)。
 * 只有 `rsi/lock` 丢失会抛出;其余一律以返回值报告,不阻断 worker 的其它步骤。
 */
import * as path from 'node:path';
import type { AutoView } from '../contracts/rsi-personal.js';
import { RSI_AUDIT_FILE, RSI_AUDIT_READ_MAX_BYTES } from '../contracts/rsi-store.js';
import { RSI_AUTO_VIEW_FILE } from '../contracts/rsi.js';
import { readDir, readFileSafe, statDirSafe } from '../io/read-fs.js';
import { interpretView } from './auto/read/view-read.js';
import { COPY_NAME, makeWorkingStore } from './assemble-personal.js';
import { readLedger } from './canary/ledger-read.js';
import { RsiLockError } from './lock-error.js';
import type { RsiLockDeps } from './lock.js';
import { RSI_DIR_OWNER, RSI_FILE_OWNER, rsiDirReadonly } from './lock-read.js';
import { personalRepoPureReader } from './personal/candidate-repo.js';
import { ownerRepoFingerprints, personalHome } from './personal/home-state.js';
import { acquirePersonalLock, type PersonalLockHandle } from './personal/personal-lock.js';
import { isRsiLockLost } from './personal/stage/errors.js';
import { wrapPersonalLock } from './personal/stage/lock-identity.js';
import { buildAutoView } from './personal/view-build.js';
import { carryTruncated, collectViewSnapshot } from './personal/view-collect.js';
import { writeAutoView } from './personal/view-write.js';
import { classifyAuditFile } from './store/audit-classify.js';
import { StoreError } from './store/errors.js';
import { createReconcileSource } from './store/reconcile-source.js';
import type { PortViewCtx, PortViewRefresh, WorkerViewPort } from './worker-personal-port.js';

/** 视图文件读取上限(两个列表各至多 64 条,远小于此) */
const VIEW_READ_MAX_BYTES = 256 * 1024;

const skipped = (why: string): PortViewRefresh => ({ kind: 'skipped', why });
const failed = (why: string): PortViewRefresh => ({ kind: 'failed', why });

/**
 * 上一版视图按读侧同一套判定取用(`interpretView`):内容损坏 / 未来时间戳 = 不接续(`view: null`,本轮覆盖掉它)。
 * **读不出**(I/O 错误、不安全的文件)≠ 没有历史:审计压缩后它可能是保护标记的唯一来源,所以不覆盖。
 */
async function previousView(
  file: string,
  now: Date,
): Promise<{ ok: true; view: AutoView | null } | { ok: false }> {
  let r;
  try {
    r = await readFileSafe(file, { maxBytes: VIEW_READ_MAX_BYTES, owner: RSI_FILE_OWNER });
  } catch {
    return { ok: false };
  }
  if (r.kind === 'missing') return { ok: true, view: null };
  // MUTATION-ANCHOR: view-previous-unreadable
  if (r.kind !== 'ok') return { ok: false };
  const v = interpretView({ kind: 'ok', text: r.bytes.toString('utf8') }, now);
  // MUTATION-ANCHOR: view-previous-trust
  return { ok: true, view: v.state === 'fresh' || v.state === 'stale' ? v.view : null };
}

/** 候选文件名下的链接 / 目录:`list()` 会静默跳过它们,统计就不完整了 */
async function hasUnsafeCopy(dir: string): Promise<boolean> {
  const st = await statDirSafe(dir, { owner: RSI_DIR_OWNER });
  if (st.kind === 'missing') return false;
  if (st.kind === 'unsafe') return true;
  return (await readDir(dir)).some(
    (e) => COPY_NAME.test(e.name) && (!e.isFile || e.isSymbolicLink),
  );
}

/**
 * rsi 锁复核失败记住第一次:下游会把异常折叠成返回值(纯读口 → `invalid`,写端口 → 原因码),而下一次复核可能又读成功。
 * 只要失过一次,整次刷新就以那次异常抛给 worker。
 */
async function withStickyRsiLock(
  ctx: PortViewCtx,
  run: (c: PortViewCtx) => Promise<PortViewRefresh>,
): Promise<PortViewRefresh> {
  const lost: unknown[] = [];
  const lock: PortViewCtx['lock'] = {
    ...ctx.lock,
    async assertHeld(): Promise<void> {
      try {
        await ctx.lock.assertHeld();
      } catch (e) {
        lost.push(e);
        throw e;
      }
    },
  };
  let out: PortViewRefresh | undefined;
  let thrown: unknown;
  try {
    out = await run({ ...ctx, lock });
  } catch (e) {
    thrown = e;
  }
  // MUTATION-ANCHOR: view-lock-lost-sticky
  if (lost.length > 0) throw lost[0];
  if (out === undefined) throw thrown;
  return out;
}

async function refreshLocked(
  ctx: PortViewCtx,
  rsiDir: string,
  home: string,
  raw: PersonalLockHandle,
): Promise<PortViewRefresh> {
  const { io, config } = ctx.sctx;
  const held = wrapPersonalLock(raw);
  const fps = await ownerRepoFingerprints(config.repo);
  const reader = personalRepoPureReader(
    {
      h: personalHome(io, home),
      ownerRepoFp: fps.current,
      ownerRepoFpLegacy: fps.legacy,
      now: ctx.now,
    },
    { personal: held, rsi: ctx.lock },
  );
  const all = await reader.readAll();
  if (all.kind === 'absent') return skipped('repo_absent');
  if (all.kind === 'deferred') return skipped('repo_deferred');
  if (all.kind === 'bootstrap_pending') return skipped('bootstrap_pending');
  if (all.kind !== 'ok') return failed('records_invalid');

  let derived;
  try {
    const source = createReconcileSource({ records: { readAll: async () => all } });
    derived = await source.derivedThrough('9999-12-31');
  } catch (e) {
    if (e instanceof StoreError) return failed('records_invalid');
    throw e;
  }
  const authorityMarks = derived.filter((d) => d.locator.kind === 'protection').map((d) => d.row);

  const ledger = await readLedger(rsiDir);
  if (ledger.kind === 'invalid') return failed('ledger_invalid');
  const audit = await readFileSafe(path.join(rsiDir, RSI_AUDIT_FILE), {
    maxBytes: RSI_AUDIT_READ_MAX_BYTES,
    owner: RSI_FILE_OWNER,
  });
  if (audit.kind === 'unsafe') return failed('audit_invalid');
  const cls = classifyAuditFile(audit.kind === 'ok' ? audit.bytes.toString('utf8') : '');
  // 撕裂尾也不接受:本写入方只读、不修尾,少一行就可能少一个保护标记
  // MUTATION-ANCHOR: view-audit-complete
  if (cls.kind !== 'ok') return failed('audit_invalid');

  // 只读:`list()` 不写;任一副本不合规整体抛错
  let working;
  try {
    // MUTATION-ANCHOR: view-working-unsafe-entry
    if (await hasUnsafeCopy(path.join(rsiDir, 'candidates'))) return failed('working_invalid');
    working = await makeWorkingStore(io, ctx.lock, rsiDir).list();
  } catch (e) {
    if (isRsiLockLost(e)) throw e;
    return failed('working_invalid');
  }

  const now = ctx.now();
  const prev = await previousView(path.join(rsiDir, RSI_AUTO_VIEW_FILE), now);
  if (!prev.ok) return failed('previous_view_unreadable');
  const previous = prev.view;
  const collected = collectViewSnapshot({
    now,
    recordOid: all.head,
    records: all.value,
    working,
    ledger: ledger.kind === 'ok' ? ledger.lines : [],
    audit: cls.rows,
    authorityMarks,
    previous,
  });
  if (!collected.ok) return failed(collected.why);
  const built = buildAutoView(collected.snapshot);
  if (!built.ok) return failed(built.why);

  // 写端口在每个写点(含 rename 前)复核它拿到的句柄:两把锁合成一个,个人锁中途丢失也不提交快照
  const both = {
    async assertHeld(): Promise<void> {
      await ctx.lock.assertHeld();
      // MUTATION-ANCHOR: view-personal-held-at-commit
      await held.assertHeld();
    },
  };
  const w = await writeAutoView(
    { io, rsiDir, locks: { rsi: both } },
    carryTruncated(built.view, previous, now),
  );
  return w.ok ? { kind: 'written' } : failed(w.why);
}

export function makeViewRefresher(d: { lock?: RsiLockDeps } = {}): WorkerViewPort {
  return {
    async refresh(ctx: PortViewCtx): Promise<PortViewRefresh> {
      try {
        const home = ctx.sctx.io.hostEnv['HOME'];
        if (home === undefined || !path.isAbsolute(home)) return failed('internal');
        const dir = await rsiDirReadonly(ctx.sctx.io);
        if (dir.kind !== 'ok') return failed('state_dir_unsafe');
        let raw: PersonalLockHandle;
        try {
          raw = await acquirePersonalLock(personalHome(ctx.sctx.io, home), d.lock ?? {});
        } catch (e) {
          if (e instanceof RsiLockError && (e.kind === 'locked' || e.kind === 'locked_over_ttl')) {
            return skipped('personal_busy');
          }
          throw e;
        }
        try {
          return await withStickyRsiLock(ctx, (c) => refreshLocked(c, dir.dir, home, raw));
        } finally {
          await raw.release().catch(() => undefined);
        }
      } catch (e) {
        if (isRsiLockLost(e)) throw e;
        return failed('internal');
      }
    },
  };
}
