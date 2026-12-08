/**
 * W9b:判官裁决的减影响侧(`makeJudgeReduceSlot.run`)与增影响侧(`makeJudgeGrowthSlot.check`)。
 * 读侧判定用假 `evaluate`(`judge-signal.ts` 的取值由 W9a 的用例钉住);本文件钉**编排**:转移走法、取错码、写入顺序、失败语义、「只收紧」。
 * 内存端口与生产同一份契约(读失败抛错 / invalid,写失败抛错)。
 */
import { describe, expect, it } from 'vitest';
import type {
  CandidateWorkingCopy,
  PersonalLifecycleRecord,
  RsiAuditLine,
} from '../../../src/contracts/rsi-personal.js';
import { RsiLockError } from '../../../src/rsi/lock-error.js';
import {
  GROWTH_CHECK_TABLE,
  growthVerdictOf,
  judgeEventOf,
  makeJudgeGrowthSlot,
  makeJudgeReduceSlot,
  type JudgeEvaluate,
} from '../../../src/rsi/personal/judge-reduce.js';
import type { JudgeSignal } from '../../../src/rsi/personal/judge-signal.js';
import type { JudgeReduceReport } from '../../../src/rsi/personal/judge-slot.js';
import { checkJudgeGrowth, normalizeJudgeReport } from '../../../src/rsi/personal/judge-slot.js';
import { ROLLBACK_STEPS, startRollback } from '../../../src/rsi/personal/rollback.js';
import { PersonalLockLost } from '../../../src/rsi/personal/stage/errors.js';
import { judgeSlotUnavailableContract } from '../stage/judge-slot-contract.js';
import { canaryRec, world7, V1A, V1B, type World7 } from '../rollback/w7-fixture.js';
import { rec as mkRec, SIG } from './transition-fixture.js';
import { world3, type World3 } from './w3-fixture.js';

const A = 'ra_aaaaaaaaaaaa';
const B = 'ra_bbbbbbbbbbbb';
const C = 'ra_cccccccccccc';
const LINK_A = { run_id: 'run-1', proposal_id: '2026-11-05-001' };
const LINK_B = { run_id: 'run-1', proposal_id: '2026-11-05-002' };
const LINK_C = { run_id: 'run-1', proposal_id: '2026-11-05-003' };
const BIND = 'b'.repeat(64);
const BIND2 = 'c'.repeat(64);

const reject = (binding = BIND, verdict: 'reject' | 'injection' = 'reject'): JudgeSignal => ({
  kind: 'signal',
  verdict,
  binding_sha256: binding,
  judge_provenance: 'session_confirmed',
});
const none = (
  reason: Extract<JudgeSignal, { kind: 'none' }>['reason'],
  display: 'none' | 'invalid',
  growth: Extract<JudgeSignal, { kind: 'none' }>['growth'],
): JudgeSignal => ({ kind: 'none', reason, display, growth, why: 'test' });
const NONES = {
  no_link: none('no_link', 'none', 'no_source'),
  run_gone: none('run_gone', 'none', 'source_gone'),
  run_excluded: none('run_excluded', 'none', null),
  unreadable: none('unreadable', 'invalid', 'indeterminate'),
  invalid: none('invalid', 'invalid', null),
  rule_changed: none('rule_changed', 'invalid', null),
  not_verified: none('not_verified', 'none', null),
  not_tightening: none('not_tightening', 'none', null),
} as const;

function wcFor(r: PersonalLifecycleRecord): CandidateWorkingCopy {
  return {
    schema_version: 1,
    id: r.id,
    cluster_signature: { ...SIG },
    source: { run_id: 'run-1', proposal_id: '2026-11-05-001' },
    shadow: { sessions: 25, hits: 3, canary_ready_since: null, queued_since: null },
    evidence: { sessions: [], days: [] },
    stats: { sessions_observed: 0, sessions_treat: 0, sessions_control: 0, bytes_injected: 0 },
    repo_removal_deferred: false,
  };
}

/** 假读判定:按 `proposal_id` 查表;记录每次调用 */
function fakeEvaluate(table: Record<string, JudgeSignal | Error>): {
  fn: JudgeEvaluate;
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    fn: async (link) => {
      const pid = (link as { proposal_id?: string } | null)?.proposal_id ?? 'null';
      calls.push(pid);
      const v = table[pid];
      if (v === undefined) throw new Error(`夹具没有 ${pid}`);
      if (v instanceof Error) throw v;
      return v;
    },
  };
}

interface H3 {
  w: World3;
  trace: string[];
  rows: RsiAuditLine[];
  observeFail: { error: Error | null };
  run: (
    table: Record<string, JudgeSignal | Error>,
    a?: { ids?: readonly string[] },
  ) => Promise<JudgeReduceReport>;
  ev: ReturnType<typeof fakeEvaluate> | null;
}

/** proposed / shadow 候选(权威 + 工作副本)+ 追踪:`row:*` 观察行、`commit` 权威提交、`wc.put:seen` 工作副本写入 `judge_seen` */
function harness3(
  cands: { id: string; lifecycle: 'proposed' | 'shadow'; link: unknown }[],
  phase = V1B,
): H3 {
  const w = world3({ phase });
  const trace: string[] = [];
  const rows: RsiAuditLine[] = [];
  const observeFail: { error: Error | null } = { error: null };
  for (const c of cands) {
    const r = mkRec(c.lifecycle, { id: c.id, source_proposal: c.link as never });
    w.store.put(r);
    w.working.set(c.id, wcFor(r));
  }
  const commit = w.store.commit.bind(w.store);
  w.store.commit = async (spec) => {
    trace.push('commit');
    return commit(spec);
  };
  const put = w.d.working.put.bind(w.d.working);
  w.d.working = {
    list: w.d.working.list.bind(w.d.working),
    put: async (c) => {
      if (c.judge_seen !== undefined) trace.push(`wc.put:seen:${c.judge_seen.result}`);
      await put(c);
    },
  };
  const h: H3 = {
    w,
    trace,
    rows,
    observeFail,
    ev: null,
    run: async (table, a = {}) => {
      h.ev = fakeEvaluate(table);
      return makeJudgeReduceSlot({
        evaluate: h.ev.fn,
        apply: w.d,
        rollback: async () => {
          throw new Error('proposed / shadow 不应走回滚');
        },
        observe: async (row) => {
          if (observeFail.error !== null) throw observeFail.error;
          trace.push(`row:${row.reason}`);
          rows.push(row);
        },
      }).run(a);
    },
  };
  return h;
}

const lifecycleOf = (w: World3, id: string): string | undefined =>
  w.store.records.get(id)?.lifecycle;

describe('proposed / shadow:信号 → rejected(只收紧)', () => {
  it.each(['proposed', 'shadow'] as const)(
    'judge_reject_%s_to_rejected:reject → rejected / judge_rejected,转移原因 judge_reject',
    async (lc) => {
      const h = harness3([{ id: A, lifecycle: lc, link: LINK_A }]);
      const rep = await h.run({ '2026-11-05-001': reject() });
      expect(rep).toMatchObject({
        evaluated: 1,
        transitioned: [A],
        halted: null,
        unavailable: false,
      });
      expect(rep.blocked).toEqual([]);
      const r = h.w.store.records.get(A);
      expect(r?.lifecycle).toBe('rejected');
      expect(r?.terminal_reason).toBe('judge_rejected');
      expect(r?.transitions.at(-1)?.reason).toBe('judge_reject');
    },
  );

  it('judge_wrong_code_injection:injection → 转移原因 judge_injection(不是 judge_reject);终态理由同为 judge_rejected', async () => {
    const h = harness3([{ id: A, lifecycle: 'shadow', link: LINK_A }]);
    await h.run({ '2026-11-05-001': reject(BIND, 'injection') });
    const r = h.w.store.records.get(A);
    expect(r?.transitions.at(-1)?.reason).toBe('judge_injection');
    expect(r?.terminal_reason).toBe('judge_rejected');
  });

  it('judge_event_shape:事件带 validated=true;injection 时 injection_suspected=true;evidence = judge:<binding>', () => {
    expect(judgeEventOf(reject() as never)).toEqual({
      kind: 'judge_reject',
      evidence: `judge:${BIND}`,
      validated: true,
      verdict_reject: true,
      injection_suspected: false,
    });
    expect(judgeEventOf(reject(BIND2, 'injection') as never)).toMatchObject({
      evidence: `judge:${BIND2}`,
      verdict_reject: false,
      injection_suspected: true,
    });
  });

  it('judge_goes_through_applyEvent_not_revocation:不写撤销凭据 / 不走对账(原因不是 revocation_reconciled);不写 veto 黑名单', async () => {
    const h = harness3([{ id: A, lifecycle: 'proposed', link: LINK_A }]);
    await h.run({ '2026-11-05-001': reject() });
    const reasons = h.w.store.records.get(A)?.transitions.map((t) => t.reason) ?? [];
    expect(reasons).not.toContain('revocation_reconciled');
    expect(h.w.effects.some((e) => e.type === 'blacklist_veto')).toBe(false);
  });

  it('judge_same_binding_second_tick_noop:同一记录第二轮不再有转移条目(终态跳过,不再评估)', async () => {
    const h = harness3([{ id: A, lifecycle: 'proposed', link: LINK_A }]);
    await h.run({ '2026-11-05-001': reject() });
    const n = h.w.store.records.get(A)?.transitions.length;
    const rep = await h.run({ '2026-11-05-001': reject() });
    expect(rep).toMatchObject({ evaluated: 0, transitioned: [] });
    expect(h.ev?.calls).toEqual([]);
    expect(h.w.store.records.get(A)?.transitions.length).toBe(n);
  });

  it('judge_phase_gate:相位 V0 → 引擎拒绝(phase_not_available),不转移、不中断;信号未落定 → judge_signal_pending', async () => {
    const h = harness3([{ id: A, lifecycle: 'proposed', link: LINK_A }], 0);
    const rep = await h.run({ '2026-11-05-001': reject() });
    expect(lifecycleOf(h.w, A)).toBe('proposed');
    expect(rep.halted).toBeNull();
    expect(rep.transitioned).toEqual([]);
    expect(rep.deferred).toContainEqual({ id: A, why: 'transition_not_applied' });
    expect(rep.blocked).toEqual([{ id: A, code: 'judge_signal_pending' }]);
  });

  it.each(['blocked', 'adopted', 'stable', 'retiring'] as const)(
    'judge_unimplemented_states_refused_not_abort:%s 本期引擎没有转移行 → 引擎拒绝、worker 不中断、其余候选照常',
    async (lc) => {
      const h = harness3([{ id: B, lifecycle: 'proposed', link: LINK_B }]);
      const odd = mkRec(lc, { id: A, source_proposal: LINK_A as never });
      h.w.store.records.set(A, odd); // 绕过 `put` 的 schema 校验:这些状态的部署矩阵夹具不是本测试的关注点
      h.w.working.set(A, wcFor(odd));
      const rep = await h.run({ '2026-11-05-001': reject(), '2026-11-05-002': reject() });
      expect(rep.halted).toBeNull();
      expect(rep.deferred).toContainEqual({ id: A, why: 'transition_not_applied' });
      expect(rep.blocked).toContainEqual({ id: A, code: 'judge_signal_pending' });
      expect(lifecycleOf(h.w, A)).toBe(lc);
      expect(lifecycleOf(h.w, B)).toBe('rejected');
    },
  );
});

describe('none:零转移,与无记录逐字节相同;只有读不出 / 来源 run 缺失才拦增影响', () => {
  it.each(Object.keys(NONES) as (keyof typeof NONES)[])(
    'judge_none_%s_no_transition:权威记录 / 提交 / 效果 / 转移审计行都不变',
    async (k) => {
      const h = harness3([{ id: A, lifecycle: 'shadow', link: LINK_A }]);
      const before = JSON.stringify(h.w.store.records.get(A));
      const rep = await h.run({ '2026-11-05-001': NONES[k] });
      expect(rep.transitioned).toEqual([]);
      expect(rep.halted).toBeNull();
      expect(h.w.store.commits).toEqual([]);
      expect(JSON.stringify(h.w.store.records.get(A))).toBe(before);
      expect(h.w.effects).toEqual([]);
      expect(h.w.audits.filter((x) => x.kind === 'transition')).toEqual([]);
    },
  );

  it('judge_block_table:unreadable / run_gone → judge_indeterminate;其余 none 不拦(含 run_excluded / rule_changed / invalid / not_verified / not_tightening)', async () => {
    const blocked: Record<string, string[]> = {};
    for (const k of Object.keys(NONES) as (keyof typeof NONES)[]) {
      if (k === 'no_link') continue; // 来源缺失由 G6 另行拒绝(冻结契约:null = 不消费)
      const h = harness3([{ id: A, lifecycle: 'shadow', link: LINK_A }]);
      const rep = await h.run({ '2026-11-05-001': NONES[k] });
      blocked[k] = rep.blocked.map((b) => `${b.id}:${b.code}`);
    }
    expect(blocked).toEqual({
      run_gone: [`${A}:judge_indeterminate`],
      run_excluded: [],
      unreadable: [`${A}:judge_indeterminate`],
      invalid: [],
      rule_changed: [],
      not_verified: [],
      not_tightening: [],
    });
  });

  it('judge_read_error_blocks_growth_not_worker:evaluate 抛错 = 读不出:无转移、本 tick 不得增影响、其余候选照常、不中断', async () => {
    const h = harness3([
      { id: A, lifecycle: 'shadow', link: LINK_A },
      { id: B, lifecycle: 'shadow', link: LINK_B },
    ]);
    const rep = await h.run({ '2026-11-05-001': new Error('io'), '2026-11-05-002': reject() });
    expect(rep.halted).toBeNull();
    expect(rep.blocked).toEqual([{ id: A, code: 'judge_indeterminate' }]);
    expect(lifecycleOf(h.w, A)).toBe('shadow');
    expect(lifecycleOf(h.w, B)).toBe('rejected');
  });

  it('judge_ids_filter:只评估 ids 列出的非终态候选;终态不评估', async () => {
    const h = harness3([
      { id: A, lifecycle: 'shadow', link: LINK_A },
      { id: B, lifecycle: 'shadow', link: LINK_B },
    ]);
    const t = mkRec('rejected', { id: C, source_proposal: LINK_C as never });
    h.w.store.put(t);
    const rep = await h.run(
      { '2026-11-05-001': NONES.not_tightening, '2026-11-05-002': NONES.not_tightening },
      { ids: [B, C] },
    );
    expect(h.ev?.calls).toEqual(['2026-11-05-002']);
    expect(rep.evaluated).toBe(1);
  });

  it('judge_null_link_passes_null_to_evaluate:source_proposal 缺失的候选也交给判定(no_link)', async () => {
    const h = harness3([{ id: A, lifecycle: 'shadow', link: null }]);
    const rep = await h.run({ null: NONES.no_link });
    expect(h.ev?.calls).toEqual(['null']);
    expect(rep.blocked).toEqual([]);
  });
});

describe('观察行 / judge_seen:行在转移之前;只有行追加成功才确认;终态无需确认', () => {
  it('judge_row_before_transition:行先于权威提交', async () => {
    const h = harness3([{ id: A, lifecycle: 'proposed', link: LINK_A }]);
    await h.run({ '2026-11-05-001': reject() });
    expect(h.trace.indexOf('row:judge_reject')).toBeGreaterThanOrEqual(0);
    expect(h.trace.indexOf('row:judge_reject')).toBeLessThan(h.trace.indexOf('commit'));
  });

  it('judge_seen_not_written_for_terminal:转移到终态后不确认 judge_seen', async () => {
    const h = harness3([{ id: A, lifecycle: 'proposed', link: LINK_A }]);
    await h.run({ '2026-11-05-001': reject() });
    expect(h.trace.some((t) => t.startsWith('wc.put:seen'))).toBe(false);
    expect(h.w.working.get(A)?.judge_seen).toBeUndefined();
  });

  it('judge_baseline_row_once:none 的基线一行,之后相同结果不再写;确认写入 judge_seen 且排在行之后', async () => {
    const h = harness3([{ id: A, lifecycle: 'shadow', link: LINK_A }]);
    await h.run({ '2026-11-05-001': NONES.not_verified });
    expect(h.trace).toEqual(['row:not_verified', 'wc.put:seen:not_verified']);
    expect(h.w.working.get(A)?.judge_seen).toEqual({
      result: 'not_verified',
      binding: null,
      indeterminate: false,
    });
    h.trace.length = 0;
    await h.run({ '2026-11-05-001': NONES.not_verified });
    expect(h.trace).toEqual([]);
    expect(h.rows).toHaveLength(1);
  });

  it('judge_seen_triple_change_writes_row:结果变 / binding 变 / indeterminate 变,任一不同都再写一行', async () => {
    const h = harness3([{ id: A, lifecycle: 'shadow', link: LINK_A }]);
    await h.run({ '2026-11-05-001': NONES.not_verified });
    await h.run({ '2026-11-05-001': NONES.not_tightening }); // 结果变
    await h.run({ '2026-11-05-001': NONES.unreadable }); // 结果与 indeterminate 变
    expect(h.rows.map((r) => r.reason)).toEqual(['not_verified', 'not_tightening', 'unreadable']);
    // 同结果、indeterminate 不同:invalid 内容类(false) → 读不出式 invalid(true)
    const h2 = harness3([{ id: A, lifecycle: 'shadow', link: LINK_A }]);
    await h2.run({ '2026-11-05-001': NONES.invalid });
    await h2.run({ '2026-11-05-001': none('invalid', 'invalid', 'indeterminate') });
    expect(h2.rows).toHaveLength(2);
  });

  it('judge_seen_binding_change_writes_row:同结果、binding 换了(`--replace` 一类)也再写一行;binding 不变不写', async () => {
    // 相位 V0:引擎拒绝转移,候选一直停在 proposed,两轮看到的都是「信号」
    const h = harness3([{ id: A, lifecycle: 'proposed', link: LINK_A }], 0);
    await h.run({ '2026-11-05-001': reject(BIND) });
    await h.run({ '2026-11-05-001': reject(BIND) });
    expect(h.rows).toHaveLength(1);
    await h.run({ '2026-11-05-001': reject(BIND2) });
    expect(h.rows).toHaveLength(2);
    expect(h.rows[1]?.hashes).toEqual([BIND2.slice(0, 16)]);
    expect(h.w.working.get(A)?.judge_seen).toEqual({
      result: 'judge_reject',
      binding: BIND2,
      indeterminate: false,
    });
  });

  it('judge_row_has_binding_hash:信号行带 binding 前 16 位;none 行不带', async () => {
    const h = harness3([{ id: A, lifecycle: 'proposed', link: LINK_A }]);
    await h.run({ '2026-11-05-001': reject() });
    expect(h.rows[0]).toMatchObject({
      kind: 'judge_signal',
      id: A,
      reason: 'judge_reject',
      hashes: [BIND.slice(0, 16)],
    });
    const h2 = harness3([{ id: A, lifecycle: 'shadow', link: LINK_A }]);
    await h2.run({ '2026-11-05-001': NONES.not_tightening });
    expect(h2.rows[0]?.hashes).toBeUndefined();
  });

  it('judge_row_dropped_still_transitions:行写失败 → judge_row_dropped、不确认 judge_seen、转移照做', async () => {
    const h = harness3([{ id: A, lifecycle: 'proposed', link: LINK_A }]);
    h.observeFail.error = new Error('clock_regressed');
    const rep = await h.run({ '2026-11-05-001': reject() });
    expect(rep.transitioned).toEqual([A]);
    expect(rep.deferred).toContainEqual({ id: A, why: 'judge_row_dropped' });
    expect(lifecycleOf(h.w, A)).toBe('rejected');
    // none 的情形:不确认 → 下一轮(行恢复)补写基线
    const h2 = harness3([{ id: A, lifecycle: 'shadow', link: LINK_A }]);
    h2.observeFail.error = new Error('clock_regressed');
    await h2.run({ '2026-11-05-001': NONES.not_verified });
    expect(h2.w.working.get(A)?.judge_seen).toBeUndefined();
    h2.observeFail.error = null;
    await h2.run({ '2026-11-05-001': NONES.not_verified });
    expect(h2.rows).toHaveLength(1);
    expect(h2.w.working.get(A)?.judge_seen?.result).toBe('not_verified');
  });

  it('judge_missing_working_copy_no_row_transition_ok:工作副本缺失 → 不写行、不确认,转移照做', async () => {
    const h = harness3([{ id: A, lifecycle: 'proposed', link: LINK_A }]);
    h.w.working.delete(A);
    const rep = await h.run({ '2026-11-05-001': reject() });
    expect(h.rows).toEqual([]);
    expect(rep.transitioned).toEqual([A]);
    expect(lifecycleOf(h.w, A)).toBe('rejected');
  });

  it('judge_seen_write_uses_fresh_copy:确认时重读最新工作副本只改该键(不用评估前的旧快照整份覆盖)', async () => {
    const h = harness3([{ id: A, lifecycle: 'shadow', link: LINK_A }]);
    // 行追加期间,别处改了工作副本(shadow.sessions)
    const slot = makeJudgeReduceSlot({
      evaluate: async () => NONES.not_verified,
      apply: h.w.d,
      rollback: async () => {
        throw new Error('x');
      },
      observe: async () => {
        const cur = h.w.working.get(A);
        if (cur !== undefined)
          h.w.working.set(A, { ...cur, shadow: { ...cur.shadow, sessions: 99 } });
      },
    });
    await slot.run({});
    const after = h.w.working.get(A);
    expect(after?.shadow.sessions).toBe(99);
    expect(after?.judge_seen?.result).toBe('not_verified');
  });

  it('judge_mark_failed_reported_not_fatal:确认写失败只报告,不中断、不影响阻断', async () => {
    const h = harness3([{ id: A, lifecycle: 'shadow', link: LINK_A }]);
    h.w.putFail.error = new Error('disk');
    const rep = await h.run({ '2026-11-05-001': NONES.unreadable });
    expect(rep.halted).toBeNull();
    expect(rep.deferred).toContainEqual({ id: A, why: 'judge_mark_failed' });
    expect(rep.blocked).toEqual([{ id: A, code: 'judge_indeterminate' }]);
  });
});

describe('失败语义:逐候选继续的只有枚举集合;丢锁 / 完整性 / 权威状态不明 → halted 或上抛', () => {
  it('judge_sealed_does_not_abort_worker:sealed_interval → 该候选 judge_sealed + judge_signal_pending,其余候选照常', async () => {
    const h = harness3([
      { id: A, lifecycle: 'proposed', link: LINK_A },
      { id: B, lifecycle: 'shadow', link: LINK_B },
    ]);
    let n = 0;
    h.w.d.seal = {
      open: async () => ({
        stampFirst: (now) => {
          n++;
          if (n === 1) {
            throw Object.assign(new Error('sealed'), {
              name: 'AuditSealedError',
              code: 'sealed_interval',
            });
          }
          return now().toISOString();
        },
        markSourceCommitted: () => undefined,
        close: () => undefined,
      }),
    };
    const rep = await h.run({ '2026-11-05-001': reject(), '2026-11-05-002': reject() });
    expect(rep.halted).toBeNull();
    expect(rep.deferred).toContainEqual({ id: A, why: 'judge_sealed' });
    expect(rep.blocked).toContainEqual({ id: A, code: 'judge_signal_pending' });
    expect(lifecycleOf(h.w, A)).toBe('proposed');
    expect(lifecycleOf(h.w, B)).toBe('rejected');
  });

  it.each([
    ['invalid', 'repo_invalid'],
    ['absent', 'repo_absent'],
    ['deferred', 'repo_deferred'],
  ] as const)('judge_store_%s_halts:仓库读不了 → halted %s,零转移', async (mode, halted) => {
    const h = harness3([{ id: A, lifecycle: 'proposed', link: LINK_A }]);
    h.w.store.mode = mode;
    const rep = await h.run({ '2026-11-05-001': reject() });
    expect(rep.halted).toBe(halted);
    expect(rep.transitioned).toEqual([]);
    expect(h.w.store.commits).toEqual([]);
  });

  it('judge_store_bootstrap_pending_skips_not_halts:合法 bootstrap journal 在场(invalid{bootstrap_pending})→ 不 halt、零评估、零转移;对照:同一世界 why 换成真损坏 → halted repo_invalid', async () => {
    const pending = harness3([{ id: A, lifecycle: 'proposed', link: LINK_A }]);
    pending.w.store.mode = 'invalid';
    pending.w.store.invalidWhy = 'bootstrap_pending';
    const rep = await pending.run({ '2026-11-05-001': reject() });
    expect(rep.halted).toBeNull();
    expect(rep.evaluated).toBe(0);
    expect(rep.transitioned).toEqual([]);
    expect(pending.w.store.commits).toEqual([]);
    const broken = harness3([{ id: A, lifecycle: 'proposed', link: LINK_A }]);
    broken.w.store.mode = 'invalid';
    expect((await broken.run({ '2026-11-05-001': reject() })).halted).toBe('repo_invalid');
  });

  it('judge_integrity_failure_halts_not_per_candidate:提交失败(commit_failed)→ halted,停步;之后的候选不评估且报 judge_indeterminate', async () => {
    const h = harness3([
      { id: A, lifecycle: 'proposed', link: LINK_A },
      { id: B, lifecycle: 'shadow', link: LINK_B },
    ]);
    h.w.store.failCommit = { status: 'invalid', why: 'x' } as never;
    const rep = await h.run({ '2026-11-05-001': reject(), '2026-11-05-002': reject() });
    expect(rep.halted).toBe('repo_invalid');
    expect(h.ev?.calls).toEqual(['2026-11-05-001']);
    expect(rep.blocked).toEqual(
      expect.arrayContaining([
        { id: A, code: 'judge_indeterminate' },
        { id: B, code: 'judge_indeterminate' },
      ]),
    );
  });

  it('judge_step_lock_lost_stops:个人锁丢失(PersonalLockLost)/ rsi 锁丢失 → 原样上抛(S2 的 classify 处置),不被逐候选容错吞掉', async () => {
    for (const err of [new PersonalLockLost(), new RsiLockError('lock_lost')]) {
      const h = harness3([{ id: A, lifecycle: 'proposed', link: LINK_A }]);
      await expect(h.run({ '2026-11-05-001': err })).rejects.toBe(err);
      // 观察行的丢锁同样上抛
      const h2 = harness3([{ id: A, lifecycle: 'proposed', link: LINK_A }]);
      h2.observeFail.error = err;
      await expect(h2.run({ '2026-11-05-001': reject() })).rejects.toBe(err);
      expect(lifecycleOf(h2.w, A)).toBe('proposed');
    }
  });

  it('judge_commit_lock_lost:提交时 rsi 丢锁 → halted lock_lost(停步,之后的候选报 judge_indeterminate);个人锁丢失原样上抛', async () => {
    const h = harness3([
      { id: A, lifecycle: 'proposed', link: LINK_A },
      { id: B, lifecycle: 'shadow', link: LINK_B },
    ]);
    h.w.store.throwOnCommit = new RsiLockError('lock_lost');
    const rep = await h.run({ '2026-11-05-001': reject(), '2026-11-05-002': reject() });
    expect(rep.halted).toBe('lock_lost');
    expect(rep.blocked.map((b) => b.id).sort()).toEqual([A, B]);
    expect(h.ev?.calls).toEqual(['2026-11-05-001']);
    const h2 = harness3([{ id: A, lifecycle: 'proposed', link: LINK_A }]);
    const err = new PersonalLockLost();
    h2.w.store.throwOnCommit = err;
    await expect(h2.run({ '2026-11-05-001': reject() })).rejects.toBe(err);
  });

  it('judge_after_veto_keeps_vetoed:候选已被凭据 / 记录终止(终态)→ 不再评估、不覆盖终态理由', async () => {
    const h = harness3([]);
    const r = mkRec('rejected', {
      id: A,
      source_proposal: LINK_A as never,
      terminal_reason: 'vetoed',
    });
    h.w.store.put(r);
    const rep = await h.run({ '2026-11-05-001': reject() });
    expect(rep.evaluated).toBe(0);
    expect(h.w.store.records.get(A)?.terminal_reason).toBe('vetoed');
  });
});

describe('canary / rolling_back:四段回滚,journal 带事件', () => {
  interface H7 {
    w: World7;
    rows: RsiAuditLine[];
    copies: Map<string, CandidateWorkingCopy>;
    run: (sig: JudgeSignal) => Promise<JudgeReduceReport>;
  }
  function harness7(over: { phase?: number; record?: PersonalLifecycleRecord } = {}): H7 {
    const base = over.record ?? canaryRec({ source_proposal: LINK_A as never });
    const w = world7({ record: base, phase: over.phase ?? V1B });
    const copies = new Map<string, CandidateWorkingCopy>([[base.id, wcFor(base)]]);
    w.d.working = {
      list: async () => [...copies.values()].map((c) => structuredClone(c)),
      put: async (c) => void copies.set(c.id, structuredClone(c)),
    };
    const rows: RsiAuditLine[] = [];
    return {
      w,
      rows,
      copies,
      run: (sig) =>
        makeJudgeReduceSlot({
          evaluate: async () => sig,
          apply: w.d,
          rollback: (req) => startRollback(w.d, req),
          observe: async (row) => void rows.push(row),
        }).run({}),
    };
  }

  it('judge_canary_rolls_back_stops_injection_first:canary + reject → rolled_back;journal 先、凭据(by=worker / judge_reject)先于记录', async () => {
    const h = harness7();
    const rep = await h.run(reject());
    expect(rep).toMatchObject({ transitioned: [canaryRec().id], halted: null });
    expect(rep.blocked).toEqual([]);
    expect(h.w.store.records.get(canaryRec().id)?.lifecycle).toBe('rolled_back');
    expect(h.w.store.records.get(canaryRec().id)?.terminal_reason).toBe('judge_rejected');
    expect(h.w.revs).toHaveLength(1);
    expect(h.w.revs[0]).toMatchObject({ reason: 'judge_reject', by: 'worker' });
    const i = (s: string): number => h.w.calls.indexOf(s);
    expect(i('txn.write:rollback_requested')).toBeLessThan(i('revoke.write'));
    expect(i('revoke.write')).toBeLessThan(i('repo.remove'));
  });

  it('judge_canary_injection_code:injection → 凭据原因 judge_injection', async () => {
    const h = harness7();
    await h.run(reject(BIND, 'injection'));
    expect(h.w.revs[0]?.reason).toBe('judge_injection');
    expect(
      h.w.store.records
        .get(canaryRec().id)
        ?.transitions.some((t) => t.reason === 'judge_injection'),
    ).toBe(true);
  });

  it('judge_canary_phase_gate:相位 V1a(无 rollback_four_phase)→ 不写 journal / 凭据,deferred phase_not_available,judge_signal_pending', async () => {
    const h = harness7({ phase: V1A });
    const rep = await h.run(reject());
    expect(rep.deferred).toContainEqual({ id: canaryRec().id, why: 'phase_not_available' });
    expect(rep.blocked).toEqual([{ id: canaryRec().id, code: 'judge_signal_pending' }]);
    expect(h.w.revs).toEqual([]);
    expect(h.w.txns.size).toBe(0);
    expect(h.w.store.records.get(canaryRec().id)?.lifecycle).toBe('canary');
  });

  it('judge_canary_rolling_back_reuses_txn:rolling_back 候选再来信号 → 复用在途事务,不开新 journal', async () => {
    const h = harness7();
    h.w.crashAt('after:revocation');
    await expect(h.run(reject())).resolves.toMatchObject({ halted: 'commit_failed' });
    expect(h.w.txns.size).toBe(1);
    await h.run(reject());
    expect(h.w.txns.size).toBe(0);
    expect(h.w.store.records.get(canaryRec().id)?.lifecycle).toBe('rolled_back');
    expect(h.w.revs).toHaveLength(1);
  });

  it.each([...ROLLBACK_STEPS])(
    'judge_canary_rollback_crash_each_step:崩溃点 %s 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
    async (step) => {
      const h = harness7();
      h.w.crashAt(step);
      const first = await h.run(reject());
      // 命中崩溃点 = halted;没命中(该点不在此路径上)= 一次完成
      expect(['commit_failed', null]).toContain(first.halted);
      if (first.halted !== null) {
        expect(first.blocked).toContainEqual({ id: canaryRec().id, code: 'judge_indeterminate' });
      }
      await h.run(reject());
      expect(h.w.store.records.get(canaryRec().id)?.lifecycle).toBe('rolled_back');
      expect(h.w.revs).toHaveLength(1);
      for (const n of h.w.effectApplied.values()) expect(n).toBe(1);
    },
  );

  it('judge_canary_repo_deferred_not_fatal:私有仓库 deferred → 撤销凭据照样落盘、不中断 worker、记录已离开 canary', async () => {
    const h = harness7();
    h.w.repoMode.value = 'deferred';
    const rep = await h.run(reject());
    expect(h.w.revs).toHaveLength(1);
    expect(rep.halted).toBeNull();
    expect(h.w.store.records.get(canaryRec().id)?.lifecycle).not.toBe('canary');
  });
});

describe('增影响侧:check 的取值表', () => {
  const recWith = (link: unknown): PersonalLifecycleRecord =>
    mkRec('shadow', { id: A, source_proposal: link as never });
  const slotOf = (s: JudgeSignal | Error) =>
    makeJudgeGrowthSlot({
      evaluate: async () => {
        if (s instanceof Error) throw s;
        return s;
      },
    });

  it.each([
    ['signal', reject(), { ok: false, code: 'judge_signal_pending' }],
    ['unreadable', NONES.unreadable, { ok: false, code: 'judge_indeterminate' }],
    ['run_gone', NONES.run_gone, { ok: false, code: 'judge_indeterminate' }],
    ['no_link(防御:有链接却报 no_link)', NONES.no_link, { ok: false, code: 'judge_indeterminate' }],
    ['run_excluded', NONES.run_excluded, { ok: true }],
    ['invalid(内容类)', NONES.invalid, { ok: true }],
    ['rule_changed', NONES.rule_changed, { ok: true }],
    ['not_verified', NONES.not_verified, { ok: true }],
    ['not_tightening', NONES.not_tightening, { ok: true }],
  ] as const)('judge_check_table:%s', async (_n, s, want) => {
    expect(await slotOf(s).check(recWith(LINK_A))).toEqual(want);
    expect(growthVerdictOf(s)).toEqual(want);
  });

  it('judge_check_table_is_exact:表恰好 5 行且与 JudgeGrowthDeny 码一致', () => {
    expect(Object.keys(GROWTH_CHECK_TABLE).sort()).toEqual(
      ['clear', 'indeterminate', 'no_source', 'signal', 'source_gone'].sort(),
    );
  });

  it('judge_check_null_link_ok:source_proposal 为 null / 缺失 → ok(冻结契约:null = 不消费),且不调 evaluate', async () => {
    let calls = 0;
    const s = makeJudgeGrowthSlot({
      evaluate: async () => {
        calls++;
        return reject();
      },
    });
    expect(await s.check(recWith(null))).toEqual({ ok: true });
    expect(await s.check(recWith(undefined))).toEqual({ ok: true });
    expect(calls).toBe(0);
  });

  it('judge_check_throw_rejects_growth:evaluate 抛错 → judge_indeterminate;经 checkJudgeGrowth 的抛错 / 超时 / 非法值也收敛成拒绝', async () => {
    expect(await slotOf(new Error('x')).check(recWith(LINK_A))).toEqual({
      ok: false,
      code: 'judge_indeterminate',
    });
    const throwing = { check: async () => Promise.reject(new Error('boom')) };
    expect(await checkJudgeGrowth(throwing, recWith(LINK_A))).toEqual({
      ok: false,
      code: 'judge_indeterminate',
    });
    const garbage = { check: async () => ({ ok: 'yes' }) as never };
    expect(await checkJudgeGrowth(garbage, recWith(LINK_A))).toEqual({
      ok: false,
      code: 'judge_indeterminate',
    });
  });

  it('judge_check_fresh_each_call:每次现算(不缓存):先 signal 后 none → 第二次 ok', async () => {
    const seq: JudgeSignal[] = [reject(), NONES.not_tightening];
    const s = makeJudgeGrowthSlot({ evaluate: async () => seq.shift() as JudgeSignal });
    expect(await s.check(recWith(LINK_A))).toEqual({ ok: false, code: 'judge_signal_pending' });
    expect(await s.check(recWith(LINK_A))).toEqual({ ok: true });
  });
});

describe('未装配:与缺省槽同一份「不可用」共享契约', () => {
  judgeSlotUnavailableContract('真实现(evaluate = null)', () => ({
    reduce: makeJudgeReduceSlot({
      evaluate: null,
      apply: world3().d,
      rollback: async () => {
        throw new Error('x');
      },
      observe: async () => undefined,
    }),
    growth: makeJudgeGrowthSlot({ evaluate: null }),
  }));

  it('judge_unwired_blocks_promotion:未装配时 run 不读仓库、不写任何东西;报告过运行期校验', async () => {
    const w = world3();
    const before = w.store.readAllCount;
    const rep = await makeJudgeReduceSlot({
      evaluate: null,
      apply: w.d,
      rollback: async () => {
        throw new Error('x');
      },
      observe: async () => {
        throw new Error('x');
      },
    }).run({ ids: [A] });
    expect(w.store.readAllCount).toBe(before);
    expect(normalizeJudgeReport(rep)).not.toBeNull();
    expect(rep.unavailable).toBe(true);
  });

  it('judge_report_shape:真 run 的报告通过 normalizeJudgeReport,且 unavailable=false', async () => {
    const h = harness3([{ id: A, lifecycle: 'shadow', link: LINK_A }]);
    const rep = await h.run({ '2026-11-05-001': NONES.not_tightening });
    const n = normalizeJudgeReport(rep);
    expect(n).not.toBeNull();
    expect(n?.unavailable).toBe(false);
  });
});
