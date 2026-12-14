/**
 * D2 S1-b(W0-43 补充 12):候选类增影响 op(`shadow_to_canary` / `grant` / `deploy_inject`)的 **D 专属列**(`OP_CHECK_PROFILE` 的 `extra: on`;读口 `extra` 的候选分支)。
 * 顺序(首个失败即返回,零写入):
 *  1. 候选来源缺失 → `source_unknown`(与 G6 的纯判定同口径,这里再兜一层:读口被单独调用也不放行);
 *  2. `lifecycle` 与 op 相配:`shadow_to_canary` 要 `shadow`;`grant` / `deploy_inject` 要 `canary`,否则 `creation_unready`
 *     (`grant_denied_after_rollback_record_not_canary` 的读口一层;汇点提交前复核另读一次);
 *  3. purge journal:在场 → `purge`;`invalid` / `unreadable` / 抛错 → `creation_unready`(读不出 = 不放行);
 *  4. near 指纹能力非 ready(`nearFpCapability() !== 'ready'`)→ `near_fp_unavailable`;
 *  5. `deploy_inject`:`canary.json` 与候选 `(id, sha)` 对应,否则 `creation_unready`(授予先于注入;D v4 §3.3 `deploy_inject` 行)。
 * 事实源全部经注入的窄端口(依赖倒置;本文件**不 import** 任何读盘 / canary / near 实现,也不 import stage 运行时模块)。失锁类错误原样上抛,其余读失败 = 拒绝。
 */
import type { CandidateReq, CheckResult, ExtraDeny } from '../stage/growth.js';
import { PersonalLockLost, isRsiLockLost } from '../stage/errors.js';
import type { BothRound } from '../stage/round.js';

export interface CandidateExtra {
  check(round: BothRound, req: CandidateReq): Promise<CheckResult<ExtraDeny>>;
}

export interface CandidateExtraDeps {
  /** `nearFpCapability() === 'ready'`(装配处把能力源收成布尔;抛错 = 拒绝) */
  nearFpReady(): Promise<boolean>;
  purgeJournal(): Promise<'absent' | 'present' | 'invalid' | 'unreadable'>;
  /** `canary.json` 是否列着该候选 `(id, content_sha256)`(仅 `deploy_inject` 读) */
  canaryMatches(cand: { id: string; content_sha256: string }): Promise<boolean>;
}

const NEED_LIFECYCLE = {
  shadow_to_canary: 'shadow',
  grant: 'canary',
  deploy_inject: 'canary',
} as const;
const isLockish = (e: unknown): boolean => e instanceof PersonalLockLost || isRsiLockLost(e);

export function makeCandidateExtra(d: CandidateExtraDeps): CandidateExtra {
  const refuse = (code: ExtraDeny): CheckResult<ExtraDeny> => ({ ok: false, code });
  return {
    async check(_round: BothRound, req: CandidateReq): Promise<CheckResult<ExtraDeny>> {
      // 跨信任边界:op / cand 每个字段只读一次
      const r = req as { op?: unknown; cand?: unknown } | null;
      const op: unknown = typeof r === 'object' && r !== null ? r.op : undefined;
      const c = (typeof r === 'object' && r !== null ? r.cand : undefined) as
        | { id?: unknown; content_sha256?: unknown; lifecycle?: unknown; source?: unknown }
        | null
        | undefined;
      if (typeof op !== 'string' || !Object.hasOwn(NEED_LIFECYCLE, op)) {
        return refuse('creation_unready');
      }
      if (typeof c !== 'object' || c === null) return refuse('creation_unready');
      const { id, content_sha256: sha, lifecycle, source } = c;
      if (typeof id !== 'string' || id === '' || typeof sha !== 'string' || sha === '') {
        return refuse('creation_unready');
      }
      if (source === null || source === undefined) return refuse('source_unknown');
      if (lifecycle !== NEED_LIFECYCLE[op as keyof typeof NEED_LIFECYCLE]) {
        return refuse('creation_unready');
      }
      try {
        const j = await d.purgeJournal();
        if (j === 'present') return refuse('purge');
        if (j !== 'absent') return refuse('creation_unready');
        if ((await d.nearFpReady()) !== true) return refuse('near_fp_unavailable');
        if (
          op === 'deploy_inject' &&
          (await d.canaryMatches({ id, content_sha256: sha })) !== true
        ) {
          return refuse('creation_unready');
        }
      } catch (e) {
        if (isLockish(e)) throw e;
        return refuse('creation_unready');
      }
      return { ok: true };
    },
  };
}
