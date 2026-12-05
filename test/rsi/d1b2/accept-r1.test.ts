/**
 * D1b-2 主代理验收第 1 轮的四条返工(第 1 条 commit.ts 清理结果见 `commit-hook.test.ts`;第 2 条架构门见 `growth-sinks-arch.test.ts`):
 *  - 第 3 条 `creation_audit_pending_survives_truncation`(AUD / W0-32 取代原「截断前确认创建审计」):创建审计的待办随记录持久化,截断转移不碰审计端(审计端宕机 / 缺端口 / deferred 都照常提交,减影响事件也不再被挡);
 *    三个故障点(提交后 working.put 前、working.put 后审计前、审计行已落但清除提交没成)之后跨过 256 条窗口:审计端恢复后结算 → 最终恰好一行、原 `at`、原键、待办清除;
 *  - 第 4 条 `creation_requires_seal`:放行的 claim + 不装 seal → 创建提交与创建审计都不被调用(不能用恒拒 claim 代替);减影响入口无封存照常;
 *  - 第 5 条 `denied_is_apply_result_branch`:被拒是 `ApplyResult` 自己的分支,不进冻结的 `StepHalt`;增效事件被拒只记 `growthDenied`、后续减影响照跑;减影响提交返回 denied → `commit_failed`(fail-closed)。
 */
import { describe, expect, it } from 'vitest';
import type {
  CandidateWorkingCopy,
  PersonalLifecycleRecord,
  RsiAuditLine,
} from '../../../src/contracts/rsi-personal.js';
import { RsiLockError } from '../../../src/rsi/lock-error.js';
import { PERSONAL_REPO_INVALID, type CommitResult } from '../../../src/rsi/personal/commit.js';
import { PersonalLockLost } from '../../../src/rsi/personal/stage/errors.js';
import { applyEvent } from '../../../src/rsi/personal/candidate-apply.js';
import { startRollback } from '../../../src/rsi/personal/rollback.js';
import { CREATION_FROM } from '../../../src/rsi/personal/candidate-record.js';
import { runPersonalStep } from '../../../src/rsi/personal/candidate-step.js';
import { creationAuditItems } from '../../../src/rsi/personal/creation-audit.js';
import { settleCreationAudits } from '../../../src/rsi/personal/creation-audit-settle.js';
import { auditKeyOf, keyedAuditSink } from '../../../src/rsi/personal/effects-recover.js';
import {
  deferredKeyedEffects,
  type KeyedEffectResult,
  type KeyedEffectSink,
} from '../../../src/rsi/personal/rollback-ports.js';
import { makeFx, runWrite } from '../auto/write-fixture.js';
import { world7, harmReq, recordOf, ID as ID7 } from '../rollback/w7-fixture.js';
import { E, entry, rec, SIG } from '../personal/transition-fixture.js';
import { gateFactsNoBusy, MemStore, staged, world3, type World3 } from '../personal/w3-fixture.js';

const V1B = 2;
const A = 'ra_aaaaaaaaaaaa';
const B = 'ra_bbbbbbbbbbbb';
const CREATED_AT = '2026-10-01T00:00:00.000Z';

function wcFor(r: PersonalLifecycleRecord, queued: string | null = null): CandidateWorkingCopy {
  return {
    schema_version: 1,
    id: r.id,
    cluster_signature: { ...SIG },
    source: { run_id: 'run-1', proposal_id: '2026-11-05-001' },
    shadow: { sessions: 25, hits: 3, canary_ready_since: null, queued_since: queued },
    evidence: { sessions: [], days: [] },
    stats: { sessions_observed: 0, sessions_treat: 0, sessions_control: 0, bytes_injected: 0 },
    repo_removal_deferred: false,
  };
}

function propose(w: World3): void {
  w.stagedList = [staged()];
  w.gateFacts.fn = async () => gateFactsNoBusy();
}

/** 带键审计假件(按生产语义:同键只生效一次);`fault` 一次性 */
class KeyedAudit {
  rows = new Map<string, RsiAuditLine>();
  calls: string[][] = [];
  log: string[];
  /** 持续宕机(每次调用都抛,不自动恢复;测试自己翻回 false) */
  down = false;
  fault: 'none' | 'throw_before' | 'throw_after' | 'sealed' | 'lock_lost' | 'personal_lock_lost' =
    'none';
  constructor(log: string[] = []) {
    this.log = log;
  }
  appendKeyed = async (items: readonly { line: RsiAuditLine; idem_key?: string }[]) => {
    const f = this.fault;
    this.calls.push(items.map((i) => i.idem_key ?? ''));
    this.log.push('audit');
    if (this.down) throw new Error('audit_down');
    if (f === 'throw_before') {
      this.fault = 'none';
      throw new Error('audit_down');
    }
    if (f === 'sealed') {
      this.fault = 'none';
      throw Object.assign(new Error('sealed'), {
        name: 'AuditSealedError',
        code: 'sealed_interval',
      });
    }
    if (f === 'lock_lost') {
      this.fault = 'none';
      throw new RsiLockError('lock_lost');
    }
    if (f === 'personal_lock_lost') {
      this.fault = 'none';
      throw new PersonalLockLost();
    }
    for (const it of items) {
      const key = auditKeyOf(it.line.id, it.idem_key ?? '');
      if (!this.rows.has(key)) this.rows.set(key, it.line);
    }
    if (f === 'throw_after') {
      this.fault = 'none';
      throw new Error('ack_lost');
    }
  };
  /** 对账 / 补做出口:同一份 `rows`、同一键空间,行取效果里带的那一行 */
  asSink(): KeyedEffectSink {
    return {
      applyOnce: async (key, effects): Promise<KeyedEffectResult> => {
        if (this.rows.has(key)) return 'already';
        const e = effects[0];
        if (e?.type !== 'append_audit') throw new Error('unexpected effect');
        this.rows.set(key, e.line);
        return 'applied';
      },
    };
  }
}

const creationEntry = (): PersonalLifecycleRecord['transitions'][number] => ({
  dim: 'lifecycle',
  from: CREATION_FROM,
  to: 'proposed',
  at: CREATED_AT,
  reason: 'ingested',
  idem_key: 'c'.repeat(16),
});

/** 窗口里恰好 `n` 条:第 0 条是创建条目,其余是占位条目(不是创建行) */
const windowed = (r: PersonalLifecycleRecord, n: number): PersonalLifecycleRecord => ({
  ...r,
  transitions: [creationEntry(), ...Array.from({ length: n - 1 }, (_, i) => entry(i + 100))],
});

const creationKey = (id: string): string => auditKeyOf(id, 'c'.repeat(16));

/** 窗口里恰好 `n` 条且带创建审计待办(W0-32):创建条目会被下一次转移挤出窗口,待办随记录继承 */
const windowedPending = (r: PersonalLifecycleRecord, n: number): PersonalLifecycleRecord => ({
  ...windowed(r, n),
  creation_audit_pending: { at: CREATED_AT, idem_key: 'c'.repeat(16) },
});

/**
 * 只让「清除待办」那一次提交按 `result` 失败(模拟「审计行已落、清除提交没成」的崩溃)。判据同 `step_settle_commit_failure_halts`:
 * 内容里已无待办键、而权威副本里该记录仍带待办。其它提交(创建、创建后同步内的转移)一律放行(不按提交序号失败:会被中间转移先撞上,区分不了清除提交)。
 */
function failClearingCommit(w: World3, result: CommitResult): { failed: () => number } {
  const orig = w.store.commit.bind(w.store);
  let failed = 0;
  w.store.commit = async (spec) => {
    const clears = spec.upserts.some((u) => {
      const id = /^lifecycle\/(.+)\.json$/.exec(u.path)?.[1];
      return (
        id !== undefined &&
        !u.content.includes('creation_audit_pending') &&
        w.store.records.get(id)?.creation_audit_pending !== undefined
      );
    });
    if (!clears) return orig(spec);
    failed++;
    return result;
  };
  return { failed: () => failed };
}

describe('creation_audit_pending_survives_truncation(AUD / W0-32;取代原第 3 条「截断前确认创建审计」)', () => {
  it('截断创建条目的转移不碰审计端:审计端宕机(任何调用都抛)照常提交;待办原样继承;审计端只见转移自身的审计行,不见创建行', async () => {
    const w = world3({ phase: V1B });
    const k = new KeyedAudit();
    k.down = true;
    w.d.audit.appendKeyed = k.appendKeyed;
    const r0 = windowedPending(rec('proposed'), 256);
    w.store.put(r0);
    const r = await applyEvent(w.d, r0, E.gatesPassed());
    expect(r.kind).toBe('transitioned');
    // 提交后转移自己的审计行仍经带键端口落地(宕机 → effectsFailed,记录不受影响);截断本身不为创建行碰审计端
    expect(k.calls).toHaveLength(1);
    expect(k.calls[0]).toHaveLength(1);
    expect(k.calls[0]).not.toContain('c'.repeat(16));
    expect(r.kind === 'transitioned' ? r.effectsFailed : undefined).toBe('audit_down');
    const after = w.store.records.get(r0.id);
    expect(after?.transitions).toHaveLength(256);
    expect(after?.transitions_dropped).toBe(1);
    expect(after?.transitions.some((e) => e.idem_key === 'c'.repeat(16))).toBe(false);
    expect(after?.creation_audit_pending).toEqual({ at: CREATED_AT, idem_key: 'c'.repeat(16) });
  });

  it('先截断、后落审计:审计端恢复后结算 → 恰好一行、原 at、原键;待办清除;再结算无动作(不重复)', async () => {
    const w = world3({ phase: V1B });
    const k = new KeyedAudit();
    k.down = true;
    w.d.audit.appendKeyed = k.appendKeyed;
    const r0 = windowedPending(rec('proposed'), 256);
    w.store.put(r0);
    expect((await applyEvent(w.d, r0, E.gatesPassed())).kind).toBe('transitioned');
    // 窗口里已没有创建条目;此刻审计行唯一的来源是待办
    expect(creationAuditItems(w.store.records.get(r0.id) as PersonalLifecycleRecord)).toHaveLength(
      1,
    );
    k.down = false;
    const s1 = await settleCreationAudits({ store: w.store, audit: w.d.audit });
    expect(s1).toMatchObject({ settled: [r0.id], kept: [], halt: null, skipped: null });
    const row = k.rows.get(creationKey(r0.id));
    expect(row?.at).toBe(CREATED_AT);
    expect(row?.from).toBe(CREATION_FROM);
    expect([...k.rows.keys()].filter((x) => x === creationKey(r0.id))).toHaveLength(1);
    expect(w.store.records.get(r0.id)?.creation_audit_pending).toBeUndefined();
    expect('creation_audit_pending' in (w.store.records.get(r0.id) as object)).toBe(false);
    const s2 = await settleCreationAudits({ store: w.store, audit: w.d.audit });
    expect(s2.settled).toEqual([]);
    expect([...k.rows.keys()].filter((x) => x === creationKey(r0.id))).toHaveLength(1);
  });

  it('缺 appendKeyed 端口:截断照常提交(不回落无键 append);结算保留待办(port_missing),不中止', async () => {
    const w = world3({ phase: V1B });
    delete w.d.audit.appendKeyed;
    const appended: RsiAuditLine[] = [];
    w.d.audit.append = async (ls) => void appended.push(...ls);
    const r0 = windowedPending(rec('proposed'), 256);
    w.store.put(r0);
    expect((await applyEvent(w.d, r0, E.gatesPassed())).kind).toBe('transitioned');
    // 转移自己的审计行(proposed>shadow)走无键回落;创建行(from=none)一行都不能走无键口
    expect(appended).toHaveLength(1);
    expect(appended.some((l) => l.from === CREATION_FROM)).toBe(false);
    const s = await settleCreationAudits({ store: w.store, audit: w.d.audit });
    expect(s).toMatchObject({
      settled: [],
      kept: [{ id: r0.id, why: 'port_missing' }],
      halt: null,
    });
    expect(w.store.records.get(r0.id)?.creation_audit_pending).toBeDefined();
  });

  it('原「已知代价」消除:减影响事件(veto)在缩减入口(deferredKeyedEffects)上不再被截断挡住;结算得 deferred → 保留待办', async () => {
    const w = world3({ phase: V1B });
    w.d.audit = keyedAuditSink(deferredKeyedEffects);
    const r0 = windowedPending(rec('canary'), 256);
    w.store.put(r0);
    expect((await applyEvent(w.d, r0, E.veto())).kind).toBe('transitioned');
    expect(w.store.records.get(r0.id)?.lifecycle).not.toBe('canary');
    const s = await settleCreationAudits({ store: w.store, audit: w.d.audit });
    expect(s.kept).toEqual([{ id: r0.id, why: 'deferred' }]);
    expect(w.store.records.get(r0.id)?.creation_audit_pending).toBeDefined();
  });

  it('对照:创建条目仍在窗口内(255 条 + 1)→ 转移不为创建行触审计端,待办仍在', async () => {
    const w = world3({ phase: V1B });
    const k = new KeyedAudit();
    w.d.audit.appendKeyed = k.appendKeyed;
    const r0 = windowedPending(rec('proposed'), 255);
    w.store.put(r0);
    expect((await applyEvent(w.d, r0, E.gatesPassed())).kind).toBe('transitioned');
    // 只有转移自己的审计行;没有创建行
    expect(k.calls.flat()).toHaveLength(1);
    expect(k.calls.flat()).not.toContain('c'.repeat(16));
    expect(w.store.records.get(r0.id)?.transitions_dropped).toBe(0);
    expect(w.store.records.get(r0.id)?.creation_audit_pending).toBeDefined();
  });

  describe('三个故障点之后跨过截断边界:最终恰好一行、原 at、原键', () => {
    const POINTS = [
      'after_ref_update_before_working_put',
      'after_working_put',
      'ack_lost_before_clear',
    ] as const;
    for (const point of POINTS) {
      it(point, async () => {
        const w = world3({ phase: V1B });
        const k = new KeyedAudit();
        w.d.audit.appendKeyed = k.appendKeyed;
        propose(w);
        if (point === 'after_ref_update_before_working_put') {
          w.putFail.error = new Error('crash');
          k.down = true;
        }
        if (point === 'after_working_put') k.down = true;
        // 审计行已落地、清除提交没成(只让清除待办的那次提交失败)
        const clearFail =
          point === 'ack_lost_before_clear'
            ? failClearingCommit(w, { status: 'invalid', why: 'x', breaker: PERSONAL_REPO_INVALID })
            : null;
        const s = await runPersonalStep(w.d);
        expect(s.created).toHaveLength(1);
        w.putFail.error = null;
        const id = s.created[0] as string;
        if (clearFail !== null) {
          // 恢复前:是 P4 重放而不是 P3 补写——原键行已存在、待办仍在、清除提交确实失败(且仅一次)
          expect(
            k.rows.has(auditKeyOf(id, w.store.records.get(id)?.transitions[0]?.idem_key ?? '')),
          ).toBe(true);
          expect(w.store.records.get(id)?.creation_audit_pending).toBeDefined();
          expect(clearFail.failed()).toBe(1);
          expect(s.halted).toBe('repo_invalid');
        }
        const created = w.store.records.get(id) as PersonalLifecycleRecord;
        // 提交与待办是同一次提交:不论哪个故障点,记录里都带待办
        expect(created.creation_audit_pending).toEqual({
          at: created.transitions[0]?.at,
          idem_key: created.transitions[0]?.idem_key,
        });
        const at = created.transitions[0]?.at;
        const key = created.transitions[0]?.idem_key as string;
        // 模拟之后记录增长到 256 条窗口,下一次转移会截掉创建条目(审计端此刻仍可能宕机)
        const grown: PersonalLifecycleRecord = {
          ...created,
          lifecycle: 'proposed',
          transitions: [
            created.transitions[0] as PersonalLifecycleRecord['transitions'][number],
            ...Array.from({ length: 255 }, (_, i) => entry(i + 100)),
          ],
        };
        w.store.put(grown);
        w.store.commit = MemStore.prototype.commit.bind(w.store);
        const r = await applyEvent(w.d, grown, E.gatesPassed());
        expect(r.kind).toBe('transitioned');
        expect(w.store.records.get(id)?.transitions.some((e) => e.idem_key === key)).toBe(false);
        // 审计端恢复后结算:恰好一行、原 at、原键
        k.down = false;
        const callsBefore = k.calls.length;
        await settleCreationAudits({ store: w.store, audit: w.d.audit });
        // 恢复阶段确实发出了同键请求(而不是靠旧行凑数)
        expect(k.calls.slice(callsBefore).flat()).toContain(key);
        const mine = [...k.rows.entries()].filter(([kk]) => kk === auditKeyOf(id, key));
        expect(mine).toHaveLength(1);
        expect(mine[0]?.[1].at).toBe(at);
        expect(w.store.records.get(id)?.creation_audit_pending).toBeUndefined();
      });
    }
  });
});

describe('creation_requires_seal(第 4 条)', () => {
  it('放行的 claim + 不装 seal → 创建提交与创建审计都不被调用;claim 也不调;记 growthDenied{seal_missing}(回合级,不 halt)', async () => {
    const w = world3({ phase: V1B });
    delete w.d.seal;
    const k = new KeyedAudit();
    w.d.audit.appendKeyed = k.appendKeyed;
    propose(w);
    const r = await runPersonalStep(w.d);
    expect(r.growthDenied).toEqual([{ op: 'candidate_create', code: 'seal_missing' }]);
    expect(r.created).toEqual([]);
    expect(r.halted).toBeNull();
    expect(w.store.commits).toEqual([]);
    expect(w.store.records.size).toBe(0);
    expect(w.working.size).toBe(0);
    expect(k.calls).toEqual([]);
    expect(w.audits).toEqual([]);
    expect(w.growth.claims).toEqual([]);
    expect(w.growth.hookCalls).toBe(0);
  });

  it('对照:同一世界装上 seal → 创建成功(上一条的拒绝正是因为缺 seal,不是别的原因)', async () => {
    const w = world3({ phase: V1B });
    propose(w);
    const r = await runPersonalStep(w.d);
    expect(r.created).toHaveLength(1);
    expect(r.growthDenied).toEqual([]);
  });

  it('减影响入口保留无封存兼容:缺 seal 时 shadow 排队到期(减影响)照常推进', async () => {
    const w = world3({ phase: V1B });
    delete w.d.seal;
    const s = rec('shadow', { id: B, cluster_id: 'cl-b' });
    w.store.put(s);
    w.working.set(B, wcFor(s, '2026-10-11'));
    const r = await runPersonalStep(w.d);
    expect(r.halted).toBeNull();
    expect(w.store.records.get(B)?.lifecycle).toBe('expired');
  });
});

describe('denied_is_apply_result_branch(第 5 条)', () => {
  it('增效事件(gates_passed)提交前复核拒:只记 growthDenied,不 halt;被拒事件无转移 / 审计 / effect / 工作副本变化;后续减影响(排队到期)照跑', async () => {
    const w = world3({ phase: V1B });
    w.growth.hookDeny = 'taint_pending';
    const p = rec('proposed', { id: A, cluster_id: 'cl-a' });
    const wcA = wcFor(p);
    w.store.put(p);
    w.working.set(A, wcA);
    w.gateFacts.fn = async () => gateFactsNoBusy();
    const s = rec('shadow', { id: B, cluster_id: 'cl-b' });
    w.store.put(s);
    w.working.set(B, wcFor(s, '2026-10-11'));
    const r = await runPersonalStep(w.d);
    expect(r.halted).toBeNull();
    expect(r.growthDenied).toEqual([{ op: 'candidate_create', code: 'taint_pending' }]);
    expect(w.store.records.get(A)?.lifecycle).toBe('proposed');
    expect(w.working.get(A)).toEqual(wcA);
    expect(w.store.records.get(B)?.lifecycle).toBe('expired');
    // 被拒事件没有审计 / effect(B 的到期是另一件事,只核对 A)
    expect(w.audits.filter((a) => a.id === A)).toEqual([]);
    expect(w.effects.filter((e) => JSON.stringify(e).includes(A))).toEqual([]);
  });

  it('减影响事件的提交返回 denied(底座违约)→ halted=commit_failed(既有的完整性失败类),不记 growthDenied;事件零落地', async () => {
    const w = world3({ phase: V1B });
    const s = rec('shadow', { id: B, cluster_id: 'cl-b' });
    w.store.put(s);
    w.working.set(B, wcFor(s, '2026-10-11'));
    w.store.failCommit = { status: 'denied', code: 'rogue' };
    const r = await runPersonalStep(w.d);
    expect(r.halted).toBe('commit_failed');
    expect(r.growthDenied).toEqual([]);
    expect(w.store.records.get(B)?.lifecycle).toBe('shadow');
    expect(w.audits).toEqual([]);
    expect(w.effects).toEqual([]);
    expect(w.working.get(B)?.shadow.queued_since).toBe('2026-10-11');
  });

  it('ApplyResult 里 denied 与 halt 是两个分支:applyEvent 的拒绝不是 halt(StepHalt 不含 growth_denied)', async () => {
    const w = world3({ phase: V1B });
    delete w.d.growth;
    const p = rec('proposed');
    w.store.put(p);
    const r = await applyEvent(w.d, p, E.gatesPassed());
    expect(r).toEqual({ kind: 'denied', why: 'unwired' });
    expect(r.kind).not.toBe('halt');
  });

  it('回滚路径:记录推进被 denied(底座违约)→ incomplete{retryable, record_denied:*};记录不动,不落入「推进成功」的正常路径', async () => {
    const w = world7();
    w.store.failCommit = { status: 'denied', code: 'rogue' };
    const r = await startRollback(w.d, harmReq());
    expect(r).toMatchObject({ status: 'incomplete', cause: 'retryable' });
    expect(JSON.stringify(r)).toContain('record_denied:rogue');
    expect(recordOf(w).lifecycle).toBe('canary');
    // 修复要保护的副作用:记录没推进 → 不得删仓库文件(`repo.remove` 未被调用,目标文件仍在)
    expect(w.calls).not.toContain('repo.remove');
    expect(w.repoFiles.size).toBe(1);
  });

  it('veto(减影响)遇到 denied → 退 3 internal(fail-closed),不当成成功;记录不动', async () => {
    const w7 = world7({ record: rec('shadow') });
    const fx = makeFx(w7);
    w7.store.failCommit = { status: 'denied', code: 'rogue' };
    const r = await runWrite('veto', [ID7], fx);
    expect(r.code).toBe(3);
    expect(r.err).toContain('RSI_FAIL_CLOSED reason=internal');
    expect(w7.store.records.get(ID7)?.lifecycle).toBe('shadow');
  });
});
