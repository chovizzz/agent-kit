/**
 * D3d(W0-40第 1 条):`GrowthClaimPort.claim` 的**真实现**(订正 W0-30 第 1、9 条「真实现归 D2」)。每个回合现建一个(绑定本回合的 `BothRound`、读口与 `GrowthStage`)。
 *
 * `claim('candidate_create', null)`:`evaluateGrowth` → `checkGrowthVeto`(现读外部否决事实)→ 返回钩子;钩子由提交底座在 `update-ref` 之前调用 `requireGrowth`
 * (`StaleGrowth` 一律转成 `BeforeRefUpdateDenied`,提交返回 `denied`,引用不动)。拒绝 = `{ok:false, code}`(只读,零写入)。
 * 其它 op(`shadow_to_canary` / `deploy_inject`)不在 `GrowthStage.ops` → 直接 `growth_unwired`(不构造请求、零读口调用;D2 补 op 时再扩);`bootstrap` 不经本端口(`bootstrap-auth.ts`)。
 * **claim 与提交之间不得出现任何被 `writeAdapter` 包装的写**(否则 `gen_changed`):本文件只读。
 * 失锁与 `RoundInternalError` 原样传播(端口契约:端口自己抛出的错误不吞)。
 */
import type { BeforeRefUpdate, GrowthClaimOp, GrowthClaimPort } from '../candidate-ports.js';
import { BeforeRefUpdateDenied } from '../commit.js';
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

/** 本块装配的 op 集合(W0-40第 1 条;`GrowthStage.ops` 逐项装配) */
export const D3D_GROWTH_OPS: ReadonlySet<'bootstrap' | 'candidate_create'> = Object.freeze(
  new Set(['bootstrap', 'candidate_create'] as const),
);
export const D3D_GROWTH_STAGE: GrowthStage = Object.freeze({ ops: D3D_GROWTH_OPS });

const stale = (e: StaleGrowth): string => `stale:${e.reason}`;

export function makeGrowthClaim(d: {
  readonly round: BothRound;
  readonly readers: GrowthReaders;
  readonly stage: GrowthStage;
}): GrowthClaimPort {
  return {
    async claim(
      op: GrowthClaimOp,
      cand: { id: string; content_sha256: string } | null,
    ): Promise<{ ok: true; hook: BeforeRefUpdate } | { ok: false; code: string }> {
      if (op !== 'candidate_create') return { ok: false, code: 'growth_unwired' };
      if (cand !== null) return { ok: false, code: 'claim_bad_request' };
      const req: GrowthReq = { op: 'candidate_create' };
      const verdict = await evaluateGrowth(d.round, req, d.readers, d.stage);
      if (!isGrowthPass(verdict)) {
        // 个人锁丢失不是普通拒绝(普通拒绝只停本步、回合级继续):原样抛出,让阶段运行器结束个人轮(同 `makeBootstrapAuth`);rsi 失锁已由 `evaluateGrowth` 上抛
        if (verdict.code === 'lock_lost') throw new PersonalLockLost();
        return { ok: false, code: verdict.code };
      }
      const gop = opOfReq(req);
      try {
        await checkGrowthVeto(verdict, d.round, gop, d.readers);
      } catch (e) {
        if (e instanceof StaleGrowth) return { ok: false, code: stale(e) };
        throw e;
      }
      const hook: BeforeRefUpdate = async () => {
        try {
          requireGrowth(verdict, d.round, gop);
        } catch (e) {
          if (e instanceof StaleGrowth) throw new BeforeRefUpdateDenied(stale(e));
          throw e;
        }
      };
      return { ok: true, hook };
    },
  };
}
