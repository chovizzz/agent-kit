/**
 * §21 V1 W9b 必杀变异(判官裁决接入后台个人层:减影响侧 `makeJudgeReduceSlot`、增影响侧 `makeJudgeGrowthSlot` 的取值表、`runPersonalStep` 的 ④b 钩子;
 * contracts R20-18.34 / R20-18.35 / R20-18.35a / R20-18.38、W0-27、W0-31〔占位号〕)。
 * 执行方式同 W5 / W6 / W7 / W8 / W9a:验证机私有检出里 cp 备份 → 按锚点替换(每个锚点在对应文件里**恰好出现一次**)→ 跑 `tests` → 失败集合非空、全部命中 `expectRed`、
 * `mustKill` 每项至少命中一个、没有 skipped → cp 还原并逐文件 sha256 核对。**不用 git checkout / stash 还原**。
 * `expectRed` 是杀手测试名里的字面子串:先列本变异的专属用例名,再列所在测试文件的 describe 前缀(同一源文件的改动会连带变红同文件里的其它用例,前缀让「失败集合 ⊆ expectRed」
 * 只约束到文件级;精度由 `mustKill`(专属用例必须变红)保证)。结果由主代理执行变异后回填 `V1_W9B_RESULTS`(W9b 实装块不执行变异,故留空)。变异 id 用短的下划线词。锚点是 prettier 之后的文本。
 *
 * 不在本表的点(如实记录):①`check` 「每次现算、不用 S2 缓存」是结构性质(`check` 没有任何可缓存状态),用例 `judge_check_fresh_each_call` 守行为,没有对应的单点变异;
 * ②装配层(`assemble-personal.ts` 的归属现算、`writeAdapter` 包装)没有单测级变异,由 `c1b-closure` / `c1b-assemble` / `c2-*` 既有闸门与本块「真装配缺省不破坏既有 e2e」守住;
 * ③回滚各命名点的崩溃恢复(`judge_canary_rollback_crash_each_step`)守的是 `rollback.ts` 的既有恢复语义在判官事件上的复用,变异落在本块的「报 halted + 其余候选 judge_indeterminate」一层。
 */
export interface Edit {
  file: string;
  anchor: string;
  replacement: string;
}

export interface V1W9BMutation {
  id: string;
  /** 契约条款 / 该不变量 */
  clause: string;
  edits: readonly Edit[];
  /** 相对 `test/` */
  tests: readonly string[];
  expectRed: readonly string[];
  mustKill: readonly string[];
}

export interface V1W9BResult {
  id: string;
  failed: number;
  skipped: number;
  killedBy: readonly string[];
  restored: boolean;
}

const swap = (file: string, anchor: string, replacement: string): Edit => ({
  file,
  anchor,
  replacement,
});

const JR = 'src/rsi/personal/judge-reduce.ts';
const STEP = 'src/rsi/personal/candidate-step.ts';
const RED_T = 'rsi/personal/judge-reduce.test.ts';
const HOOK_T = 'rsi/personal/judge-step-hook.test.ts';

const D_RED = 'proposed / shadow:信号 → rejected(只收紧)';
const D_NONE = 'none:零转移,与无记录逐字节相同;只有读不出 / 来源 run 缺失才拦增影响';
const D_ROW = '观察行 / judge_seen:行在转移之前;只有行追加成功才确认;终态无需确认';
const D_FAIL = '失败语义:逐候选继续的只有枚举集合;丢锁 / 完整性 / 权威状态不明 → halted 或上抛';
const D_CAN = 'canary / rolling_back:四段回滚,journal 带事件';
const D_CHECK = '增影响侧:check 的取值表';
const D_UNW = '未装配:与缺省槽同一份「不可用」共享契约';
const D_WAIT = '未放行 → 新建候选本步不增影响';
const D_EVAL = 'judge_new_candidate_evaluated_before_g0';
const D_REDUCE = '减影响不受影响;halted / 丢锁照常中止';

export const V1_W9B_MUTATIONS: readonly V1W9BMutation[] = [
  // ---- 取错码 / 事件形状(R20-18.35) ----
  {
    id: 'event_always_reject',
    clause: 'R20-18.35 injection 取 judge_injection:事件的 injection_suspected 随信号',
    edits: [
      swap(
        JR,
        "    verdict_reject: s.verdict === 'reject',\n    injection_suspected: s.verdict === 'injection',\n",
        '    verdict_reject: true,\n    injection_suspected: false,\n',
      ),
    ],
    tests: [RED_T],
    expectRed: ['judge_wrong_code_injection', 'judge_event_shape', D_RED, D_CAN],
    mustKill: ['judge_wrong_code_injection', 'judge_event_shape'],
  },
  {
    id: 'event_evidence_const',
    clause: 'R20-18.32a 幂等键:evidence = judge:<binding>',
    edits: [swap(JR, 'evidence: `judge:${s.binding_sha256}`,', "evidence: 'judge',")],
    tests: [RED_T],
    expectRed: ['judge_event_shape', D_RED],
    mustKill: ['judge_event_shape'],
  },
  {
    id: 'event_unvalidated',
    clause: 'R20-18.35 守卫:事件带 validated=true(判定已校验)',
    edits: [swap(JR, '    validated: true,\n', '    validated: false,\n')],
    tests: [RED_T],
    expectRed: ['judge_reject_', 'judge_event_shape', D_RED, D_CAN, D_NONE, D_ROW, D_FAIL],
    mustKill: ['judge_event_shape'],
  },
  {
    id: 'canary_reason_const',
    clause: 'R20-18.35 canary 路径的凭据 / 转移原因随信号(injection → judge_injection)',
    edits: [
      swap(
        JR,
        '                  reason: terminationReason(ev),',
        "                  reason: 'judge_reject',",
      ),
    ],
    tests: [RED_T],
    expectRed: ['judge_canary_injection_code', D_CAN],
    mustKill: ['judge_canary_injection_code'],
  },
  {
    id: 'canary_event_dropped',
    clause: 'R21-4.4 journal 带事件(判官证据不由原因重建)',
    edits: [swap(JR, '                  event: ev,\n', '')],
    tests: [RED_T],
    expectRed: ['judge_canary_rolls_back_stops_injection_first', D_CAN],
    mustKill: ['judge_canary_rolls_back_stops_injection_first'],
  },
  {
    id: 'canary_terminal_wrong',
    clause: 'R21-4.6 canary 终止的目标终态 rolled_back',
    edits: [
      swap(
        JR,
        "                  target_terminal: 'rolled_back',",
        "                  target_terminal: 'expired',",
      ),
    ],
    tests: [RED_T],
    expectRed: ['judge_canary_rolls_back_stops_injection_first', D_CAN],
    mustKill: ['judge_canary_rolls_back_stops_injection_first'],
  },
  {
    id: 'canary_by_not_worker',
    clause: 'R21-9.5 撤销来源:judge 用 worker',
    edits: [swap(JR, "                  by: 'worker',", "                  by: 'veto',")],
    tests: [RED_T],
    expectRed: ['judge_canary_rolls_back_stops_injection_first', D_CAN],
    mustKill: ['judge_canary_rolls_back_stops_injection_first'],
  },
  {
    id: 'canary_cap_skipped',
    clause: 'R21-9.2 canary 路径先核 rollback_four_phase(不可用不写 journal / 凭据)',
    edits: [
      swap(
        JR,
        "if (!capabilityAvailable('rollback_four_phase', env.phase)) {",
        'if (env.phase < 0) {',
      ),
    ],
    tests: [RED_T],
    expectRed: ['judge_canary_phase_gate', D_CAN],
    mustKill: ['judge_canary_phase_gate'],
  },
  // ---- 只收紧:none 不转移 / 终态不评估 ----
  {
    id: 'none_also_transitions',
    clause: '只收紧:none 与无记录逐字节相同(零转移)',
    edits: [
      swap(
        JR,
        "        if (sig.kind === 'signal') {\n          const ev = judgeEventOf(sig);",
        "        if (true) {\n          const ev = judgeEventOf({ kind: 'signal', verdict: 'reject', binding_sha256: 'f'.repeat(64), judge_provenance: 'spawned' });",
      ),
    ],
    tests: [RED_T],
    expectRed: ['judge_none_', D_NONE, D_ROW, D_RED, D_FAIL],
    mustKill: ['judge_none_'],
  },
  {
    id: 'terminal_evaluated',
    clause: 'R20-18.36 只评估非终态候选(终态不再回读暂存区)',
    edits: [swap(JR, '!isTerminalLifecycle(r.lifecycle) && ', '')],
    tests: [RED_T],
    expectRed: [
      'judge_ids_filter',
      'judge_same_binding_second_tick_noop',
      'judge_after_veto_keeps_vetoed',
      D_NONE,
      D_RED,
      D_FAIL,
    ],
    mustKill: ['judge_same_binding_second_tick_noop', 'judge_after_veto_keeps_vetoed'],
  },
  {
    id: 'ids_ignored',
    clause: 'run({ids}) 只评估列出的候选(新建候选的 ids 过滤)',
    edits: [swap(JR, '(want === null || want.has(r.id))', 'true')],
    tests: [RED_T],
    expectRed: ['judge_ids_filter', D_NONE],
    mustKill: ['judge_ids_filter'],
  },
  {
    id: 'unwired_runs',
    clause: '未装配 = 空操作并报 unavailable(缺能力不缺省为通过)',
    edits: [swap(JR, '      if (evaluate === null) return UNAVAILABLE_REPORT();\n', '')],
    tests: [RED_T],
    expectRed: ['judge_unwired_blocks_promotion', D_UNW],
    mustKill: ['judge_unwired_blocks_promotion'],
  },
  // ---- 写入顺序 / judge_seen ----
  {
    id: 'row_after_transition',
    clause: 'R5 顺序:观察行在转移之前(转移已提交、行未写不会发生)',
    edits: [
      swap(
        JR,
        'if (wc !== undefined && !sameSeen(wc.judge_seen, seen)) {',
        "if (wc !== undefined && sig.kind !== 'signal' && !sameSeen(wc.judge_seen, seen)) {",
      ),
      swap(
        JR,
        '        // ④ 确认 `judge_seen`(只有行追加成功才确认;终态无需确认;重读最新工作副本只改该键)\n',
        "        if (wc !== undefined && sig.kind === 'signal') {\n          try {\n            await deps.observe(observationRow(rec, sig, ap.now().toISOString()));\n            rowWritten = true;\n          } catch {\n            rowWritten = false;\n          }\n        }\n",
      ),
    ],
    tests: [RED_T],
    expectRed: ['judge_row_before_transition', D_ROW],
    mustKill: ['judge_row_before_transition'],
  },
  {
    id: 'seen_without_row',
    clause: 'W0-27 只有行追加成功才确认 judge_seen',
    edits: [
      swap(JR, "if (rowWritten && moved !== 'terminated') {", "if (moved !== 'terminated') {"),
    ],
    tests: [RED_T],
    expectRed: ['judge_row_dropped_still_transitions', 'judge_baseline_row_once', D_ROW],
    mustKill: ['judge_row_dropped_still_transitions'],
  },
  {
    id: 'seen_marked_before_row',
    clause: 'W0-27 行失败不确认(rowWritten 在追加成功之后才置位)',
    edits: [
      swap(
        JR,
        '            await deps.observe(observationRow(rec, sig, ap.now().toISOString()));\n            rowWritten = true;\n',
        '            rowWritten = true;\n            await deps.observe(observationRow(rec, sig, ap.now().toISOString()));\n',
      ),
    ],
    tests: [RED_T],
    expectRed: ['judge_row_dropped_still_transitions', D_ROW],
    mustKill: ['judge_row_dropped_still_transitions'],
  },
  {
    id: 'seen_for_terminal',
    clause: 'W0-27 终态候选无需确认 judge_seen',
    edits: [swap(JR, "if (rowWritten && moved !== 'terminated') {", 'if (rowWritten) {')],
    tests: [RED_T],
    expectRed: ['judge_seen_not_written_for_terminal', D_ROW],
    mustKill: ['judge_seen_not_written_for_terminal'],
  },
  {
    id: 'seen_stale_copy',
    clause: 'W0-27 确认时重读最新工作副本只改该键(不用评估前的旧快照整份覆盖)',
    edits: [
      swap(
        JR,
        'const latest = (await ap.working.list()).find((w) => w.id === rec.id);',
        'const latest = wc;',
      ),
    ],
    tests: [RED_T],
    expectRed: ['judge_seen_write_uses_fresh_copy', D_ROW],
    mustKill: ['judge_seen_write_uses_fresh_copy'],
  },
  {
    id: 'seen_dedup_off',
    clause: 'W0-27 基线一行、变化才写',
    edits: [swap(JR, '!sameSeen(wc.judge_seen, seen)', 'true')],
    tests: [RED_T],
    expectRed: ['judge_baseline_row_once', 'judge_seen_binding_change_writes_row', D_ROW],
    mustKill: ['judge_baseline_row_once'],
  },
  {
    id: 'seen_ignores_binding',
    clause: 'W0-27 三元组之一:binding 不同也要写',
    edits: [swap(JR, '  a.binding === b.binding &&\n', '  true &&\n')],
    tests: [RED_T],
    expectRed: ['judge_seen_binding_change_writes_row', D_ROW],
    mustKill: ['judge_seen_binding_change_writes_row'],
  },
  {
    id: 'seen_ignores_indet',
    clause: 'W0-27 三元组之一:indeterminate 不同也要写',
    edits: [swap(JR, '  a.indeterminate === b.indeterminate;', '  true;')],
    tests: [RED_T],
    expectRed: ['judge_seen_triple_change_writes_row', D_ROW],
    mustKill: ['judge_seen_triple_change_writes_row'],
  },
  {
    id: 'seen_ignores_result',
    clause: 'W0-27 三元组之一:result 不同也要写',
    edits: [swap(JR, '  a.result === b.result &&\n', '  true &&\n')],
    tests: [RED_T],
    expectRed: ['judge_seen_triple_change_writes_row', D_ROW],
    mustKill: ['judge_seen_triple_change_writes_row'],
  },
  {
    id: 'row_failure_aborts',
    clause: 'W0-27 行被拒 → 丢行、报告、转移照做(不中断)',
    edits: [
      swap(JR, "report.deferred.push({ id: rec.id, why: 'judge_row_dropped' });", 'throw e;'),
    ],
    tests: [RED_T],
    expectRed: ['judge_row_dropped_still_transitions', D_ROW],
    mustKill: ['judge_row_dropped_still_transitions'],
  },
  // ---- 失败语义 ----
  {
    id: 'eval_error_as_clear',
    clause: 'Q1 读失败:evaluate 抛错 = 读不出(本 tick 不得增影响),不得当成「无风险」',
    edits: [
      swap(
        JR,
        '          sig = UNREADABLE;\n',
        '          sig = { ...UNREADABLE, growth: null };\n',
      ),
    ],
    tests: [RED_T],
    expectRed: ['judge_read_error_blocks_growth_not_worker', D_NONE],
    mustKill: ['judge_read_error_blocks_growth_not_worker'],
  },
  {
    id: 'block_indet_dropped',
    clause: 'Q1 unreadable / 损坏 → judge_indeterminate',
    edits: [
      swap(
        JR,
        "} else if (block === 'indeterminate' || block === 'source_gone') {",
        "} else if (block === 'source_gone') {",
      ),
    ],
    tests: [RED_T],
    expectRed: [
      'judge_read_error_blocks_growth_not_worker',
      'judge_block_table',
      'judge_mark_failed_reported_not_fatal',
      D_NONE,
      D_ROW,
    ],
    mustKill: ['judge_read_error_blocks_growth_not_worker', 'judge_block_table'],
  },
  {
    id: 'block_gone_dropped',
    clause: 'W0-27 第③类:来源 run 缺失同样拒绝本 tick 增影响',
    edits: [
      swap(
        JR,
        "} else if (block === 'indeterminate' || block === 'source_gone') {",
        "} else if (block === 'indeterminate') {",
      ),
    ],
    tests: [RED_T],
    expectRed: ['judge_block_table', D_NONE],
    mustKill: ['judge_block_table'],
  },
  {
    id: 'block_signal_dropped',
    clause: '信号未落定 → judge_signal_pending(本 tick 不得增影响)',
    edits: [swap(JR, "if (block === 'signal') {", 'if (false) {')],
    tests: [RED_T],
    expectRed: [
      'judge_phase_gate',
      'judge_unimplemented_states_refused_not_abort',
      D_RED,
      D_FAIL,
      D_CAN,
    ],
    mustKill: ['judge_phase_gate'],
  },
  {
    id: 'block_signal_when_done',
    clause: '已终止的候选不再报 pending(终止转移落定)',
    edits: [
      swap(
        JR,
        "if (moved !== 'terminated') {\n            report.blocked.push",
        'if (true) {\n            report.blocked.push',
      ),
    ],
    tests: [RED_T],
    expectRed: ['judge_reject_', 'judge_canary_rolls_back_stops_injection_first', D_RED, D_CAN],
    mustKill: ['judge_canary_rolls_back_stops_injection_first'],
  },
  {
    id: 'sealed_halts_step',
    clause: 'sealed_interval:该候选转移被拒、其余候选照常(不中断)',
    edits: [swap(JR, "if (h === 'sealed_interval') {", 'if (false) {')],
    tests: [RED_T],
    expectRed: ['judge_sealed_does_not_abort_worker', D_FAIL],
    mustKill: ['judge_sealed_does_not_abort_worker'],
  },
  {
    id: 'integrity_swallowed',
    clause: '仓库完整性失败 → halted 停步,不被逐候选容错吞掉',
    edits: [
      swap(
        JR,
        '                return stopHere(h);\n',
        "                report.deferred.push({ id: rec.id, why: 'halted_swallowed' });\n",
      ),
    ],
    tests: [RED_T],
    expectRed: [
      'judge_integrity_failure_halts_not_per_candidate',
      'judge_commit_lock_lost',
      D_FAIL,
    ],
    mustKill: ['judge_integrity_failure_halts_not_per_candidate'],
  },
  {
    id: 'halt_leaves_unblocked',
    clause: '停步时尚未处理的候选本 tick 不得增影响',
    edits: [
      swap(
        JR,
        'if (!report.blocked.some((b) => b.id === r.id)) {',
        'if (false && !report.blocked.some((b) => b.id === r.id)) {',
      ),
    ],
    tests: [RED_T],
    expectRed: [
      'judge_integrity_failure_halts_not_per_candidate',
      'judge_commit_lock_lost',
      D_FAIL,
    ],
    mustKill: ['judge_integrity_failure_halts_not_per_candidate'],
  },
  {
    id: 'lock_loss_swallowed',
    clause: '丢锁不被逐候选容错吞掉(原样上抛给 S2 的 classify)',
    edits: [swap(JR, "return c.kind !== 'fault' || c.fault.code === 'internal';", 'return false;')],
    tests: [RED_T],
    expectRed: ['judge_step_lock_lost_stops', 'judge_commit_lock_lost', D_FAIL],
    mustKill: ['judge_step_lock_lost_stops'],
  },
  // ---- 增影响侧 check 取值表(每行一条) ----
  {
    id: 'check_signal_ok',
    clause: 'check 表:signal → judge_signal_pending',
    edits: [
      swap(
        JR,
        "  signal: Object.freeze({ ok: false, code: 'judge_signal_pending' }),",
        '  signal: Object.freeze({ ok: true }),',
      ),
    ],
    tests: [RED_T],
    expectRed: ['judge_check_table', 'judge_check_fresh_each_call', D_CHECK],
    mustKill: ['judge_check_table'],
  },
  {
    id: 'check_indet_ok',
    clause: 'check 表:indeterminate(读不出 / 未装配 / 损坏)→ judge_indeterminate',
    edits: [
      swap(
        JR,
        "  indeterminate: Object.freeze({ ok: false, code: 'judge_indeterminate' }),",
        '  indeterminate: Object.freeze({ ok: true }),',
      ),
    ],
    tests: [RED_T],
    expectRed: ['judge_check_table', D_CHECK],
    mustKill: ['judge_check_table'],
  },
  {
    id: 'check_gone_ok',
    clause: 'check 表:source_gone → judge_indeterminate(W0-27 第③类)',
    edits: [
      swap(
        JR,
        "  source_gone: Object.freeze({ ok: false, code: 'judge_indeterminate' }),",
        '  source_gone: Object.freeze({ ok: true }),',
      ),
    ],
    tests: [RED_T],
    expectRed: ['judge_check_table', D_CHECK],
    mustKill: ['judge_check_table'],
  },
  {
    id: 'check_nosrc_ok',
    clause: 'check 表:no_source(有链接却报缺失 = 不变量被破坏)→ 拒绝',
    edits: [
      swap(
        JR,
        "  no_source: Object.freeze({ ok: false, code: 'judge_indeterminate' }),",
        '  no_source: Object.freeze({ ok: true }),',
      ),
    ],
    tests: [RED_T],
    expectRed: ['judge_check_table', D_CHECK],
    mustKill: ['judge_check_table'],
  },
  {
    id: 'check_clear_deny',
    clause: 'check 表:确定的 none(Q2 内容类 invalid 等)不阻增影响',
    edits: [
      swap(
        JR,
        '  clear: Object.freeze({ ok: true }),',
        "  clear: Object.freeze({ ok: false, code: 'judge_indeterminate' }),",
      ),
    ],
    tests: [RED_T],
    expectRed: [
      'judge_check_table',
      'judge_check_null_link_ok',
      'judge_check_fresh_each_call',
      D_CHECK,
    ],
    mustKill: ['judge_check_table'],
  },
  {
    id: 'check_null_link_evaluated',
    clause: '冻结契约:source_proposal 为 null / 缺失 → ok(不消费;来源缺失由 G6 另行拒绝)',
    edits: [swap(JR, '      if (link === null || link === undefined) return { ok: true };\n', '')],
    tests: [RED_T],
    expectRed: ['judge_check_null_link_ok', D_UNW],
    mustKill: ['judge_check_null_link_ok'],
  },
  {
    id: 'check_unwired_ok',
    clause: '未装配 → check 对带来源的候选恒 judge_unavailable',
    edits: [
      swap(
        JR,
        "      if (deps.evaluate === null) return { ok: false, code: 'judge_unavailable' };",
        '      if (deps.evaluate === null) return { ok: true };',
      ),
    ],
    tests: [RED_T],
    expectRed: [D_UNW],
    mustKill: [D_UNW],
  },
  {
    id: 'check_throw_as_clear',
    clause: 'Q1 check 读失败 → judge_indeterminate(绝不映射成通过)',
    edits: [
      swap(JR, '        s = UNREADABLE;\n', '        s = { ...UNREADABLE, growth: null };\n'),
    ],
    tests: [RED_T],
    expectRed: ['judge_check_throw_rejects_growth', D_CHECK],
    mustKill: ['judge_check_throw_rejects_growth'],
  },
  // ---- runPersonalStep 的 ④b 钩子 ----
  {
    id: 'hook_never_called',
    clause: 'W9 §3 挂点:评估先于 G0(④ 与 ⑤ 之间)',
    edits: [swap(STEP, 'if (pending.length > 0) {', 'if (pending.length < 0) {')],
    tests: [HOOK_T],
    expectRed: [D_EVAL, D_WAIT, D_REDUCE],
    mustKill: [D_EVAL],
  },
  {
    id: 'hook_only_created',
    clause: '往轮被拦、仍停在 proposed 的候选每轮都要重新评估(不只评本轮新建)',
    edits: [
      swap(
        STEP,
        ".filter((r) => r.lifecycle === 'proposed')\n    .sort(byId)\n    .map((r) => r.id);",
        ".filter((r) => r.lifecycle === 'proposed' && out.created.includes(r.id))\n    .sort(byId)\n    .map((r) => r.id);",
      ),
    ],
    tests: [HOOK_T],
    expectRed: ['judge_blocked_candidate_reevaluated_next_step'],
    mustKill: ['judge_blocked_candidate_reevaluated_next_step'],
  },
  {
    id: 'hook_unwired_passes',
    clause: '缺钩子(未装配)= proposed 候选本步不增影响(fail-closed)',
    edits: [
      swap(
        STEP,
        '    if (rep === null || blockedIds === null) {\n      for (const id of pending) judgeBlocked.add(id);\n    } else {',
        '    if (d.judge !== undefined && (rep === null || blockedIds === null)) {\n      for (const id of pending) judgeBlocked.add(id);\n    } else if (rep !== null && blockedIds !== null) {',
      ),
    ],
    tests: [HOOK_T],
    expectRed: ['judge_unwired_blocks_promotion', D_WAIT],
    mustKill: ['judge_unwired_blocks_promotion'],
  },
  {
    id: 'hook_unavail_passes',
    clause: '钩子报 unavailable = 新建候选本步不增影响',
    edits: [swap(STEP, '  if (r.unavailable !== false) return null;\n', '')],
    tests: [HOOK_T],
    expectRed: ['judge_unwired_blocks_promotion', D_WAIT],
    mustKill: ['judge_unwired_blocks_promotion'],
  },
  {
    id: 'hook_throw_passes',
    clause: '钩子抛错 = 新建候选本步不增影响,不当成放行',
    edits: [
      swap(
        STEP,
        "        out.effectsFailed.push('judge:run_threw');",
        "        out.effectsFailed.push('judge:run_threw');\n        rep = { halted: null, blocked: [], unavailable: false };",
      ),
    ],
    tests: [HOOK_T],
    expectRed: ['judge_unwired_blocks_promotion', D_WAIT],
    mustKill: ['judge_unwired_blocks_promotion'],
  },
  {
    id: 'hook_blocked_ignored',
    clause: '钩子报告的 blocked 候选本步不过闸增影响',
    edits: [swap(STEP, '      for (const id of blockedIds) judgeBlocked.add(id);\n', '')],
    tests: [HOOK_T],
    expectRed: ['judge_unwired_blocks_promotion', D_WAIT, D_REDUCE],
    mustKill: ['judge_unwired_blocks_promotion'],
  },
  {
    id: 'hook_blocks_red',
    clause: '只拦增影响:红闸(减影响)照常 rejected',
    edits: [
      swap(
        STEP,
        "if (outcome.kind === 'green' && judgeBlocked.has(rec.id)) {",
        'if (judgeBlocked.has(rec.id)) {',
      ),
    ],
    tests: [HOOK_T],
    expectRed: ['红闸(gate_red)对被拦的新建候选照常 rejected', D_REDUCE],
    mustKill: ['红闸(gate_red)对被拦的新建候选照常 rejected'],
  },
  {
    id: 'hook_halted_ignored',
    clause: '钩子报 halted(完整性)→ 本步中止',
    edits: [swap(STEP, '      if (rep.halted !== null) return halt(rep.halted);\n', '')],
    tests: [HOOK_T],
    expectRed: ['钩子报 halted(完整性)', D_REDUCE],
    mustKill: ['钩子报 halted(完整性)'],
  },
  {
    id: 'hook_lock_swallowed',
    clause: '钩子丢锁:rsi 锁 → halted lock_lost',
    edits: [
      swap(
        STEP,
        "        rep = await d.judge.run({ ids: pending });\n      } catch (e) {\n        if (e instanceof RsiLockError && e.kind === 'lock_lost') return halt('lock_lost');\n",
        '        rep = await d.judge.run({ ids: pending });\n      } catch (e) {\n',
      ),
    ],
    tests: [HOOK_T],
    expectRed: ['钩子抛 rsi 丢锁', D_REDUCE],
    mustKill: ['钩子抛 rsi 丢锁'],
  },
  {
    id: 'hook_personal_lock_swallowed',
    clause: '钩子丢锁:个人锁丢失原样上抛',
    edits: [
      swap(
        STEP,
        '        if ((e as { code?: unknown } | null)?.code === PERSONAL_LOCK_LOST_CODE) throw e;\n',
        '',
      ),
    ],
    tests: [HOOK_T],
    expectRed: ['钩子抛个人锁丢失', D_REDUCE],
    mustKill: ['钩子抛个人锁丢失'],
  },
];

/** 变异整表执行后由主代理回填(本块不执行变异) */
export const V1_W9B_RESULTS: readonly V1W9BResult[] = [];
