/**
 * D2 S1-c(W0-43 第 20、21 条):S3 的**授予子步**——`canary_pending_grant`(派生态,不存盘)→ 授予 `canary.json` → 逐 agent 提交 `deploy_inject`。
 * 本文件只做编排,依赖全部经结构端口(`GrantStepPorts`;pass 对本文件是不透明类型 `P`,不 import 授权模块、不 import 任何 canary 写者);
 * 唯一的提交出口是 {@link deployViaApply} 里的 `applyEvent`(经 `claim('deploy_inject')` 取钩子,提交前再复核)。
 *
 * 不变量:
 *  - **无状态**:不存盘、不跨轮缓存 pass、无重试计数——恢复 = 下一轮重新现读(记录 canary ∧ canary.json 不匹配 = pending → 新 pass 重授;canary.json 匹配 ∧ 某 agent 仍 `none` → 只补 deploy)。
 *    「匹配」要求 `agents_inject` 非空且 `policy_fp` 等于现算的策略指纹({@link canaryReadOf}):静音过的、或按旧策略写下的文件是 pending,原因全部消失(策略已被确认)后的那一轮重授,不存「暂停过 / 改过策略」这个事实。
 *  - **顺序**(主代理裁定 2):同候选先 `grant` 后 `deploy`;`deploy` 之前现读 canary.json 匹配,`grant` 非 written 则本候选本轮止。
 *  - 单轮内每候选 `grant` 至多 1 次、每 (候选, agent) `deploy` 至多 1 次。
 *  - 失锁类与 `RoundInternalError` 原样传播(之后零端口调用);`grant` 抛错(写结果不可判定)→ 本候选本轮止、不继续 deploy;任何端口读失败 = 拒绝,不存在「读失败放行」。
 *  - `applyEvent` 返回 `halt`(完整性类)→ 整个子步立即中止并上报 `halted`。
 */
import type { CanaryDoc, PersonalLifecycleRecord } from '../../../contracts/rsi-personal.js';
import { applyEvent, type ApplyDeps } from '../candidate-apply.js';
import type { StepHalt } from '../candidate-ports.js';
import { PersonalLockLost, RoundInternalError, isRsiLockLost } from '../stage/errors.js';

export type CanaryRead =
  | { readonly kind: 'match'; readonly agents: readonly string[] }
  | { readonly kind: 'none' }
  | { readonly kind: 'unreadable' };

const POLICY_FP = /^[0-9a-f]{64}$/;

/**
 * `canary.json` 的读结果 → 这个候选的授予状态(生产装配与各夹具共用同一份映射)。
 * 已授予 = 候选 `(id, sha)` 对应、`agents_inject` 非空、**且** `policy_fp` 等于现算的策略指纹 `policyFp`。其余都是 `none` = 待授予,走与第一次授予相同的整条路径:
 *  - 对应但为空 = 静音留下的(授予本身写不出空的,见 `grantCanary`);停用原因还在时增长闸与提交前复核照常拒绝。
 *  - `policy_fp` 不等 = 授予之后改过策略,hint 已按 `policy_mismatch` 停注入;变化使确认失效时,增长闸 G2 拒到重新确认为止。
 * `policyFp` 不成形(算不出来)→ `unreadable`:既不当已授予,也不当待授予。
 */
export function canaryReadOf(
  doc:
    | {
        readonly kind: 'ok';
        readonly value: Pick<
          CanaryDoc,
          'candidate_id' | 'content_sha256' | 'agents_inject' | 'policy_fp'
        >;
      }
    | { readonly kind: 'absent' }
    | { readonly kind: 'unreadable' },
  cand: { readonly id: string; readonly content_sha256: string },
  policyFp: string,
): CanaryRead {
  if (doc.kind === 'unreadable' || !POLICY_FP.test(policyFp)) return { kind: 'unreadable' };
  return doc.kind === 'ok' &&
    doc.value.candidate_id === cand.id &&
    doc.value.content_sha256 === cand.content_sha256 &&
    doc.value.policy_fp === policyFp &&
    doc.value.agents_inject.length > 0
    ? { kind: 'match', agents: doc.value.agents_inject }
    : { kind: 'none' };
}

export type DeployOutcome =
  /** `effectsFailed`:权威副本已提交(确已注入),之后的审计 / 效果落地失败原因 */
  | { readonly kind: 'injected'; readonly effectsFailed?: string }
  | { readonly kind: 'denied'; readonly code: string }
  | { readonly kind: 'halt'; readonly halt: StepHalt };

export interface GrantStepPorts<P, G> {
  /** 权威记录全集现读(每次调用都重读) */
  readAll(): Promise<
    | { readonly kind: 'ok'; readonly value: readonly PersonalLifecycleRecord[] }
    | { readonly kind: 'unreadable' }
  >;
  /** `canary.json` 现读:与候选 `(id, sha)` 对应、`agents_inject` 非空且策略指纹等于现算值 = `match`;缺 / 不对应 / 已静音 / 策略变过 = `none`(= pending);文件读不出或指纹算不出 = `unreadable`。映射见 {@link canaryReadOf} */
  readCanary(cand: { id: string; content_sha256: string }): Promise<CanaryRead>;
  mintGrant(cand: {
    id: string;
    content_sha256: string;
  }): Promise<
    | { readonly ok: true; readonly pass: P; discard(): void }
    | { readonly ok: false; readonly code: string }
  >;
  /** 授予输入的权威来源(装配处;`null` = 来源未接线 / 拿不到 → 拒绝授予)。`G` 对本文件不透明(装配处绑定为 `GrantInput`) */
  plan(rec: PersonalLifecycleRecord): Promise<G | null>;
  grant(
    plan: G,
    pass: P,
  ): Promise<{ readonly kind: 'written' } | { readonly kind: 'refused'; readonly reason: string }>;
  deploy(rec: PersonalLifecycleRecord, agent: 'claude' | 'pi'): Promise<DeployOutcome>;
}

export interface GrantStepReport {
  readonly granted: string[];
  readonly deployed: { id: string; agent: string }[];
  readonly denied: { op: string; code: string }[];
  /** 已提交的 deploy 之后落地失败:`<id>:<agent>:<原因>` */
  readonly effectsFailed: string[];
  halted: StepHalt | null;
}

const DEPLOY_AGENTS = ['claude', 'pi'] as const;
const THREW = Symbol('port_threw');
// 原样上抛:失锁类与回合契约违约(`RoundInternalError`,同 claim.ts / reduce-step.ts);其余端口异常 = 拒绝
const propagates = (e: unknown): boolean =>
  e instanceof PersonalLockLost || isRsiLockLost(e) || e instanceof RoundInternalError;

export async function runGrantStep<P, G>(ports: GrantStepPorts<P, G>): Promise<GrantStepReport> {
  const report: GrantStepReport = {
    granted: [],
    deployed: [],
    denied: [],
    effectsFailed: [],
    halted: null,
  };
  // 端口抛非失锁错误 = 读 / 铸造失败 = 拒绝(本候选或本步止),不让异常穿出子步;失锁类原样上抛
  const guarded = async <T>(f: () => Promise<T>): Promise<T | typeof THREW> => {
    try {
      return await f();
    } catch (e) {
      if (propagates(e)) throw e;
      return THREW;
    }
  };
  const allR = await guarded(() => ports.readAll());
  const all = allR === THREW ? ({ kind: 'unreadable' } as const) : allR;
  if (all.kind !== 'ok') {
    report.denied.push({ op: 'grant', code: 'records_unreadable' });
    return report;
  }
  const ids = all.value
    .filter((r) => r.lifecycle === 'canary')
    .map((r) => r.id)
    .sort();
  for (const id of ids) {
    const rec = all.value.find((r) => r.id === id);
    if (rec === undefined) continue;
    const cand = { id: rec.id, content_sha256: rec.content_sha256 };
    const canaryR = await guarded(() => ports.readCanary(cand));
    let canary: CanaryRead = canaryR === THREW ? { kind: 'unreadable' } : canaryR;
    if (canary.kind === 'unreadable') {
      report.denied.push({ op: 'grant', code: 'canary_unreadable' });
      continue;
    }
    if (canary.kind === 'none') {
      // canary_pending_grant:每轮重新 guard,不补发
      const mintedR = await guarded(() => ports.mintGrant(cand));
      if (mintedR === THREW) {
        report.denied.push({ op: 'grant', code: 'grant_mint_threw' });
        continue;
      }
      const minted = mintedR;
      if (!minted.ok) {
        report.denied.push({ op: 'grant', code: minted.code });
        continue;
      }
      let plan: G | null;
      try {
        plan = await ports.plan(rec);
      } catch (e) {
        minted.discard();
        if (propagates(e)) throw e;
        report.denied.push({ op: 'grant', code: 'grant_plan_unavailable' });
        continue;
      }
      if (plan === null) {
        minted.discard();
        report.denied.push({ op: 'grant', code: 'grant_plan_unavailable' });
        continue;
      }
      let res: Awaited<ReturnType<typeof ports.grant>>;
      try {
        res = await ports.grant(plan, minted.pass);
      } catch (e) {
        if (propagates(e)) throw e;
        // 写结果不可判定:本候选本轮止(下一轮从 canary.json 现读恢复),不继续 deploy
        report.denied.push({ op: 'grant', code: 'grant_threw' });
        continue;
      }
      if (res.kind !== 'written') {
        report.denied.push({ op: 'grant', code: res.reason });
        continue;
      }
      report.granted.push(rec.id);
      const after = await guarded(() => ports.readCanary(cand));
      if (after === THREW || after.kind === 'unreadable') {
        report.denied.push({ op: 'deploy_inject', code: 'canary_unreadable' });
        continue;
      }
      if (after.kind !== 'match') {
        report.denied.push({ op: 'deploy_inject', code: 'canary_not_matching_after_grant' });
        continue;
      }
      canary = after;
    }
    // 逐 agent 提交 deploy_inject(每次前现读最新记录:上一个 agent 的提交已改变记录,旧快照会被 applyEvent 判 stale)
    for (const agent of DEPLOY_AGENTS) {
      if (!canary.agents.includes(agent)) continue;
      const freshR = await guarded(() => ports.readAll());
      const fresh = freshR === THREW ? ({ kind: 'unreadable' } as const) : freshR;
      if (fresh.kind !== 'ok') {
        report.denied.push({ op: 'deploy_inject', code: 'records_unreadable' });
        break;
      }
      const cur = fresh.value.find((r) => r.id === id);
      if (
        cur === undefined ||
        cur.lifecycle !== 'canary' ||
        cur.content_sha256 !== cand.content_sha256
      ) {
        report.denied.push({ op: 'deploy_inject', code: 'candidate_changed' });
        break;
      }
      if (cur.deploy[agent] !== 'none') continue; // 幂等:已注入的不动
      let out: DeployOutcome;
      try {
        out = await ports.deploy(cur, agent);
      } catch (e) {
        if (propagates(e)) throw e;
        report.denied.push({ op: 'deploy_inject', code: 'deploy_threw' });
        break;
      }
      if (out.kind === 'halt') {
        report.halted = out.halt;
        return report;
      }
      if (out.kind === 'denied') {
        report.denied.push({ op: 'deploy_inject', code: out.code });
        break;
      }
      report.deployed.push({ id: cur.id, agent });
      if (out.effectsFailed !== undefined) {
        report.effectsFailed.push(`${cur.id}:${agent}:${out.effectsFailed}`);
      }
    }
  }
  return report;
}

/**
 * 本模块唯一的 `applyEvent` 调用点(闭包门登记:`grant-step.ts`)。`admitted: true` 不是独立断言:`applyEvent` 内的 `claim('deploy_inject')` 先过 G11
 * (admission effective ∧ versionsMatch);claim 拒绝 = `denied`,事件根本不会提交。
 */
export function deployViaApply(d: ApplyDeps): GrantStepPorts<unknown, unknown>['deploy'] {
  return async (rec, agent): Promise<DeployOutcome> => {
    const r = await applyEvent(d, rec, {
      kind: 'deploy_inject',
      evidence: `grant_step:${agent}`,
      agent,
      admitted: true,
    });
    switch (r.kind) {
      case 'transitioned':
        if (r.lockLost === true) throw new PersonalLockLost();
        return r.effectsFailed === undefined
          ? { kind: 'injected' }
          : { kind: 'injected', effectsFailed: r.effectsFailed };
      case 'denied':
        return { kind: 'denied', code: r.why };
      case 'halt':
        return { kind: 'halt', halt: r.halt };
      case 'refused':
        return { kind: 'denied', code: `refused:${r.refusal.refused}` };
      case 'stale':
        return { kind: 'denied', code: `stale:${r.authoritative}` };
      case 'noop':
        return { kind: 'denied', code: 'noop' };
    }
  };
}
