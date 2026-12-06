/**
 * purge 私有仓库改写端口的**生产装配**(W0-33):把 `personal/purge-port.ts` 的真实现接上真实 HOME / 个人锁 / 工作副本目录。
 * 依赖倒置的部署组装处:`worker.ts` / `purge.ts` 只认类型 `PersonalPurgePortFactory`(`services/purge-engine.ts`),真实现由本文件在
 * `worker-entry.ts`(后台 worker 续做点)与 `purge.ts` 的 `subcommand`(前台命令)注入;`tick` 明确不注入(`purge_callers_inject_personal_port` 钉住)。
 *
 * 本文件**不进** `assemble-worker.ts` 的闭包(`c1b-closure` 的符号调用点收敛不变):`openPersonalRepo` / `commitPersonalRewrite` 只出现在 `purge-port.ts` / `commit.ts`。
 * 工厂求值零 IO(只闭包捕获参数)。
 */
import * as path from 'node:path';
import { lstat } from '../io/read-fs.js';
import { remove } from '../io/safe-fs.js';
import { ownerRepoFingerprint, personalHome, type PersonalHome } from './personal/home-state.js';
import { acquirePersonalLock } from './personal/personal-lock.js';
import {
  createPersonalPurgePort,
  type PurgeCleanup,
  type PurgeInfo,
} from './personal/purge-port.js';
import { homeTxnStore } from './personal/rollback-ports.js';
import { rsiDirReadonly, type RsiLockDeps } from './lock.js';
import { RsiLockError } from './lock-error.js';
import type { PersonalPurgePort, PersonalPurgePortFactory } from './services/purge-engine.js';
import type { RsiServiceCtx } from './types.js';

export interface AssemblePurgeOpts {
  /** 个人锁的测试缝(存活判据 / 时钟) */
  readonly lock?: RsiLockDeps;
  /** 报告观察者(`provenance_unknown` / `shared_blob_retained`;不进 journal) */
  readonly onInfo?: (i: PurgeInfo) => void;
}

const CANDIDATE_ID_RE = /^ra_[0-9a-f]{12}$/;

type Shape = 'file' | 'dir' | 'missing' | 'other';
/** `lstat` 的形状(不跟随链接):`ENOENT` = missing;符号链接 / 其它类型 = other;其它读错误原样抛(fail-closed) */
async function shapeOf(p: string): Promise<Shape> {
  try {
    const st = await lstat(p);
    if (st.isSymbolicLink()) return 'other';
    if (st.isFile()) return 'file';
    return st.isDirectory() ? 'dir' : 'other';
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw e;
  }
}

const assertBoth = async (held: Parameters<PurgeCleanup['finalize']>[1]): Promise<void> => {
  await held.personal.assertHeld();
  await held.rsi.assertHeld();
};

/** R7:删 F 的工作副本(`.state/rsi/candidates/<id>.json`,含证据与签名)与已完成的回滚 journal;保留凭据 / 审计行 / effects 账(是保护本身,删了等于放行) */
/** (导出只给测试:生产路径经 `makePersonalPurgePort` 注入;测试用它驱动真实删除边界) */
export function makeCleanup(sctx: RsiServiceCtx, h: PersonalHome): PurgeCleanup {
  return {
    async finalize(ids, held) {
      const r = await rsiDirReadonly(sctx.io);
      if (r.kind === 'unsafe') throw new RsiLockError('state_dir_unsafe');
      if (r.kind === 'ok') {
        // 不信 journal:全部 id 形状先验过再碰任何东西
        for (const id of ids) if (!CANDIDATE_ID_RE.test(id)) throw new RsiLockError('internal');
        // `candidates/` 本身必须是真实目录(符号链接 → 删除会落到别处);不存在 = 没有副本可删
        const candDir = path.join(r.dir, 'candidates');
        const dshape = await shapeOf(candDir);
        if (dshape !== 'dir' && dshape !== 'missing') throw new RsiLockError('state_dir_unsafe');
        if (dshape === 'dir') {
          for (const id of ids) {
            const file = path.join(candDir, `${id}.json`);
            // 单文件边界:`safe-fs.remove` 是递归删除,所以先确认落在该路径上的是普通文件(目录 / 符号链接 / 其它 → fail-closed,不碰);不存在 = 已清
            const shape = await shapeOf(file);
            if (shape === 'missing') continue;
            if (shape !== 'file') throw new RsiLockError('state_dir_unsafe');
            await assertBoth(held); // 每个删除写点之前(紧贴删除,在异步形状读取之后):丢锁 → 原样上抛,该文件不删
            await remove(sctx.io, file);
          }
        }
      }
      // 在途回滚 journal:只删已完成的(`rollback_complete`);未完成 = 还有在途事务,暂态等下一轮
      const txns = homeTxnStore(h);
      const want = new Set(ids);
      let pending = false;
      for (const tid of await txns.list()) {
        const t = await txns.read(tid);
        if (t.kind !== 'ok') {
          pending = true; // 读不出 / 不合规:不删、不猜
          continue;
        }
        if (!want.has(t.value.candidate_id)) continue;
        if (t.value.phase === 'rollback_complete') {
          await assertBoth(held); // list / read 都有异步间隙:删之前再复核
          await txns.remove(tid);
        } else pending = true;
      }
      return pending ? 'pending' : 'done';
    },
  };
}

/** 现造一个真实端口(HOME 必须是绝对路径;否则 fail-closed 抛错——调用方在锁内,不会静默跳过私有仓库) */
export function makePersonalPurgePort(
  sctx: RsiServiceCtx,
  opts: AssemblePurgeOpts = {},
): PersonalPurgePort {
  const home = sctx.io.hostEnv['HOME'];
  if (typeof home !== 'string' || !path.isAbsolute(home)) throw new RsiLockError('internal');
  const h = personalHome(sctx.io, home);
  return createPersonalPurgePort({
    h,
    repoDeps: async () => ({
      h,
      ownerRepoFp: await ownerRepoFingerprint(sctx.config.repo),
      ...(sctx.now !== undefined ? { now: sctx.now } : {}),
    }),
    acquirePersonal: () => acquirePersonalLock(h, opts.lock ?? {}),
    cleanup: makeCleanup(sctx, h),
    ...(opts.onInfo !== undefined ? { onInfo: opts.onInfo } : {}),
  });
}

/** 部署组装用的工厂(`worker-entry.ts` / `purge.ts`) */
export const personalPurgePortFactory =
  (opts: AssemblePurgeOpts = {}): PersonalPurgePortFactory =>
  (sctx) =>
    makePersonalPurgePort(sctx, opts);
