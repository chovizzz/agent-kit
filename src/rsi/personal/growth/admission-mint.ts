/**
 * W10b M3(W0-53 第 4.1 条):**admission pass 的唯一铸造口**。口径同 `grant-mint.ts`:装配核对(先于一切读)→ `evaluateGrowth({op:'admission'})` → `checkGrowthVeto` → 返回 pass 与 `discard`。
 * `admission` 没有候选,所以没有身份校验与记录现读。每个回合现建一个,绑定本回合的 `BothRound`、读口与 `GrowthStage`。
 * 只读:本文件没有任何写出口;失锁类错误原样上抛。`stepAdmission` 在提交前复核里消耗 pass;没有走到写(`unchanged` / `blocked`)的 pass 由调用方 `discard`。
 */
import { PersonalLockLost, StaleGrowth } from '../stage/errors.js';
import {
  checkGrowthVeto,
  evaluateGrowth,
  isGrowthPass,
  requireGrowth,
  type GrowthOp,
  type GrowthOpName,
  type GrowthPass,
  type GrowthReaders,
  type GrowthStage,
} from '../stage/growth.js';
import type { BothRound } from '../stage/round.js';

/** 准入接线装配的 op 集合:恰 `admission`。独立于 `D3D_GROWTH_OPS` / `D2B_GROWTH_OPS`(后两者不含它,候选类 op 的铸造口也就铸不出它) */
export const ADMISSION_GROWTH_OPS: ReadonlySet<GrowthOpName> = Object.freeze(
  new Set<GrowthOpName>(['admission']),
);
export const ADMISSION_GROWTH_STAGE: GrowthStage = Object.freeze({ ops: ADMISSION_GROWTH_OPS });

export type AdmissionMint =
  | { readonly ok: true; readonly pass: GrowthPass; discard(): void }
  | { readonly ok: false; readonly code: string };

const OP: GrowthOp = Object.freeze({ cap: 'admission' });

/** 装配核对:形状按 `ReadonlySet`(`has` 是函数、结果严格 `true`),任何异常 = 未装配(与 `evaluateGrowth` 同口径) */
function wired(stage: GrowthStage | undefined): boolean {
  try {
    const ops = stage?.ops as { has?: unknown } | undefined | null;
    if (typeof ops !== 'object' || ops === null || typeof ops.has !== 'function') return false;
    return (ops.has as (v: unknown) => unknown).call(ops, 'admission') === true;
  } catch {
    return false;
  }
}

export function makeAdmissionPassMint(d: {
  readonly round: BothRound;
  readonly readers: GrowthReaders;
  readonly stage: GrowthStage | undefined;
}): () => Promise<AdmissionMint> {
  return async () => {
    const { stage } = d;
    if (stage === undefined || !wired(stage)) return { ok: false, code: 'growth_unwired' };
    const verdict = await evaluateGrowth(d.round, { op: 'admission' }, d.readers, stage);
    if (!isGrowthPass(verdict)) {
      // 个人锁丢失不是普通拒绝:原样抛出(同 claim.ts);rsi 失锁已由 evaluateGrowth 上抛
      if (verdict.code === 'lock_lost') throw new PersonalLockLost();
      return { ok: false, code: verdict.code };
    }
    const discard = (): void => {
      try {
        requireGrowth(verdict, d.round, OP);
      } catch {
        /* 预期:只要它「无论成败都作废」的副作用 */
      }
    };
    try {
      await checkGrowthVeto(verdict, d.round, OP, d.readers);
    } catch (e) {
      discard();
      if (e instanceof StaleGrowth) return { ok: false, code: `stale:${e.reason}` };
      throw e;
    }
    return { ok: true, pass: verdict, discard };
  };
}
