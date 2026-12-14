/**
 * D3d(W0-40第 1 条):`GrowthClaimPort.claim` 的**真实现**(订正 W0-30 第 1、9 条「真实现归 D2」)。每个回合现建一个(绑定本回合的 `BothRound`、读口与 `GrowthStage`)。
 *
 * `claim('candidate_create', null)`:`evaluateGrowth` → `checkGrowthVeto`(现读外部否决事实)→ 返回钩子;钩子由提交底座在 `update-ref` 之前调用 `requireGrowth`
 * (`StaleGrowth` 一律转成 `BeforeRefUpdateDenied`,提交返回 `denied`,引用不动)。拒绝 = `{ok:false, code}`(只读,零写入)。
 * D2 S1-b:同一端口覆盖 `shadow_to_canary` / `deploy_inject`:**先**按注入的 `stage` 核对装配(未装配 → `growth_unwired`,先于 cand 校验、记录现读与任何读口调用),再校验候选身份(缺 / 畸形 → `claim_bad_request`),
 * 再现读权威记录(`lifecycle` / `source` 取自它;缺 → `candidate_absent`、身份不符 → `candidate_changed`、读失败 → `record_unreadable`),最后同 `candidate_create` 的 evaluate → veto → 钩子。`bootstrap` 不经本端口(`bootstrap-auth.ts`)。
 * **claim 与提交之间不得出现任何被 `writeAdapter` 包装的写**(否则 `gen_changed`):本文件只读。
 * 失锁与 `RoundInternalError` 原样传播(端口契约:端口自己抛出的错误不吞)。
 */
import type { PersonalLifecycleRecord } from '../../../contracts/rsi-personal.js';
import type { BeforeRefUpdate, GrowthClaimOp, GrowthClaimPort } from '../candidate-ports.js';
import { BeforeRefUpdateDenied } from '../commit.js';
import { PersonalLockLost, StaleGrowth, isRsiLockLost } from '../stage/errors.js';
import {
  checkGrowthVeto,
  evaluateGrowth,
  isGrowthPass,
  opOfReq,
  requireGrowth,
  type GrowthReaders,
  type GrowthOpName,
  type GrowthReq,
  type GrowthStage,
} from '../stage/growth.js';
import type { BothRound } from '../stage/round.js';

/** D3d 装配的 op 集合(W0-40第 1 条;冻结:D3d 的断言钉着它,D2 另设 {@link D2B_GROWTH_OPS},不改本常量) */
export const D3D_GROWTH_OPS: ReadonlySet<'bootstrap' | 'candidate_create'> = Object.freeze(
  new Set(['bootstrap', 'candidate_create'] as const),
);
export const D3D_GROWTH_STAGE: GrowthStage = Object.freeze({ ops: D3D_GROWTH_OPS });

/**
 * D2 S1-b(W0-43 第 5 条及补充 12):`GrowthStage.ops` 逐项装配。**不含 `admission`**:冻结的 `OP_CHECK_PROFILE.admission` 的 G11 / extra 皆 off,
 * 读口的 `wired:false` 读不到,装配它会让生产全绿读口铸出 admission pass;`stepAdmission` 的授权由 W10b 接线时另行装配。
 * `grant` 由 G11 `versions` 在 W10b 前恒拒(`admission`);本块没有任何生产调用方铸 `grant` pass。
 */
export const D2B_GROWTH_OPS: ReadonlySet<GrowthOpName> = Object.freeze(
  new Set<GrowthOpName>([
    'bootstrap',
    'candidate_create',
    'shadow_to_canary',
    'deploy_inject',
    'grant',
  ]),
);
export const D2B_GROWTH_STAGE: GrowthStage = Object.freeze({ ops: D2B_GROWTH_OPS });

const stale = (e: StaleGrowth): string => `stale:${e.reason}`;

/** 跨信任边界的 `op` 与注入 stage 的装配核对:形状按 `ReadonlySet`(`has` 是函数、结果严格 `true`),任何异常 = 未装配(与 `evaluateGrowth` 同口径) */
function wires(stage: GrowthStage | undefined, op: string): boolean {
  try {
    const ops = stage?.ops as { has?: unknown } | undefined | null;
    if (typeof ops !== 'object' || ops === null || typeof ops.has !== 'function') return false;
    return (ops.has as (v: unknown) => unknown).call(ops, op) === true;
  } catch {
    return false;
  }
}

const CLAIM_OPS: ReadonlySet<string> = new Set<GrowthClaimOp>([
  'candidate_create',
  'shadow_to_canary',
  'deploy_inject',
]);

/** 失锁类错误原样上抛(个人失锁 / rsi 失锁),其余读失败按拒绝处理 */
const isLockish = (e: unknown): boolean => e instanceof PersonalLockLost || isRsiLockLost(e);

export function makeGrowthClaim(d: {
  readonly round: BothRound;
  readonly readers: GrowthReaders;
  readonly stage: GrowthStage;
  /** 候选类 op 的权威记录现读口(窄端口;缺 = 候选类 op 视为未装配,fail-closed) */
  readonly readRecord?: (id: string) => Promise<PersonalLifecycleRecord | null>;
}): GrowthClaimPort {
  return {
    async claim(
      op: GrowthClaimOp,
      cand: { id: string; content_sha256: string } | null,
    ): Promise<{ ok: true; hook: BeforeRefUpdate } | { ok: false; code: string }> {
      // 1. 装配核对(注入的 stage 判,先于 cand 校验、记录读与任何读口调用;`bootstrap` 不经本端口)
      if (typeof op !== 'string' || !CLAIM_OPS.has(op) || !wires(d.stage, op)) {
        return { ok: false, code: 'growth_unwired' };
      }
      let req: GrowthReq;
      if (op === 'candidate_create') {
        if (cand !== null) return { ok: false, code: 'claim_bad_request' };
        req = { op: 'candidate_create' };
      } else {
        // 2. 候选身份:每个字段只读一次;缺 / 畸形 = claim_bad_request
        const c = cand as { id?: unknown; content_sha256?: unknown } | null;
        const id: unknown = typeof c === 'object' && c !== null ? c.id : undefined;
        const sha: unknown = typeof c === 'object' && c !== null ? c.content_sha256 : undefined;
        if (typeof id !== 'string' || id === '' || typeof sha !== 'string' || sha === '') {
          return { ok: false, code: 'claim_bad_request' };
        }
        if (d.readRecord === undefined) return { ok: false, code: 'growth_unwired' };
        // 3. 权威记录现读:`lifecycle` / `source` 取自它(不取调用方),身份必须一致
        // 记录读口返回值是跨信任边界的输入:非对象(undefined 等)或字段 getter 抛错都在同一错误边界内收敛成 `record_unreadable`(失锁类原样抛);各字段只读一次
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
        // 校验过的值就是授权用的值(getter / Proxy 不能让校验值与请求值分叉)
        const { rid, rsha, lifecycle, source } = snap;
        if (rid !== id || rsha !== sha) {
          return { ok: false, code: 'candidate_changed' };
        }
        req = { op, cand: { id, content_sha256: sha, lifecycle, source } };
      }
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
      const candidateOp = op !== 'candidate_create';
      const hookOp = gop;
      const hook: BeforeRefUpdate = async () => {
        try {
          // 候选类 op(D2 S1-b):`update-ref` 之前**再现读一次**外部否决(B / U / 暂停 / 凭据命中)——claim 与提交之间出现的否决不能被早先的现读掩盖
          // (`pause_between_guard_and_write`);`candidate_create` 的钩子保持 D3d 行为(只消费)
          if (candidateOp) await checkGrowthVeto(verdict, d.round, hookOp, d.readers);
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
