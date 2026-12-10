/**
 * D3d(W0-40第 3 条):`BootstrapAuth` 的**真实现**(`openPersonalRepo({mode:'bootstrap'})` 的授权端口;D1b-1 只交端口与恒拒默认)。
 * 每个建仓边界(`init` / `cas`)**各自**:`evaluateGrowth({op:'bootstrap'})` → `checkGrowthVeto` → `requireGrowth`——**新 pass、当场消费、不复用**
 * (`init` 的 pass 在 `init` 边界已作废,`cas` 必须重新评估)。拒绝 = 抛 `BootstrapDenied(step)`(`openPersonalRepo` 映射成 `bootstrap_denied{step}`,journal 停在原阶段);
 * 个人锁丢失(`lock_lost` 码)抛 `PersonalLockLost`(不是拒绝:原样让调用方结束个人轮);rsi 失锁由 `evaluateGrowth` 原样上抛;其它读失败已被收敛成拒绝码。
 * 注意包装(W0-40第 3 条):authorize 在 `openPersonalRepo` 内部被调,所以 open **不整体包进 `writeAdapter`**(`evaluateGrowth` 要求 `inFlight == 0`);
 * open 返回 / 抛出之后由调用方在 `finally` 里用 `writeAdapter('bootstrap', 空写)` 让 `gen` 前进(本文件不做写)。
 */
import { BootstrapDenied, type BootstrapAuth, type BootstrapStep } from '../commit-journal.js';
import { PersonalLockLost, StaleGrowth } from '../stage/errors.js';
import {
  checkGrowthVeto,
  evaluateGrowth,
  isGrowthPass,
  opOfReq,
  requireGrowth,
  type GrowthReaders,
  type GrowthReq,
  type GrowthStage,
} from '../stage/growth.js';
import type { BothRound } from '../stage/round.js';

export function makeBootstrapAuth(d: {
  readonly round: BothRound;
  readonly readers: GrowthReaders;
  readonly stage: GrowthStage;
}): BootstrapAuth {
  return {
    async authorize(step: BootstrapStep): Promise<void> {
      const req: GrowthReq = { op: 'bootstrap' };
      const verdict = await evaluateGrowth(d.round, req, d.readers, d.stage);
      if (!isGrowthPass(verdict)) {
        if (verdict.code === 'lock_lost') throw new PersonalLockLost();
        throw new BootstrapDenied(step);
      }
      const op = opOfReq(req);
      try {
        await checkGrowthVeto(verdict, d.round, op, d.readers);
        requireGrowth(verdict, d.round, op);
      } catch (e) {
        if (e instanceof StaleGrowth) throw new BootstrapDenied(step);
        throw e;
      }
    },
  };
}
