/**
 * D2 S1-b(W0-43 第 4 条的读口接线):逐候选污染事实 `candidateTaint`(`GrowthReaderSources.candidateTaint` 的真实现;缺省 = `unknown`)。
 * 顺序(首个不成立即 `unknown`,fail-closed;`unknown` 在 G6 = `source_unknown`,拒绝增影响):
 *  1. 权威记录现读:缺 / `(id, sha)` 与请求不符 → `unknown`;
 *  2. 暂存提案现读(经记录的 `source_proposal`):缺 → `unknown`;
 *  3. **证据摘要口径**:`growthEvidenceTrusted(staged, rec)`——记录无摘要(旧版)或与暂存证据重算不等 → `unknown`(不调扫描器);
 *  4. 污染扫描(只读):`unavailable` / 候选在 `unknown` 里 → `unknown`;在 `tainted` 里 → `tainted`;否则 `clean`。
 * `conflict`(污染凭据与已有凭据冲突)本块不产出:`src/` 里没有任何生产产出方(grep 未查到;类型只在 `stage/growth.ts` 声明);缺省仍是拒绝方向(`unknown`),不会因缺它放行。
 * 失锁类错误原样上抛,其余读失败 = `unknown`。事实源全部经注入的窄端口;本文件只依赖纯函数 `growthEvidenceTrusted`。
 */
import type { PersonalLifecycleRecord } from '../../../contracts/rsi-personal.js';
import type { StagedProposal } from '../candidate-source.js';
import { growthEvidenceTrusted } from '../facts/facts-pure.js';
import { PersonalLockLost, isRsiLockLost } from '../stage/errors.js';
import type { CandidateReq, TaintFact } from '../stage/growth.js';
import type { TaintCandidate, TaintScanResult, TaintUnknownWhy } from '../stage/taint-types.js';

export interface CandidateTaintDeps {
  readRecord(id: string): Promise<PersonalLifecycleRecord | null>;
  /** 经记录的 `source_proposal` 读暂存提案;缺 = `null` */
  readStaged(rec: PersonalLifecycleRecord): Promise<Pick<StagedProposal, 'proposal'> | null>;
  scan(cand: TaintCandidate): Promise<TaintScanResult>;
}

/**
 * `unknown` 条目 why 的合法集。只取类型自 `stage/taint-types.ts`(闭包门:该模块不得进生产运行时闭包),所以这里本地列出;
 * 下面两行类型断言保证与 `TaintUnknownWhy` 双向一致(漏列 / 多列都编译失败)。
 */
const UNKNOWN_WHY = ['source_missing', 'run_dir_missing', 'mark_unreadable'] as const;
type _WhyCovered =
  Exclude<TaintUnknownWhy, (typeof UNKNOWN_WHY)[number]> extends never ? true : never;
type _WhyExact =
  Exclude<(typeof UNKNOWN_WHY)[number], TaintUnknownWhy> extends never ? true : never;
export const _whyChecks: [_WhyCovered, _WhyExact] = [true, true];

type Verdict = NonNullable<TaintFact['candidate']>;
const isLockish = (e: unknown): boolean => e instanceof PersonalLockLost || isRsiLockLost(e);

export function makeCandidateTaint(d: CandidateTaintDeps): (req: CandidateReq) => Promise<Verdict> {
  return async (req: CandidateReq): Promise<Verdict> => {
    const { id, content_sha256: sha } = req.cand;
    try {
      const rec = await d.readRecord(id);
      if (rec === null || rec.id !== id || rec.content_sha256 !== sha) return 'unknown';
      const staged = await d.readStaged(rec);
      if (staged === null) return 'unknown';
      if (!growthEvidenceTrusted(staged, rec)) return 'unknown';
      // 扫描输入取自**现读的权威记录**(不取请求里的 `source`:证据核验与污染扫描必须用同一来源)
      const res = await d.scan({
        id: rec.id,
        content_sha256: rec.content_sha256,
        lifecycle: rec.lifecycle,
        source: rec.source_proposal,
      });
      // 跨信任边界:结果形状先验证,畸形 = unknown(不能把不合法的结果当 clean)
      if (res.kind !== 'ok') return 'unknown';
      const { unknown: unk, tainted: tnt } = res;
      // 单候选扫描契约:条目只能是本候选;`unknown` 条目须带合法 `why`;任何不符(含别的候选的条目)= unknown,不当作 clean
      const isObj = (x: unknown): x is Record<string, unknown> =>
        typeof x === 'object' && x !== null;
      if (!Array.isArray(unk) || !Array.isArray(tnt)) return 'unknown';
      const whys: readonly unknown[] = UNKNOWN_WHY;
      for (const u of unk as unknown[]) {
        if (!isObj(u) || u.id !== id || !whys.includes(u.why)) return 'unknown';
      }
      for (const t of tnt as unknown[]) {
        if (!isObj(t) || t.id !== id) return 'unknown';
      }
      if (unk.length > 0) return 'unknown';
      if (tnt.length > 0) return 'tainted';
      return 'clean';
    } catch (e) {
      if (isLockish(e)) throw e;
      return 'unknown';
    }
  };
}
