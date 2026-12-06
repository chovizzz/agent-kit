/**
 * AUD / W0-32:创建审计的独立待办(`creation_audit_pending`)。
 *  - schema:可选键、`strictObject`、与窗口头部创建条目不一致 = 记录非法(`pending_head_mismatch_rejected`);清除 = 删键,不写 null;
 *  - `creationAuditItems`:待办优先(条目被挤出窗口后它是唯一来源)、窗口头部兜底、两者同在只出一项(`items_pending_*`);
 *  - `settleCreationAudits`:审计侧失败保留待办、提交侧失败中止、丢锁两种原样上抛、写回基于新鲜读、无钩子(`settle_*`);
 *  - `runPersonalStep` ④a:创建后同步结算、往轮遗留下一步补(`step_settle_*`);
 *  - B1b 对账源:待办条目(窗口外)仍被派生 / 列入(`reconcile_pending_*`)。
 * 截断转移本身不再触审计端:见 `accept-r1.test.ts` 的 `creation_audit_pending_survives_truncation`。
 */
import { describe, expect, it } from 'vitest';
import {
  PersonalLifecycleRecordSchema,
  type PersonalLifecycleRecord,
  type RsiAuditLine,
} from '../../../src/contracts/rsi-personal.js';
import { canonicalJson } from '../../../src/io/canonical-json.js';
import { RsiLockError } from '../../../src/rsi/lock-error.js';
import { newRecord, CREATION_FROM } from '../../../src/rsi/personal/candidate-record.js';
import { runPersonalStep } from '../../../src/rsi/personal/candidate-step.js';
import { PERSONAL_LOCK_LOST_CODE } from '../../../src/rsi/personal/commit-reasons.js';
import { PERSONAL_REPO_INVALID } from '../../../src/rsi/personal/commit.js';
import {
  creationAuditItems,
  recoverCreationAudits,
} from '../../../src/rsi/personal/creation-audit.js';
import { settleCreationAudits } from '../../../src/rsi/personal/creation-audit-settle.js';
import { legacyKeyedEffects } from '../../../src/rsi/personal/effects-adapter.js';
import { newLayerRecorder } from '../../../src/rsi/personal/effects-layers.js';
import { auditKeyOf, keyedAuditSink } from '../../../src/rsi/personal/effects-recover.js';
import type { AuditSink } from '../../../src/rsi/personal/candidate-ports.js';
import type { KeyedEffectResult } from '../../../src/rsi/personal/rollback-ports.js';
import { PersonalLockLost } from '../../../src/rsi/personal/stage/errors.js';
import { createReconcileSource } from '../../../src/rsi/store/reconcile-source.js';
import { entry } from '../personal/transition-fixture.js';
import { makeCWorld, seedAudit } from '../store/b1b-fixture.js';
import { FILES, hex16, trow, type FsKind } from '../store/store-fixture.js';
import { draftOf, gateFactsNoBusy, MemStore, staged, world3 } from '../personal/w3-fixture.js';

const V1B = 2;
const AT = '2026-11-10T12:34:56.000Z';
const KEY = 'c'.repeat(16);

/** 创建记录(带待办)与「待办已清除」的同一条记录 */
const fresh = (id?: string): PersonalLifecycleRecord => {
  const r = newRecord(draftOf(), AT, false);
  return id === undefined ? r : { ...r, id };
};
const cleared = (r: PersonalLifecycleRecord): PersonalLifecycleRecord => {
  const c = structuredClone(r);
  delete c.creation_audit_pending;
  return c;
};
/** 窗口头部不再是创建条目(被挤出),待办还在 */
const truncated = (r: PersonalLifecycleRecord): PersonalLifecycleRecord => ({
  ...r,
  transitions: [entry(7)],
  transitions_dropped: 1,
});

/** 带键幂等的内存审计(同键只生效一次),可按 id 注入故障 */
class Audit {
  rows = new Map<string, RsiAuditLine>();
  calls: string[] = [];
  mode: 'ok' | 'throw' | 'deferred' | 'sealed' | 'rsi_lost' | 'personal_lost' = 'ok';
  failIds = new Set<string>();
  appendKeyed = async (
    items: readonly { line: RsiAuditLine; idem_key?: string }[],
  ): Promise<void | 'deferred'> => {
    this.calls.push(...items.map((i) => auditKeyOf(i.line.id, i.idem_key ?? '')));
    const id = items[0]?.line.id ?? '';
    if (this.failIds.has(id) || this.mode === 'throw') throw new Error('audit_down');
    if (this.mode === 'deferred') return 'deferred';
    if (this.mode === 'sealed') {
      throw Object.assign(new Error('sealed'), {
        name: 'AuditSealedError',
        code: 'sealed_interval',
      });
    }
    if (this.mode === 'rsi_lost') throw new RsiLockError('lock_lost');
    if (this.mode === 'personal_lost') throw new PersonalLockLost();
    for (const it of items) {
      const key = auditKeyOf(it.line.id, it.idem_key ?? '');
      if (!this.rows.has(key)) this.rows.set(key, it.line);
    }
  };
}

describe('schema:creation_audit_pending 只增不改', () => {
  it('可选键:缺失合法(与本字段出现之前的记录逐字节相同);存在且与头部创建条目全等合法', () => {
    const r = fresh();
    expect(PersonalLifecycleRecordSchema.safeParse(r).success).toBe(true);
    expect(PersonalLifecycleRecordSchema.safeParse(cleared(r)).success).toBe(true);
    expect('creation_audit_pending' in cleared(r)).toBe(false);
    expect(canonicalJson(cleared(r))).not.toContain('creation_audit_pending');
    expect(canonicalJson(r)).toContain('creation_audit_pending');
  });

  it('strictObject 与字段校验:多余键 / 坏键 / 坏时间 / null 一律拒', () => {
    const r = fresh();
    const p = r.creation_audit_pending as NonNullable<typeof r.creation_audit_pending>;
    const bad = (x: unknown): boolean =>
      PersonalLifecycleRecordSchema.safeParse({ ...r, creation_audit_pending: x }).success;
    expect(bad(p)).toBe(true);
    expect(bad({ ...p, extra: 1 })).toBe(false);
    expect(bad({ ...p, idem_key: 'xyz' })).toBe(false);
    expect(bad({ ...p, at: 'yesterday' })).toBe(false);
    expect(bad({ at: p.at })).toBe(false);
    expect(bad(null)).toBe(false);
  });

  it('pending_head_mismatch_rejected:待办与窗口头部创建条目的 at / idem_key 任一不同 → 记录非法(不静默二选一)', () => {
    const r = fresh();
    const p = r.creation_audit_pending as NonNullable<typeof r.creation_audit_pending>;
    const withP = (x: typeof p): boolean =>
      PersonalLifecycleRecordSchema.safeParse({ ...r, creation_audit_pending: x }).success;
    expect(withP({ ...p, at: '2026-11-10T12:34:57.000Z' })).toBe(false);
    expect(withP({ ...p, idem_key: KEY })).toBe(false);
    // 头部已不是创建条目(被挤出窗口):待办是唯一来源,不与任何条目比较
    expect(
      PersonalLifecycleRecordSchema.safeParse({
        ...truncated(r),
        creation_audit_pending: { at: AT, idem_key: KEY },
      }).success,
    ).toBe(true);
  });

  it('pending_key_clash_rejected:待办 idem_key 与窗口内非创建转移的键相同 → 记录非法;不同键 → 合法(对照)', () => {
    const r = fresh();
    const p = r.creation_audit_pending as NonNullable<typeof r.creation_audit_pending>;
    const other = entry(7);
    const ok = (idem_key: string): boolean =>
      PersonalLifecycleRecordSchema.safeParse({
        ...r,
        transitions: [...r.transitions, { ...other, idem_key }],
      }).success;
    expect(ok(p.idem_key)).toBe(false);
    expect(ok(p.idem_key === KEY ? 'd'.repeat(16) : KEY)).toBe(true);
    // 头部被挤出窗口时同样拒(待办是唯一来源,键仍不得与窗口内转移相撞)
    const tr = truncated(r);
    const t0 = tr.transitions[0] as NonNullable<(typeof tr.transitions)[0]>;
    expect(
      PersonalLifecycleRecordSchema.safeParse({
        ...tr,
        transitions: [{ ...t0, idem_key: p.idem_key }],
      }).success,
    ).toBe(false);
  });

  it('newRecord:创建记录带待办 = 创建条目的 at 与 idem_key(同一次提交的同一个事实)', () => {
    const r = fresh();
    expect(r.creation_audit_pending).toEqual({
      at: r.transitions[0]?.at,
      idem_key: r.transitions[0]?.idem_key,
    });
    expect(r.transitions[0]?.at).toBe(AT);
  });
});

describe('creationAuditItems:待办与窗口头部两个来源', () => {
  it('items_pending_only:条目被挤出窗口后,待办是唯一来源(原 at、原键、from=none)', () => {
    const r = truncated(fresh());
    const items = creationAuditItems(r);
    expect(items).toHaveLength(1);
    expect(items[0]?.key).toBe(auditKeyOf(r.id, r.creation_audit_pending?.idem_key ?? ''));
    expect(items[0]?.line.at).toBe(AT);
    expect(items[0]?.line.from).toBe(CREATION_FROM);
  });

  it('items_head_only:待办已清除、条目仍在窗口头部 → 照旧派生(对账源仍可用)', () => {
    const r = cleared(fresh());
    expect(creationAuditItems(r)).toHaveLength(1);
    expect(creationAuditItems(truncated(cleared(fresh())))).toEqual([]);
  });

  it('items_no_duplicate:待办与头部条目同在 → 只一项,行与「只有头部」逐字节相同', () => {
    const both = creationAuditItems(fresh());
    expect(both).toHaveLength(1);
    expect(both).toEqual(creationAuditItems(cleared(fresh())));
  });
});

describe('settleCreationAudits', () => {
  function worldWith(...recs: PersonalLifecycleRecord[]): { store: MemStore; audit: Audit } {
    const store = new MemStore();
    for (const r of recs) store.put(r);
    return { store, audit: new Audit() };
  }
  const run = (w: { store: MemStore; audit: Audit }) =>
    settleCreationAudits({ store: w.store, audit: w.audit });

  it('settle_lands_then_clears:先落审计行(原 at、原键),再删键提交;提交 = 单文件 upsert、无钩子、无 deletes;内容 = 去掉待办的同一记录', async () => {
    const r = truncated(fresh());
    const w = worldWith(r);
    const out = await run(w);
    expect(out).toEqual({ settled: [r.id], kept: [], halt: null, skipped: null });
    expect(w.audit.rows.get(auditKeyOf(r.id, r.creation_audit_pending?.idem_key ?? ''))?.at).toBe(
      AT,
    );
    expect(w.store.commits).toHaveLength(1);
    const spec = w.store.commits[0];
    expect(spec?.kind).toBe('transition');
    expect(spec?.beforeRefUpdate).toBeUndefined();
    expect(spec?.deletes).toBeUndefined();
    expect(spec?.upserts.map((u) => u.path)).toEqual([`lifecycle/${r.id}.json`]);
    expect(spec?.upserts[0]?.content).toBe(canonicalJson(cleared(r)));
  });

  it('settle_idempotent:再结算一次:没有待办 → 零审计调用、零提交;崩溃在「审计已落、清除前」重做:同键 → 仍恰好一行', async () => {
    const r = fresh();
    const w = worldWith(r);
    await run(w);
    const calls = w.audit.calls.length;
    const commits = w.store.commits.length;
    expect((await run(w)).settled).toEqual([]);
    expect([w.audit.calls.length, w.store.commits.length]).toEqual([calls, commits]);
    // 崩溃重做:恢复成「待办仍在、审计行已在」
    w.store.put(r);
    expect((await run(w)).settled).toEqual([r.id]);
    expect(w.audit.rows.size).toBe(1);
  });

  it('settle_ignores_records_without_pending:没有待办的记录零动作', async () => {
    const w = worldWith(cleared(fresh()));
    expect(await run(w)).toEqual({ settled: [], kept: [], halt: null, skipped: null });
    expect(w.audit.calls).toEqual([]);
    expect(w.store.commits).toEqual([]);
  });

  it('settle_deferred_keeps_pending:appendKeyed 返回 deferred = 行没落地 → 保留待办,不提交', async () => {
    const r = fresh();
    const w = worldWith(r);
    w.audit.mode = 'deferred';
    const out = await run(w);
    expect(out.kept).toEqual([{ id: r.id, why: 'deferred' }]);
    expect(out.halt).toBeNull();
    expect(w.store.commits).toEqual([]);
    expect(w.store.records.get(r.id)?.creation_audit_pending).toBeDefined();
  });

  it('settle_port_missing_keeps_pending:缺 appendKeyed → 保留待办,不回落无键 append', async () => {
    const r = fresh();
    const store = new MemStore();
    store.put(r);
    const out = await settleCreationAudits({ store, audit: {} });
    expect(out.kept).toEqual([{ id: r.id, why: 'port_missing' }]);
    expect(store.commits).toEqual([]);
  });

  it('settle_one_failure_does_not_block_rest:一个候选落地失败只保留它的待办,其余照常结算', async () => {
    const a = { ...fresh(), id: 'ra_aaaaaaaaaaaa' };
    const b = { ...fresh(), id: 'ra_bbbbbbbbbbbb' };
    const w = worldWith(a, b);
    w.audit.failIds.add(a.id);
    const out = await run(w);
    expect(out.kept).toEqual([{ id: a.id, why: 'audit_down' }]);
    expect(out.settled).toEqual([b.id]);
    expect(w.store.records.get(a.id)?.creation_audit_pending).toBeDefined();
    expect(w.store.records.get(b.id)?.creation_audit_pending).toBeUndefined();
  });

  // 旧 → 新:旧断言「假件抛 sealed_interval → settled=[id]、待办已删」;新断言「kept(why sealed_interval)、待办仍在、零提交」。
  // 依据:真实端口里 sealed_interval 来自 entry-stamp 区域取时校验 utcDay(at) ≤ W 的拒绝,只说明日期已封存、拒绝写入,不证明该行已被压缩收录;删键会丢掉唯一来源。
  it('settle_sealed_interval_keeps_pending:创建日已封存(sealed_interval)只是「拒绝写入」,不证明已收录 → 保留待办(kept、why sealed_interval)、零提交、待办原样', async () => {
    const r = truncated(fresh());
    const w = worldWith(r);
    w.audit.mode = 'sealed';
    const out = await run(w);
    expect(out).toEqual({
      settled: [],
      kept: [{ id: r.id, why: 'sealed_interval' }],
      halt: null,
      skipped: null,
    });
    expect(w.store.commits).toEqual([]);
    expect(w.store.records.get(r.id)?.creation_audit_pending).toEqual(r.creation_audit_pending);
  });

  it('settle_lock_lost_propagates / settle_personal_lock_lost_propagates:两种丢锁原样上抛,不吞成 kept;零提交', async () => {
    const r = fresh();
    const w = worldWith(r);
    w.audit.mode = 'rsi_lost';
    await expect(run(w)).rejects.toBeInstanceOf(RsiLockError);
    w.audit.mode = 'personal_lost';
    await expect(run(w)).rejects.toBeInstanceOf(PersonalLockLost);
    expect(w.store.commits).toEqual([]);
    expect(new PersonalLockLost().code).toBe(PERSONAL_LOCK_LOST_CODE);
  });

  it('settle_commit_side_halts:读 / 提交返回 absent / deferred / invalid / cas_failed → halt(映射同创建提交);待办保留', async () => {
    const cases: [unknown, string][] = [
      [{ status: 'absent' }, 'repo_absent'],
      [{ status: 'deferred', reason: 'personal_repo_diverged', why: 'x' }, 'repo_deferred'],
      [{ status: 'invalid', why: 'x', breaker: PERSONAL_REPO_INVALID }, 'repo_invalid'],
      [{ status: 'cas_failed', expected: 'a', actual: 'b' }, 'commit_failed'],
    ];
    for (const [result, halt] of cases) {
      const r = fresh();
      const w = worldWith(r);
      w.store.failCommit = result as never;
      const out = await run(w);
      expect(out.halt, halt).toBe(halt);
      expect(out.settled).toEqual([]);
      expect(w.store.records.get(r.id)?.creation_audit_pending).toBeDefined();
    }
    const r = fresh();
    const w = worldWith(r);
    w.store.readFaults.push('deferred');
    expect((await run(w)).halt).toBe('repo_deferred');
  });

  it('settle_uses_fresh_read_not_snapshot:写回基于 store.read 的新鲜记录(列表之后记录变了:新状态不被快照覆盖);待办已被别处清除 → settled 且不提交;待办被换 → 保留', async () => {
    const r = fresh();
    const w = worldWith(r);
    const moved = { ...cleared(r), lifecycle: 'shadow' as const };
    w.store.readOverride.set(r.id, { ...moved, creation_audit_pending: r.creation_audit_pending });
    // 新鲜记录已变到 shadow、待办还在:写回内容 = 新鲜记录去键(不是列表快照)
    const out = await run(w);
    expect(out.settled).toEqual([r.id]);
    expect(JSON.parse(w.store.commits[0]?.upserts[0]?.content ?? '{}').lifecycle).toBe('shadow');

    const r2 = fresh();
    const w2 = worldWith(r2);
    w2.store.readOverride.set(r2.id, cleared(r2));
    expect((await run(w2)).settled).toEqual([r2.id]);
    expect(w2.store.commits).toEqual([]);

    const r3 = fresh();
    const w3 = worldWith(r3);
    // 新鲜记录里的待办已不是读列表时的那一个(条目已被挤出窗口,待办是另一个键)
    w3.store.readOverride.set(r3.id, {
      ...truncated(r3),
      creation_audit_pending: { at: AT, idem_key: KEY },
    });
    const o3 = await run(w3);
    expect(o3.kept).toEqual([{ id: r3.id, why: 'pending_changed' }]);
    expect(w3.store.commits).toEqual([]);
  });

  it('settle_record_missing_keeps_pending:列表里有、新鲜读时已不在(missing)→ 保留待办(record_missing),不中止、不提交', async () => {
    const r = fresh();
    const w = worldWith(r);
    w.store.read = async () => ({ kind: 'missing', head: 'f'.repeat(40) });
    const out = await run(w);
    expect(out).toMatchObject({
      settled: [],
      kept: [{ id: r.id, why: 'record_missing' }],
      halt: null,
    });
    expect(w.store.commits).toEqual([]);
  });

  it('settle_read_failure_halts:首次读权威副本不是 ok(absent / deferred / invalid)→ halt=repo_*,零审计调用、零提交(不当成「没有待办」)', async () => {
    // 旧(skipped,halt=null)→ 新(halt=repo_*,skipped 仍记原因):W0-32 第 4 条「读不出权威副本 = 完整性不明 → 中止」;
    // 旧行为下调用方不看 skipped,随后的 reload 一旦恢复 ok,本轮就在没结算的情况下继续(验收评审中 1)
    for (const kind of ['absent', 'deferred', 'invalid'] as const) {
      const w = worldWith(fresh());
      w.store.mode = kind;
      expect(await run(w), kind).toEqual({
        settled: [],
        kept: [],
        halt: `repo_${kind}`,
        skipped: kind,
      });
      expect(w.audit.calls, kind).toEqual([]);
      expect(w.store.commits, kind).toEqual([]);
    }
  });

  it('recoverCreationAudits 仍可用:条目已被挤出窗口、待办仍在 → 以待办的 at 补(同一键空间)', async () => {
    const r = truncated(fresh());
    const landed = new Map<string, number>();
    const out = await recoverCreationAudits({
      store: { readAll: async () => ({ kind: 'ok', head: 'h', value: [r] }) },
      sink: {
        applyOnce: async (key): Promise<KeyedEffectResult> => {
          landed.set(key, (landed.get(key) ?? 0) + 1);
          return 'applied';
        },
      },
    });
    expect(out.applied).toEqual([r.id]);
    expect([...landed.keys()]).toEqual([
      auditKeyOf(r.id, r.creation_audit_pending?.idem_key ?? ''),
    ]);
  });
});

describe('runPersonalStep ④a:待办结算', () => {
  const propose = (w: ReturnType<typeof world3>): void => {
    w.stagedList = [staged()];
    w.gateFacts.fn = async () => gateFactsNoBusy();
  };

  it('step_settle_clears_after_creation:创建 → 带待办提交,审计落地,同一步清除;稳态记录不带待办;审计恰好一行', async () => {
    const w = world3({ phase: V1B });
    const k = new Audit();
    w.d.audit.appendKeyed = k.appendKeyed;
    propose(w);
    const s = await runPersonalStep(w.d);
    expect(s.created).toHaveLength(1);
    const id = s.created[0] as string;
    // 第一次提交 = 创建(带待办);第二次 = 清除
    expect(w.store.commits.length).toBeGreaterThanOrEqual(2);
    const first = JSON.parse(
      w.store.commits[0]?.upserts.find((u) => u.path === `lifecycle/${id}.json`)?.content ?? '{}',
    );
    expect(first.creation_audit_pending).toBeDefined();
    expect(w.store.records.get(id)?.creation_audit_pending).toBeUndefined();
    // 创建行恰好一行(即时落地 + 结算同键幂等);另有本步 proposed>shadow 转移自己的一行
    expect(
      [...k.rows.values()].filter((l) => l.id === id && l.from === CREATION_FROM),
    ).toHaveLength(1);
    expect(k.rows.size).toBe(2);
    expect(s.halted).toBeNull();
  });

  it('step_settle_carries_over:审计端宕机 → 创建照常、待办保留;下一步(审计恢复)补写并清除,原 at;往轮遗留的失败记入 effectsFailed', async () => {
    const w = world3({ phase: V1B });
    const k = new Audit();
    k.mode = 'throw';
    w.d.audit.appendKeyed = k.appendKeyed;
    propose(w);
    const s1 = await runPersonalStep(w.d);
    const id = s1.created[0] as string;
    expect(w.store.records.get(id)?.creation_audit_pending).toBeDefined();
    const at = w.store.records.get(id)?.creation_audit_pending?.at;
    // 下一步:审计仍宕机 → 往轮遗留的待办失败要记(本轮新建的已在创建处记过)
    w.stagedList = [];
    const s2 = await runPersonalStep(w.d);
    expect(s2.created).toEqual([]);
    expect(s2.effectsFailed).toContain(`${id}:creation_audit_audit_down`);
    expect(w.store.records.get(id)?.creation_audit_pending).toBeDefined();
    // 恢复
    k.mode = 'ok';
    const s3 = await runPersonalStep(w.d);
    expect(s3.halted).toBeNull();
    expect(w.store.records.get(id)?.creation_audit_pending).toBeUndefined();
    const rows = [...k.rows.values()].filter((l) => l.id === id && l.from === CREATION_FROM);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.at).toBe(at);
  });

  it('step_settle_commit_failure_halts:清除提交失败(invalid)→ 本步 halted=repo_invalid;待办保留,下一步重试', async () => {
    const w = world3({ phase: V1B });
    const k = new Audit();
    w.d.audit.appendKeyed = k.appendKeyed;
    propose(w);
    const orig = w.store.commit.bind(w.store);
    // 只让「清除待办」那一次提交失败:内容里已无待办键、而权威副本里该记录仍带待办。
    // (不能按提交次数失败:创建之后同步内的 proposed>shadow 转移提交会先撞上,halted 在到达结算前就已是 repo_invalid,变异点根本没走到)
    let failed = 0;
    w.store.commit = async (spec) => {
      const clears = spec.upserts.some((u) => {
        const m = /^lifecycle\/(.+)\.json$/.exec(u.path);
        const id = m?.[1];
        return (
          id !== undefined &&
          !u.content.includes('creation_audit_pending') &&
          w.store.records.get(id)?.creation_audit_pending !== undefined
        );
      });
      if (!clears) return orig(spec);
      failed++;
      return { status: 'invalid', why: 'x', breaker: PERSONAL_REPO_INVALID };
    };
    const s = await runPersonalStep(w.d);
    expect(failed).toBe(1);
    expect(s.created).toHaveLength(1);
    expect(s.halted).toBe('repo_invalid');
    const id = s.created[0] as string;
    expect(w.store.records.get(id)?.creation_audit_pending).toBeDefined();
    w.store.commit = orig;
    w.stagedList = [];
    const s2 = await runPersonalStep(w.d);
    expect(s2.halted).toBeNull();
    expect(w.store.records.get(id)?.creation_audit_pending).toBeUndefined();
  });

  it('step_settle_read_failure_then_ok_still_halts:结算的权威列表读失败、下一次读(reload)成功 → 本步仍 halted=repo_*(没结算就不能继续);待办保留,下一步重试', async () => {
    for (const kind of ['absent', 'deferred', 'invalid'] as const) {
      const w = world3({ phase: V1B });
      const k = new Audit();
      w.d.audit.appendKeyed = k.appendKeyed;
      propose(w);
      const orig = w.store.readAll.bind(w.store);
      // 只让「创建提交且即时落地之后」的第一次 readAll(创建循环到 ④a 之间没有别的读 = 结算那次)失败;其余读(含结算后的 reload)都成功
      let failed = 0;
      w.store.readAll = async () => {
        if (w.store.commits.length < 1 || k.calls.length < 1 || failed > 0) return orig();
        failed++;
        w.store.mode = kind;
        try {
          return await orig();
        } finally {
          w.store.mode = 'ok';
        }
      };
      const s = await runPersonalStep(w.d);
      expect(failed, kind).toBe(1);
      expect(s.created, kind).toHaveLength(1);
      expect(s.halted, kind).toBe(`repo_${kind}`);
      // 与入口 / reload 的读失败同一信号:invalid → 断路器 personal_repo_invalid
      expect(s.breaker, kind).toBe(kind === 'invalid' ? 'personal_repo_invalid' : null);
      const id = s.created[0] as string;
      expect(w.store.records.get(id)?.creation_audit_pending, kind).toBeDefined();
      w.store.readAll = orig;
      w.stagedList = [];
      const s2 = await runPersonalStep(w.d);
      expect(s2.halted, kind).toBeNull();
      expect(w.store.records.get(id)?.creation_audit_pending, kind).toBeUndefined();
    }
  });

  it('step_settle_lock_lost:往轮遗留待办的结算中 rsi 丢锁 → halted=lock_lost;个人锁丢失原样上抛', async () => {
    const w = world3({ phase: V1B });
    const k = new Audit();
    w.d.audit.appendKeyed = k.appendKeyed;
    w.store.put(truncated(fresh()));
    k.mode = 'rsi_lost';
    expect((await runPersonalStep(w.d)).halted).toBe('lock_lost');
    k.mode = 'personal_lost';
    await expect(runPersonalStep(w.d)).rejects.toBeInstanceOf(PersonalLockLost);
  });
});

describe.each(['mem', 'real'] as const)(
  'settle × 真实压缩(W0-32 封存后删键的前提;真实 Compactor + 真实带键存储,%s)',
  (kind: FsKind) => {
    const W = '2026-10-31';
    const RECENT_ROW = trow(hex16(9), '2026-11-10T08:00:00.000Z');
    /** 创建行尚未落地(只有待办)、创建条目已被挤出窗口、创建日 ≤ W 的记录 */
    const mkRec = (): PersonalLifecycleRecord =>
      truncated(newRecord(draftOf(), '2026-10-01T08:00:00.000Z', false));

    it('compaction_absorbs_pending_then_settle_clears:压缩越过创建日 → 收录了原键原时间的创建行(derived_missing 含它、replay 逐字段相等 = compacted);之后结算经真实带键存储删键;审计文件里没有这一行(只在压缩汇总里计一次)', async () => {
      const r = mkRec();
      const key = r.creation_audit_pending?.idem_key as string;
      const cw = await makeCWorld(kind, { records: [r] });
      await seedAudit(cw, [RECENT_ROW]);
      const res = await cw.compactor.compact({ through: W });
      // 派生行 = 窗口里占位条目 + 窗口外的待办条目:两项都被压缩收录(没有待办就只有 1)
      expect(res).toMatchObject({ kind: 'advanced', counted: { deleted: 0, derived_missing: 2 } });
      // 读回持久化的压缩汇总(不只看返回值):创建日所在月的 derived_missing 含它
      const persisted = JSON.parse((await cw.bytes(FILES.compaction))?.toString('utf8') ?? '{}');
      expect(persisted.months['2026-10']).toMatchObject({ deleted: 0, derived_missing: 2 });
      const [item] = creationAuditItems(r);
      const row = { ...(item?.line as RsiAuditLine), idem_key: key };
      expect(row.at).toBe('2026-10-01T08:00:00.000Z');
      expect(row.from).toBe(CREATION_FROM);
      expect(
        await cw.s.appender.appendKeyed([row], {
          kind: 'replay',
          source: { kind: 'entry', ref: `${r.id}:${key}` },
        }),
      ).toEqual(['compacted']);
      const auditBefore = (await cw.bytes(FILES.audit))?.toString('utf8') ?? '';
      expect(auditBefore).not.toContain(key);

      // 权威副本(结算读的那份)里该记录仍带待办;审计出口 = 生产同款:keyedAuditSink ∘ legacyKeyedEffects ∘ 真实存储的 sink
      const w3 = world3({ phase: V1B });
      w3.store.put(r);
      const audit = keyedAuditSink(
        legacyKeyedEffects({ sink: cw.s.sink, store: w3.store, recorder: newLayerRecorder() }),
      );
      const out = await settleCreationAudits({ store: w3.store, audit });
      expect(out).toMatchObject({ settled: [r.id], kept: [], halt: null, skipped: null });
      expect(w3.store.records.get(r.id)?.creation_audit_pending).toBeUndefined();
      expect(w3.store.commits).toHaveLength(1);
      // 审计行恰好一份:在压缩汇总里(derived_missing),不在文件里;结算没有往文件追加任何字节
      expect((await cw.bytes(FILES.audit))?.toString('utf8') ?? '').toBe(auditBefore);
    });

    it('sealed_first_then_compacted_clears:压缩已收录该行;封存后首次结算得 sealed_interval(假拒绝包在真实审计出口外)→ 保留待办、零提交;随后 replay 得 compacted → 清除;审计文件无该行(只在压缩汇总里计一次)', async () => {
      const r = mkRec();
      const cw = await makeCWorld(kind, { records: [r] });
      await seedAudit(cw, [RECENT_ROW]);
      await cw.compactor.compact({ through: W });
      const auditBefore = (await cw.bytes(FILES.audit))?.toString('utf8') ?? '';
      const w3 = world3({ phase: V1B });
      w3.store.put(r);
      const real = keyedAuditSink(
        legacyKeyedEffects({ sink: cw.s.sink, store: w3.store, recorder: newLayerRecorder() }),
      );
      let sealedOnce = true;
      const audit: Pick<AuditSink, 'appendKeyed'> = {
        appendKeyed: async (items) => {
          if (sealedOnce) {
            sealedOnce = false;
            throw Object.assign(new Error('sealed'), {
              name: 'AuditSealedError',
              code: 'sealed_interval',
            });
          }
          return real.appendKeyed?.(items);
        },
      };
      const first = await settleCreationAudits({ store: w3.store, audit });
      expect(first).toMatchObject({
        settled: [],
        kept: [{ id: r.id, why: 'sealed_interval' }],
        halt: null,
      });
      expect(w3.store.commits).toEqual([]);
      expect(w3.store.records.get(r.id)?.creation_audit_pending).toBeDefined();
      const second = await settleCreationAudits({ store: w3.store, audit });
      expect(second).toMatchObject({ settled: [r.id], kept: [], halt: null });
      expect(w3.store.records.get(r.id)?.creation_audit_pending).toBeUndefined();
      expect(w3.store.commits).toHaveLength(1);
      expect((await cw.bytes(FILES.audit))?.toString('utf8') ?? '').toBe(auditBefore);
    });

    it('compaction_without_pending_source_keeps_pending:对照:压缩时对账源没有这条待办(同一世界、同一日期)→ 创建行没被收录(derived_missing=1)、replay = sealed_unknown_event;结算 = 保留待办,不删键、不提交', async () => {
      const r = mkRec();
      const key = r.creation_audit_pending?.idem_key as string;
      // 对账源看到的是「没有待办」的同一条记录;权威副本(结算读的)仍带待办
      const cw = await makeCWorld(kind, { records: [cleared(r)] });
      await seedAudit(cw, [RECENT_ROW]);
      const res = await cw.compactor.compact({ through: W });
      expect(res).toMatchObject({ kind: 'advanced', counted: { deleted: 0, derived_missing: 1 } });
      const persisted = JSON.parse((await cw.bytes(FILES.compaction))?.toString('utf8') ?? '{}');
      expect(persisted.months['2026-10']).toMatchObject({ deleted: 0, derived_missing: 1 });
      const w3 = world3({ phase: V1B });
      w3.store.put(r);
      const audit = keyedAuditSink(
        legacyKeyedEffects({ sink: cw.s.sink, store: w3.store, recorder: newLayerRecorder() }),
      );
      // 前提:真实存储对这一行给的是 sealed_unknown_event(不是 sealed_interval / compacted)
      const items = creationAuditItems(r).map((i) => ({ line: i.line, idem_key: i.idem_key }));
      await expect(audit.appendKeyed?.(items)).rejects.toMatchObject({
        code: 'sealed_unknown_event',
      });
      const out = await settleCreationAudits({ store: w3.store, audit });
      expect(out.settled).toEqual([]);
      expect(out.kept.map((k) => k.id)).toEqual([r.id]);
      expect(out.halt).toBeNull();
      expect(w3.store.commits).toEqual([]);
      expect(w3.store.records.get(r.id)?.creation_audit_pending).toEqual({
        at: '2026-10-01T08:00:00.000Z',
        idem_key: key,
      });
    });
  },
);

describe('B1b 对账源:待办条目(窗口外)仍被派生与列入', () => {
  const srcOf = (...recs: PersonalLifecycleRecord[]) =>
    createReconcileSource({ records: { readAll: async () => ({ kind: 'ok', value: recs }) } });
  const FAR = '2099-01-01';

  it('reconcile_pending_derived_and_listed:条目被挤出窗口、待办未清:derivedThrough / entriesThrough / resolve 都含它(键、行与「条目在窗口内」时逐字节相同)', async () => {
    const full = fresh();
    const r = truncated(full);
    const key = r.creation_audit_pending?.idem_key ?? '';
    const derived = (await srcOf(r).derivedThrough(FAR)).find((d) => d.idem_key === key);
    const ref = (await srcOf(full).derivedThrough(FAR)).find((d) => d.idem_key === key);
    expect(derived).toBeDefined();
    expect(derived?.row).toEqual(ref?.row);
    expect(derived?.locator.kind).toBe('entry');
    expect((await srcOf(r).entriesThrough(FAR)).filter((e) => e.idem_key === key)).toEqual([
      { id: r.id, idem_key: key, at: AT },
    ]);
    expect((await srcOf(r).resolve({ kind: 'entry', ref: `${r.id}:${key}` }, key))?.row).toEqual(
      ref?.row,
    );
  });

  it('reconcile_pending_no_duplicate:待办与窗口里同键条目同在 → 各只出一次(否则压缩判 audit_dup_key)', async () => {
    const r = fresh();
    const key = r.creation_audit_pending?.idem_key ?? '';
    expect((await srcOf(r).derivedThrough(FAR)).filter((d) => d.idem_key === key)).toHaveLength(1);
    expect((await srcOf(r).entriesThrough(FAR)).filter((e) => e.idem_key === key)).toHaveLength(1);
  });

  it('reconcile_pending_respects_watermark:日期 > W 的待办条目不在 ≤ W 的集合里', async () => {
    const r = truncated(fresh());
    // W = 创建日前一天:只剩窗口里 2026-10-01 的占位条目;待办(2026-11-10)不在
    expect(await srcOf(r).entriesThrough('2026-11-09')).toEqual(entriesOf(r));
    expect((await srcOf(r).derivedThrough('2026-11-09')).map((d) => d.idem_key)).toEqual([
      entry(7).idem_key,
    ]);
    // W = 创建日:待办也在
    expect((await srcOf(r).entriesThrough('2026-11-10')).map((e) => e.idem_key).sort()).toEqual(
      [entry(7).idem_key, r.creation_audit_pending?.idem_key ?? ''].sort(),
    );
  });
});

/** 窗口里的条目(夹具 `entry(7)` 的日期是 2026-10-01) */
function entriesOf(r: PersonalLifecycleRecord): { id: string; idem_key: string; at: string }[] {
  return r.transitions.map((e) => ({ id: r.id, idem_key: e.idem_key, at: e.at }));
}
