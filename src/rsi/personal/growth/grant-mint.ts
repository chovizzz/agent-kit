/**
 * D2 S1-c(W0-43 第 20 条):授予子步的 **grant pass 铸造口**。与 `claim.ts` 同口径(装配核对 → 候选身份 → 权威记录现读 → `evaluateGrowth` → `checkGrowthVeto`),
 * 但返回 pass 本身(`grantCanary` 是 `pass_param` 汇点,pass 由调用方持有并交给汇点,汇点内的复核端口消耗它),不返回钩子。
 * 不改 `claim.ts`(S1-b 已验收的锚点不移位);每个回合现建一个,绑定本回合的 `BothRound`、读口与 `GrowthStage`。
 * 只读:本文件没有任何写出口;失锁类错误原样传播;`discard` 只用于「已铸 pass 但授予在汇点之前就放弃」的作废(`requireGrowth` 无论成败都使 pass 作废)。
 */
import type { PersonalLifecycleRecord } from '../../../contracts/rsi-personal.js';
import { PersonalLockLost, StaleGrowth, isRsiLockLost } from '../stage/errors.js';
import {
  checkGrowthVeto,
  evaluateGrowth,
  isGrowthPass,
  requireGrowth,
  type GrowthOp,
  type GrowthPass,
  type GrowthReaders,
  type GrowthReq,
  type GrowthStage,
} from '../stage/growth.js';
import type { BothRound } from '../stage/round.js';

export type GrantMint =
  | { readonly ok: true; readonly pass: GrowthPass; discard(): void }
  | { readonly ok: false; readonly code: string };

export interface GrantPassMint {
  mintGrant(cand: { readonly id: string; readonly content_sha256: string }): Promise<GrantMint>;
}

const isLockish = (e: unknown): boolean => e instanceof PersonalLockLost || isRsiLockLost(e);

function wired(stage: GrowthStage | undefined, op: string): boolean {
  try {
    const ops = stage?.ops as { has?: unknown } | undefined | null;
    if (typeof ops !== 'object' || ops === null || typeof ops.has !== 'function') return false;
    return (ops.has as (v: unknown) => unknown).call(ops, op) === true;
  } catch {
    return false;
  }
}

export function makeGrantPassMint(d: {
  readonly round: BothRound;
  readonly readers: GrowthReaders;
  readonly stage: GrowthStage;
  readonly readRecord: (id: string) => Promise<PersonalLifecycleRecord | null>;
}): GrantPassMint {
  return {
    async mintGrant(cand): Promise<GrantMint> {
      // 1. 装配核对先于一切读(未装配 grant = growth_unwired,零读口 / 零记录读)
      if (!wired(d.stage, 'grant')) return { ok: false, code: 'growth_unwired' };
      // 2. 候选身份:各字段只读一次
      const c = cand as { id?: unknown; content_sha256?: unknown } | null;
      const id: unknown = typeof c === 'object' && c !== null ? c.id : undefined;
      const sha: unknown = typeof c === 'object' && c !== null ? c.content_sha256 : undefined;
      if (typeof id !== 'string' || id === '' || typeof sha !== 'string' || sha === '') {
        return { ok: false, code: 'claim_bad_request' };
      }
      // 3. 权威记录现读:lifecycle / source 取自它;非法返回 / getter 抛错同归 record_unreadable(失锁原样抛)
      let snap: {
        rid: unknown;
        rsha: unknown;
        lifecycle: PersonalLifecycleRecord['lifecycle'];
        source: PersonalLifecycleRecord['source_proposal'];
      } | null = null;
      try {
        const rec: unknown = await d.readRecord(id);
        if (rec !== null) {
          if (typeof rec !== 'object') throw new TypeError('record_not_object');
          const r = rec as PersonalLifecycleRecord;
          snap = {
            rid: r.id,
            rsha: r.content_sha256,
            lifecycle: r.lifecycle,
            source: r.source_proposal,
          };
        }
      } catch (e) {
        if (isLockish(e)) throw e;
        return { ok: false, code: 'record_unreadable' };
      }
      if (snap === null) return { ok: false, code: 'candidate_absent' };
      if (snap.rid !== id || snap.rsha !== sha) return { ok: false, code: 'candidate_changed' };
      const req: GrowthReq = {
        op: 'grant',
        cand: { id, content_sha256: sha, lifecycle: snap.lifecycle, source: snap.source },
      };
      const verdict = await evaluateGrowth(d.round, req, d.readers, d.stage);
      if (!isGrowthPass(verdict)) {
        // 个人锁丢失不是普通拒绝:原样抛出(同 claim.ts);rsi 失锁已由 evaluateGrowth 上抛
        if (verdict.code === 'lock_lost') throw new PersonalLockLost();
        return { ok: false, code: verdict.code };
      }
      const gop: GrowthOp = { cap: 'grant', cand: { id, content_sha256: sha } };
      try {
        await checkGrowthVeto(verdict, d.round, gop, d.readers);
      } catch (e) {
        if (e instanceof StaleGrowth) return { ok: false, code: `stale:${e.reason}` };
        throw e;
      }
      return {
        ok: true,
        pass: verdict,
        discard: (): void => {
          try {
            requireGrowth(verdict, d.round, gop);
          } catch {
            /* 预期:只要它「无论成败都作废」的副作用 */
          }
        },
      };
    },
  };
}
