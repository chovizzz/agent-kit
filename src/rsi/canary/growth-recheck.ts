/**
 * 增影响汇点的**提交前复核**(D2 S1-b;W0-43 第 6 条;D v4 §3.5 第 1–7 步):`grantCanary` / `stepAdmission` 在 tmp 写完之后、rename 之前调本文件造出的复核函数。
 * 两个复核函数(**不共用候选复核**:`admission` 无候选、无判官——`OP_CHECK_PROFILE.admission` 的 G4 / G6 / G8 / G11 皆 off):
 *  - `grant(pass, cand)`:现读权威记录(须在、`content_sha256` 一致、`lifecycle === 'canary'`)→ 撤销凭据未列出该候选 → purge(能力就绪 ∧ journal 不在场)→ 判官(W9 `checkJudgeGrowth` 经读口)
 *    → 外部否决现读(`checkGrowthVeto`)→ `requireGrowth(pass, round, {cap:'grant', cand})`(**消耗 pass**);
 *  - `admission(pass)`:purge → 外部否决现读 → `requireGrowth(pass, round, {cap:'admission'})`。
 * 不变量:**无论成败 pass 都作废**(早期检查失败时补一次 `requireGrowth` 来作废;`requireGrowth` 无论成败都使 pass 作废);任一失败抛 {@link PreRenameDenied}(码见各步),
 * 失锁类错误(个人 / rsi)在作废 pass 之后原样上抛;其余读失败 = 拒绝(`recheck_unreadable`),不存在「读失败放行」。
 * 依赖全部经注入的窄端口(`readers` 只取三个读口;事实源与 `evaluateGrowth` 同一份)。**不 import** 任何写模块;只依赖 stage 的 `requireGrowth` / `checkGrowthVeto` 与错误类型。
 */
import type { PersonalLifecycleRecord } from '../../contracts/rsi-personal.js';
import { normalizeJudgeVerdict } from '../personal/judge-slot.js';
import { PersonalLockLost, StaleGrowth, isRsiLockLost } from '../personal/stage/errors.js';
import {
  checkGrowthVeto,
  requireGrowth,
  type CandidateReq,
  type GrowthOp,
  type GrowthPass,
  type GrowthReaders,
} from '../personal/stage/growth.js';
import type { BothRound } from '../personal/stage/round.js';
import { PreRenameDenied } from './atomic-write.js';

export interface GrowthRecheckDeps {
  readonly round: BothRound;
  /** 与 `evaluateGrowth` 同一份读口;**每次调用时才取方法**(不在构造时解构) */
  readonly readers: Pick<GrowthReaders, 'purge' | 'judge' | 'externalVeto'>;
  /** 权威记录现读;不存在 = `null`,读失败 = 抛错 */
  readRecord(id: string): Promise<PersonalLifecycleRecord | null>;
  /** 撤销凭据是否已列出 `(id, sha)`;读失败 = 抛错 */
  revoked(id: string, sha: string): Promise<boolean>;
}

/**
 * 复核回执:**只有 {@link makeGrowthRecheck} 的复核函数在 `requireGrowth` 成功之后**才会签发(模块私有登记表),绑定被消耗的那个 pass。
 * 汇点在回调里用 {@link isRecheckReceipt} 核对回执与自己手里的 pass:误装配的空实现 / 提前返回 / 返回别的 pass 的回执,都拿不到有效回执 = 不 rename。
 */
export interface RecheckReceipt {
  readonly kind: 'rechecked';
}
const receipts = new WeakMap<object, { pass: GrowthPass; ticket: object; scope: string }>();
/** 回执作用域:汇点用**自己手里的候选**独立构造,与端口实际复核的操作比对(端口误转发 / 复核了别的候选 = 不符) */
export const grantScope = (c: { id: string; content_sha256: string }): string =>
  JSON.stringify(['grant', c.id, c.content_sha256]);
export const ADMISSION_SCOPE = JSON.stringify(['admission']);
/**
 * 核对回执:**绑定 pass 与「本次提交的票据」**(票据由 `writeRsiFileAtomic` 在 tmp 写完之后、每次调用新建并交给回调),且**一次性**(核对通过即删除)。
 * 提前签发的回执(早先的复核、缓存)带的是别的票据 = 无效:堵「首次出示的旧回执绕过本次提交的现读」。
 */
export function isRecheckReceipt(
  x: unknown,
  pass: GrowthPass,
  ticket: object,
  scope: string,
): x is RecheckReceipt {
  if (typeof x !== 'object' || x === null) return false;
  const b = receipts.get(x);
  if (b === undefined || b.pass !== pass || b.ticket !== ticket || b.scope !== scope) return false;
  receipts.delete(x);
  return true;
}

/** 汇点看到的复核端口(结构类型;`CanaryWriterDeps.recheck` / `AdmissionWriterDeps.recheck`);返回值是回执,汇点必须核对 */
export interface GrowthRecheckPort {
  grant(
    pass: GrowthPass,
    cand: { readonly id: string; readonly content_sha256: string },
    ticket: object,
  ): Promise<RecheckReceipt>;
  admission(pass: GrowthPass, ticket: object): Promise<RecheckReceipt>;
}

/** 运行期核对端口形状(跨信任边界:装配漏接 / 畸形 = 汇点在任何读写之前拒绝) */
export function recheckWired(p: unknown, method: 'grant' | 'admission'): p is GrowthRecheckPort {
  if (typeof p !== 'object' || p === null) return false;
  return typeof (p as Record<string, unknown>)[method] === 'function';
}

const isLockish = (e: unknown): boolean => e instanceof PersonalLockLost || isRsiLockLost(e);
const denied = (code: string): PreRenameDenied => new PreRenameDenied(code);

export function makeGrowthRecheck(d: GrowthRecheckDeps): GrowthRecheckPort {
  /** 作废 pass:`requireGrowth` 无论成败都使它作废;这里只要它的副作用 */
  const burn = (pass: GrowthPass, op: GrowthOp): void => {
    try {
      requireGrowth(pass, d.round, op);
    } catch {
      /* 预期:未经现读 / 已用 / op 不符等;目的只是作废 */
    }
  };

  /** 早期检查(事实读取):返回拒绝码或 `null`;失锁类错误原样抛,其余读失败 = `recheck_unreadable` */
  async function settle(
    pass: GrowthPass,
    op: GrowthOp,
    ticket: object,
    scope: string,
    pre: () => Promise<string | null>,
  ): Promise<RecheckReceipt> {
    if (typeof ticket !== 'object' || ticket === null) {
      burn(pass, op);
      throw denied('recheck_unverified');
    }
    let code: string | null;
    try {
      code = await pre();
    } catch (e) {
      burn(pass, op);
      if (isLockish(e)) throw e;
      throw denied('recheck_unreadable');
    }
    if (code !== null) {
      burn(pass, op);
      throw denied(code);
    }
    try {
      await checkGrowthVeto(pass, d.round, op, d.readers);
      requireGrowth(pass, d.round, op);
    } catch (e) {
      burn(pass, op);
      if (e instanceof StaleGrowth) throw denied(`stale:${e.reason}`);
      throw e; // 失锁类等:作废后原样上抛
    }
    const receipt: RecheckReceipt = Object.freeze({ kind: 'rechecked' as const });
    receipts.set(receipt, { pass, ticket, scope });
    return receipt;
  }

  const purgeCode = async (): Promise<string | null> => {
    const f = await d.readers.purge(d.round);
    return f.capabilityReady === true && f.journalPresent === false ? null : 'purge';
  };

  return {
    async grant(pass, cand, ticket): Promise<RecheckReceipt> {
      // 候选身份只读一次(getter / Proxy 不能让现读、撤销查询、判官请求与回执作用域各看到不同的候选)
      const id = cand.id;
      const sha = cand.content_sha256;
      const op: GrowthOp = { cap: 'grant', cand: { id, content_sha256: sha } };
      return settle(pass, op, ticket, grantScope({ id, content_sha256: sha }), async () => {
        const rec = await d.readRecord(id);
        if (rec === null || rec.id !== id || rec.lifecycle !== 'canary') {
          return 'candidate_not_canary';
        }
        if (rec.content_sha256 !== sha) return 'content_changed';
        // 撤销读口只认严格布尔:`true` = 已列出;`false` = 未列出;其它(undefined / null / 假值)= 读口违约,拒绝而不是当作「未撤销」
        const listed: unknown = await d.revoked(id, sha);
        if (listed === true) return 'revoked';
        if (listed !== false) return 'recheck_unreadable';
        const p = await purgeCode();
        if (p !== null) return p;
        const req: CandidateReq = {
          op: 'grant',
          cand: {
            id: rec.id,
            content_sha256: rec.content_sha256,
            lifecycle: rec.lifecycle,
            source: rec.source_proposal,
          },
        };
        const v = normalizeJudgeVerdict(await d.readers.judge(d.round, req));
        if (v === null) return 'judge_indeterminate';
        return v.ok ? null : v.code;
      });
    },
    async admission(pass, ticket): Promise<RecheckReceipt> {
      return settle(pass, { cap: 'admission' }, ticket, ADMISSION_SCOPE, purgeCode);
    },
  };
}
