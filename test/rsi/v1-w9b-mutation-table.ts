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
const D_REEVAL = 'judge_blocked_candidate_reevaluated_next_step';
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
    expectRed: ['judge_none_', D_NONE, D_ROW, D_RED, D_FAIL, D_CAN],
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
    expectRed: ['judge_row_before_transition', D_ROW, D_FAIL],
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
    expectRed: [
      'judge_reject_',
      'judge_canary_rolls_back_stops_injection_first',
      D_RED,
      D_CAN,
      D_NONE,
    ],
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
      D_CAN,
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
    expectRed: [D_EVAL, D_WAIT, D_REDUCE, D_REEVAL],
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
    expectRed: ['judge_unwired_blocks_promotion', D_WAIT, D_REDUCE, D_REEVAL],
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
export const V1_W9B_RESULTS: readonly V1W9BResult[] = [
  {
    id: 'event_always_reject',
    failed: 3,
    skipped: 0,
    killedBy: [
      'proposed / shadow:信号 → rejected(只收紧) judge_wrong_code_injection:injection → 转移原因 judge_injection(不是 judge_reject);终态理由同为 judge_rejected',
      'proposed / shadow:信号 → rejected(只收紧) judge_event_shape:事件带 validated=true;injection 时 injection_suspected=true;evidence = judge:<binding>',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_injection_code:injection → 凭据原因 judge_injection',
    ],
    restored: true,
  },
  {
    id: 'event_evidence_const',
    failed: 1,
    skipped: 0,
    killedBy: [
      'proposed / shadow:信号 → rejected(只收紧) judge_event_shape:事件带 validated=true;injection 时 injection_suspected=true;evidence = judge:<binding>',
    ],
    restored: true,
  },
  {
    id: 'event_unvalidated',
    failed: 44,
    skipped: 0,
    killedBy: [
      'proposed / shadow:信号 → rejected(只收紧) judge_reject_proposed_to_rejected:reject → rejected / judge_rejected,转移原因 judge_reject',
      'proposed / shadow:信号 → rejected(只收紧) judge_reject_shadow_to_rejected:reject → rejected / judge_rejected,转移原因 judge_reject',
      'proposed / shadow:信号 → rejected(只收紧) judge_wrong_code_injection:injection → 转移原因 judge_injection(不是 judge_reject);终态理由同为 judge_rejected',
      'proposed / shadow:信号 → rejected(只收紧) judge_event_shape:事件带 validated=true;injection 时 injection_suspected=true;evidence = judge:<binding>',
      'proposed / shadow:信号 → rejected(只收紧) judge_same_binding_second_tick_noop:同一记录第二轮不再有转移条目(终态跳过,不再评估)',
      'proposed / shadow:信号 → rejected(只收紧) judge_unimplemented_states_refused_not_abort:blocked 本期引擎没有转移行 → 引擎拒绝、worker 不中断、其余候选照常',
      'proposed / shadow:信号 → rejected(只收紧) judge_unimplemented_states_refused_not_abort:adopted 本期引擎没有转移行 → 引擎拒绝、worker 不中断、其余候选照常',
      'proposed / shadow:信号 → rejected(只收紧) judge_unimplemented_states_refused_not_abort:stable 本期引擎没有转移行 → 引擎拒绝、worker 不中断、其余候选照常',
      'proposed / shadow:信号 → rejected(只收紧) judge_unimplemented_states_refused_not_abort:retiring 本期引擎没有转移行 → 引擎拒绝、worker 不中断、其余候选照常',
      'none:零转移,与无记录逐字节相同;只有读不出 / 来源 run 缺失才拦增影响 judge_read_error_blocks_growth_not_worker:evaluate 抛错 = 读不出:无转移、本 tick 不得增影响、其余候选照常、不中断',
      '观察行 / judge_seen:行在转移之前;只有行追加成功才确认;终态无需确认 judge_row_before_transition:行先于权威提交',
      '观察行 / judge_seen:行在转移之前;只有行追加成功才确认;终态无需确认 judge_seen_not_written_for_terminal:转移到终态后不确认 judge_seen',
      '观察行 / judge_seen:行在转移之前;只有行追加成功才确认;终态无需确认 judge_row_dropped_still_transitions:行写失败 → judge_row_dropped、不确认 judge_seen、转移照做',
      '观察行 / judge_seen:行在转移之前;只有行追加成功才确认;终态无需确认 judge_missing_working_copy_no_row_transition_ok:工作副本缺失 → 不写行、不确认,转移照做',
      '失败语义:逐候选继续的只有枚举集合;丢锁 / 完整性 / 权威状态不明 → halted 或上抛 judge_sealed_does_not_abort_worker:sealed_interval → 该候选 judge_sealed + judge_signal_pending,其余候选照常',
      '失败语义:逐候选继续的只有枚举集合;丢锁 / 完整性 / 权威状态不明 → halted 或上抛 judge_integrity_failure_halts_not_per_candidate:提交失败(commit_failed)→ halted,停步;之后的候选不评估且报 judge_indeterminate',
      '失败语义:逐候选继续的只有枚举集合;丢锁 / 完整性 / 权威状态不明 → halted 或上抛 judge_commit_lock_lost:提交时 rsi 丢锁 → halted lock_lost(停步,之后的候选报 judge_indeterminate);个人锁丢失原样上抛',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rolls_back_stops_injection_first:canary + reject → rolled_back;journal 先、凭据(by=worker / judge_reject)先于记录',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_injection_code:injection → 凭据原因 judge_injection',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rolling_back_reuses_txn:rolling_back 候选再来信号 → 复用在途事务,不开新 journal',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 before:journal_requested 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 journal:rollback_requested 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 enter:rollback_requested 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 done:rollback_requested 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 journal:injection_disabled 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 enter:injection_disabled 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:revocation 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:cache 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 done:injection_disabled 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 journal:static_removal_pending 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 enter:static_removal_pending 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:record_event 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:repo_removal 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 done:static_removal_pending 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 journal:rollback_complete 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 enter:rollback_complete 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:payload 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 done:rollback_complete 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 before:finish 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:record_terminal 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:effects 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 before:journal_remove 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:journal_remove 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_repo_deferred_not_fatal:私有仓库 deferred → 撤销凭据照样落盘、不中断 worker、记录已离开 canary',
    ],
    restored: true,
  },
  {
    id: 'canary_reason_const',
    failed: 1,
    skipped: 0,
    killedBy: [
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_injection_code:injection → 凭据原因 judge_injection',
    ],
    restored: true,
  },
  {
    id: 'canary_event_dropped',
    failed: 27,
    skipped: 0,
    killedBy: [
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rolls_back_stops_injection_first:canary + reject → rolled_back;journal 先、凭据(by=worker / judge_reject)先于记录',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_injection_code:injection → 凭据原因 judge_injection',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rolling_back_reuses_txn:rolling_back 候选再来信号 → 复用在途事务,不开新 journal',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 before:journal_requested 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 journal:rollback_requested 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 enter:rollback_requested 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 done:rollback_requested 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 journal:injection_disabled 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 enter:injection_disabled 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:revocation 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:cache 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 done:injection_disabled 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 journal:static_removal_pending 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 enter:static_removal_pending 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:record_event 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:repo_removal 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 done:static_removal_pending 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 journal:rollback_complete 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 enter:rollback_complete 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:payload 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 done:rollback_complete 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 before:finish 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:record_terminal 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:effects 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 before:journal_remove 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:journal_remove 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_repo_deferred_not_fatal:私有仓库 deferred → 撤销凭据照样落盘、不中断 worker、记录已离开 canary',
    ],
    restored: true,
  },
  {
    id: 'canary_terminal_wrong',
    failed: 27,
    skipped: 0,
    killedBy: [
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rolls_back_stops_injection_first:canary + reject → rolled_back;journal 先、凭据(by=worker / judge_reject)先于记录',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_injection_code:injection → 凭据原因 judge_injection',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rolling_back_reuses_txn:rolling_back 候选再来信号 → 复用在途事务,不开新 journal',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 before:journal_requested 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 journal:rollback_requested 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 enter:rollback_requested 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 done:rollback_requested 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 journal:injection_disabled 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 enter:injection_disabled 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:revocation 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:cache 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 done:injection_disabled 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 journal:static_removal_pending 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 enter:static_removal_pending 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:record_event 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:repo_removal 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 done:static_removal_pending 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 journal:rollback_complete 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 enter:rollback_complete 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:payload 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 done:rollback_complete 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 before:finish 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:record_terminal 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:effects 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 before:journal_remove 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:journal_remove 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_repo_deferred_not_fatal:私有仓库 deferred → 撤销凭据照样落盘、不中断 worker、记录已离开 canary',
    ],
    restored: true,
  },
  {
    id: 'canary_by_not_worker',
    failed: 27,
    skipped: 0,
    killedBy: [
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rolls_back_stops_injection_first:canary + reject → rolled_back;journal 先、凭据(by=worker / judge_reject)先于记录',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_injection_code:injection → 凭据原因 judge_injection',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rolling_back_reuses_txn:rolling_back 候选再来信号 → 复用在途事务,不开新 journal',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 before:journal_requested 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 journal:rollback_requested 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 enter:rollback_requested 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 done:rollback_requested 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 journal:injection_disabled 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 enter:injection_disabled 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:revocation 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:cache 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 done:injection_disabled 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 journal:static_removal_pending 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 enter:static_removal_pending 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:record_event 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:repo_removal 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 done:static_removal_pending 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 journal:rollback_complete 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 enter:rollback_complete 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:payload 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 done:rollback_complete 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 before:finish 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:record_terminal 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:effects 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 before:journal_remove 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:journal_remove 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_repo_deferred_not_fatal:私有仓库 deferred → 撤销凭据照样落盘、不中断 worker、记录已离开 canary',
    ],
    restored: true,
  },
  {
    id: 'canary_cap_skipped',
    failed: 1,
    skipped: 0,
    killedBy: [
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_phase_gate:相位 V1a(无 rollback_four_phase)→ 不写 journal / 凭据,deferred phase_not_available,judge_signal_pending',
    ],
    restored: true,
  },
  {
    id: 'none_also_transitions',
    failed: 16,
    skipped: 0,
    killedBy: [
      'proposed / shadow:信号 → rejected(只收紧) judge_wrong_code_injection:injection → 转移原因 judge_injection(不是 judge_reject);终态理由同为 judge_rejected',
      'none:零转移,与无记录逐字节相同;只有读不出 / 来源 run 缺失才拦增影响 judge_none_no_link_no_transition:权威记录 / 提交 / 效果 / 转移审计行都不变',
      'none:零转移,与无记录逐字节相同;只有读不出 / 来源 run 缺失才拦增影响 judge_none_run_gone_no_transition:权威记录 / 提交 / 效果 / 转移审计行都不变',
      'none:零转移,与无记录逐字节相同;只有读不出 / 来源 run 缺失才拦增影响 judge_none_run_excluded_no_transition:权威记录 / 提交 / 效果 / 转移审计行都不变',
      'none:零转移,与无记录逐字节相同;只有读不出 / 来源 run 缺失才拦增影响 judge_none_unreadable_no_transition:权威记录 / 提交 / 效果 / 转移审计行都不变',
      'none:零转移,与无记录逐字节相同;只有读不出 / 来源 run 缺失才拦增影响 judge_none_invalid_no_transition:权威记录 / 提交 / 效果 / 转移审计行都不变',
      'none:零转移,与无记录逐字节相同;只有读不出 / 来源 run 缺失才拦增影响 judge_none_rule_changed_no_transition:权威记录 / 提交 / 效果 / 转移审计行都不变',
      'none:零转移,与无记录逐字节相同;只有读不出 / 来源 run 缺失才拦增影响 judge_none_not_verified_no_transition:权威记录 / 提交 / 效果 / 转移审计行都不变',
      'none:零转移,与无记录逐字节相同;只有读不出 / 来源 run 缺失才拦增影响 judge_none_not_tightening_no_transition:权威记录 / 提交 / 效果 / 转移审计行都不变',
      'none:零转移,与无记录逐字节相同;只有读不出 / 来源 run 缺失才拦增影响 judge_read_error_blocks_growth_not_worker:evaluate 抛错 = 读不出:无转移、本 tick 不得增影响、其余候选照常、不中断',
      '观察行 / judge_seen:行在转移之前;只有行追加成功才确认;终态无需确认 judge_baseline_row_once:none 的基线一行,之后相同结果不再写;确认写入 judge_seen 且排在行之后',
      '观察行 / judge_seen:行在转移之前;只有行追加成功才确认;终态无需确认 judge_seen_triple_change_writes_row:结果变 / binding 变 / indeterminate 变,任一不同都再写一行',
      '观察行 / judge_seen:行在转移之前;只有行追加成功才确认;终态无需确认 judge_row_dropped_still_transitions:行写失败 → judge_row_dropped、不确认 judge_seen、转移照做',
      '观察行 / judge_seen:行在转移之前;只有行追加成功才确认;终态无需确认 judge_seen_write_uses_fresh_copy:确认时重读最新工作副本只改该键(不用评估前的旧快照整份覆盖)',
      '观察行 / judge_seen:行在转移之前;只有行追加成功才确认;终态无需确认 judge_mark_failed_reported_not_fatal:确认写失败只报告,不中断、不影响阻断',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_injection_code:injection → 凭据原因 judge_injection',
    ],
    restored: true,
  },
  {
    id: 'terminal_evaluated',
    failed: 3,
    skipped: 0,
    killedBy: [
      'proposed / shadow:信号 → rejected(只收紧) judge_same_binding_second_tick_noop:同一记录第二轮不再有转移条目(终态跳过,不再评估)',
      'none:零转移,与无记录逐字节相同;只有读不出 / 来源 run 缺失才拦增影响 judge_ids_filter:只评估 ids 列出的非终态候选;终态不评估',
      '失败语义:逐候选继续的只有枚举集合;丢锁 / 完整性 / 权威状态不明 → halted 或上抛 judge_after_veto_keeps_vetoed:候选已被凭据 / 记录终止(终态)→ 不再评估、不覆盖终态理由',
    ],
    restored: true,
  },
  {
    id: 'ids_ignored',
    failed: 1,
    skipped: 0,
    killedBy: [
      'none:零转移,与无记录逐字节相同;只有读不出 / 来源 run 缺失才拦增影响 judge_ids_filter:只评估 ids 列出的非终态候选;终态不评估',
    ],
    restored: true,
  },
  {
    id: 'unwired_runs',
    failed: 2,
    skipped: 0,
    killedBy: [
      '未装配:与缺省槽同一份「不可用」共享契约 判决槽共享契约(不可用状态):真实现(evaluate = null) run:报告 unavailable=true(让调用方看得见「判决没做」)',
      '未装配:与缺省槽同一份「不可用」共享契约 judge_unwired_blocks_promotion:未装配时 run 不读仓库、不写任何东西;报告过运行期校验',
    ],
    restored: true,
  },
  {
    id: 'row_after_transition',
    failed: 4,
    skipped: 0,
    killedBy: [
      '观察行 / judge_seen:行在转移之前;只有行追加成功才确认;终态无需确认 judge_row_before_transition:行先于权威提交',
      '观察行 / judge_seen:行在转移之前;只有行追加成功才确认;终态无需确认 judge_seen_binding_change_writes_row:同结果、binding 换了(`--replace` 一类)也再写一行;binding 不变不写',
      '观察行 / judge_seen:行在转移之前;只有行追加成功才确认;终态无需确认 judge_row_dropped_still_transitions:行写失败 → judge_row_dropped、不确认 judge_seen、转移照做',
      '失败语义:逐候选继续的只有枚举集合;丢锁 / 完整性 / 权威状态不明 → halted 或上抛 judge_step_lock_lost_stops:个人锁丢失(PersonalLockLost)/ rsi 锁丢失 → 原样上抛(S2 的 classify 处置),不被逐候选容错吞掉',
    ],
    restored: true,
  },
  {
    id: 'seen_without_row',
    failed: 2,
    skipped: 0,
    killedBy: [
      '观察行 / judge_seen:行在转移之前;只有行追加成功才确认;终态无需确认 judge_baseline_row_once:none 的基线一行,之后相同结果不再写;确认写入 judge_seen 且排在行之后',
      '观察行 / judge_seen:行在转移之前;只有行追加成功才确认;终态无需确认 judge_row_dropped_still_transitions:行写失败 → judge_row_dropped、不确认 judge_seen、转移照做',
    ],
    restored: true,
  },
  {
    id: 'seen_marked_before_row',
    failed: 1,
    skipped: 0,
    killedBy: [
      '观察行 / judge_seen:行在转移之前;只有行追加成功才确认;终态无需确认 judge_row_dropped_still_transitions:行写失败 → judge_row_dropped、不确认 judge_seen、转移照做',
    ],
    restored: true,
  },
  {
    id: 'seen_for_terminal',
    failed: 1,
    skipped: 0,
    killedBy: [
      '观察行 / judge_seen:行在转移之前;只有行追加成功才确认;终态无需确认 judge_seen_not_written_for_terminal:转移到终态后不确认 judge_seen',
    ],
    restored: true,
  },
  {
    id: 'seen_stale_copy',
    failed: 1,
    skipped: 0,
    killedBy: [
      '观察行 / judge_seen:行在转移之前;只有行追加成功才确认;终态无需确认 judge_seen_write_uses_fresh_copy:确认时重读最新工作副本只改该键(不用评估前的旧快照整份覆盖)',
    ],
    restored: true,
  },
  {
    id: 'seen_dedup_off',
    failed: 2,
    skipped: 0,
    killedBy: [
      '观察行 / judge_seen:行在转移之前;只有行追加成功才确认;终态无需确认 judge_baseline_row_once:none 的基线一行,之后相同结果不再写;确认写入 judge_seen 且排在行之后',
      '观察行 / judge_seen:行在转移之前;只有行追加成功才确认;终态无需确认 judge_seen_binding_change_writes_row:同结果、binding 换了(`--replace` 一类)也再写一行;binding 不变不写',
    ],
    restored: true,
  },
  {
    id: 'seen_ignores_binding',
    failed: 1,
    skipped: 0,
    killedBy: [
      '观察行 / judge_seen:行在转移之前;只有行追加成功才确认;终态无需确认 judge_seen_binding_change_writes_row:同结果、binding 换了(`--replace` 一类)也再写一行;binding 不变不写',
    ],
    restored: true,
  },
  {
    id: 'seen_ignores_indet',
    failed: 1,
    skipped: 0,
    killedBy: [
      '观察行 / judge_seen:行在转移之前;只有行追加成功才确认;终态无需确认 judge_seen_triple_change_writes_row:结果变 / binding 变 / indeterminate 变,任一不同都再写一行',
    ],
    restored: true,
  },
  {
    id: 'seen_ignores_result',
    failed: 1,
    skipped: 0,
    killedBy: [
      '观察行 / judge_seen:行在转移之前;只有行追加成功才确认;终态无需确认 judge_seen_triple_change_writes_row:结果变 / binding 变 / indeterminate 变,任一不同都再写一行',
    ],
    restored: true,
  },
  {
    id: 'row_failure_aborts',
    failed: 1,
    skipped: 0,
    killedBy: [
      '观察行 / judge_seen:行在转移之前;只有行追加成功才确认;终态无需确认 judge_row_dropped_still_transitions:行写失败 → judge_row_dropped、不确认 judge_seen、转移照做',
    ],
    restored: true,
  },
  {
    id: 'eval_error_as_clear',
    failed: 1,
    skipped: 0,
    killedBy: [
      'none:零转移,与无记录逐字节相同;只有读不出 / 来源 run 缺失才拦增影响 judge_read_error_blocks_growth_not_worker:evaluate 抛错 = 读不出:无转移、本 tick 不得增影响、其余候选照常、不中断',
    ],
    restored: true,
  },
  {
    id: 'block_indet_dropped',
    failed: 3,
    skipped: 0,
    killedBy: [
      'none:零转移,与无记录逐字节相同;只有读不出 / 来源 run 缺失才拦增影响 judge_block_table:unreadable / run_gone → judge_indeterminate;其余 none 不拦(含 run_excluded / rule_changed / invalid / not_verified / not_tightening)',
      'none:零转移,与无记录逐字节相同;只有读不出 / 来源 run 缺失才拦增影响 judge_read_error_blocks_growth_not_worker:evaluate 抛错 = 读不出:无转移、本 tick 不得增影响、其余候选照常、不中断',
      '观察行 / judge_seen:行在转移之前;只有行追加成功才确认;终态无需确认 judge_mark_failed_reported_not_fatal:确认写失败只报告,不中断、不影响阻断',
    ],
    restored: true,
  },
  {
    id: 'block_gone_dropped',
    failed: 1,
    skipped: 0,
    killedBy: [
      'none:零转移,与无记录逐字节相同;只有读不出 / 来源 run 缺失才拦增影响 judge_block_table:unreadable / run_gone → judge_indeterminate;其余 none 不拦(含 run_excluded / rule_changed / invalid / not_verified / not_tightening)',
    ],
    restored: true,
  },
  {
    id: 'block_signal_dropped',
    failed: 7,
    skipped: 0,
    killedBy: [
      'proposed / shadow:信号 → rejected(只收紧) judge_phase_gate:相位 V0 → 引擎拒绝(phase_not_available),不转移、不中断;信号未落定 → judge_signal_pending',
      'proposed / shadow:信号 → rejected(只收紧) judge_unimplemented_states_refused_not_abort:blocked 本期引擎没有转移行 → 引擎拒绝、worker 不中断、其余候选照常',
      'proposed / shadow:信号 → rejected(只收紧) judge_unimplemented_states_refused_not_abort:adopted 本期引擎没有转移行 → 引擎拒绝、worker 不中断、其余候选照常',
      'proposed / shadow:信号 → rejected(只收紧) judge_unimplemented_states_refused_not_abort:stable 本期引擎没有转移行 → 引擎拒绝、worker 不中断、其余候选照常',
      'proposed / shadow:信号 → rejected(只收紧) judge_unimplemented_states_refused_not_abort:retiring 本期引擎没有转移行 → 引擎拒绝、worker 不中断、其余候选照常',
      '失败语义:逐候选继续的只有枚举集合;丢锁 / 完整性 / 权威状态不明 → halted 或上抛 judge_sealed_does_not_abort_worker:sealed_interval → 该候选 judge_sealed + judge_signal_pending,其余候选照常',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_phase_gate:相位 V1a(无 rollback_four_phase)→ 不写 journal / 凭据,deferred phase_not_available,judge_signal_pending',
    ],
    restored: true,
  },
  {
    id: 'block_signal_when_done',
    failed: 4,
    skipped: 0,
    killedBy: [
      'proposed / shadow:信号 → rejected(只收紧) judge_reject_proposed_to_rejected:reject → rejected / judge_rejected,转移原因 judge_reject',
      'proposed / shadow:信号 → rejected(只收紧) judge_reject_shadow_to_rejected:reject → rejected / judge_rejected,转移原因 judge_reject',
      'none:零转移,与无记录逐字节相同;只有读不出 / 来源 run 缺失才拦增影响 judge_read_error_blocks_growth_not_worker:evaluate 抛错 = 读不出:无转移、本 tick 不得增影响、其余候选照常、不中断',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rolls_back_stops_injection_first:canary + reject → rolled_back;journal 先、凭据(by=worker / judge_reject)先于记录',
    ],
    restored: true,
  },
  {
    id: 'sealed_halts_step',
    failed: 1,
    skipped: 0,
    killedBy: [
      '失败语义:逐候选继续的只有枚举集合;丢锁 / 完整性 / 权威状态不明 → halted 或上抛 judge_sealed_does_not_abort_worker:sealed_interval → 该候选 judge_sealed + judge_signal_pending,其余候选照常',
    ],
    restored: true,
  },
  {
    id: 'integrity_swallowed',
    failed: 2,
    skipped: 0,
    killedBy: [
      '失败语义:逐候选继续的只有枚举集合;丢锁 / 完整性 / 权威状态不明 → halted 或上抛 judge_integrity_failure_halts_not_per_candidate:提交失败(commit_failed)→ halted,停步;之后的候选不评估且报 judge_indeterminate',
      '失败语义:逐候选继续的只有枚举集合;丢锁 / 完整性 / 权威状态不明 → halted 或上抛 judge_commit_lock_lost:提交时 rsi 丢锁 → halted lock_lost(停步,之后的候选报 judge_indeterminate);个人锁丢失原样上抛',
    ],
    restored: true,
  },
  {
    id: 'halt_leaves_unblocked',
    failed: 25,
    skipped: 0,
    killedBy: [
      '失败语义:逐候选继续的只有枚举集合;丢锁 / 完整性 / 权威状态不明 → halted 或上抛 judge_integrity_failure_halts_not_per_candidate:提交失败(commit_failed)→ halted,停步;之后的候选不评估且报 judge_indeterminate',
      '失败语义:逐候选继续的只有枚举集合;丢锁 / 完整性 / 权威状态不明 → halted 或上抛 judge_commit_lock_lost:提交时 rsi 丢锁 → halted lock_lost(停步,之后的候选报 judge_indeterminate);个人锁丢失原样上抛',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 before:journal_requested 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 journal:rollback_requested 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 enter:rollback_requested 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 done:rollback_requested 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 journal:injection_disabled 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 enter:injection_disabled 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:revocation 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:cache 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 done:injection_disabled 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 journal:static_removal_pending 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 enter:static_removal_pending 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:record_event 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:repo_removal 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 done:static_removal_pending 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 journal:rollback_complete 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 enter:rollback_complete 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:payload 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 done:rollback_complete 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 before:finish 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:record_terminal 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:effects 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 before:journal_remove 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
      'canary / rolling_back:四段回滚,journal 带事件 judge_canary_rollback_crash_each_step:崩溃点 after:journal_remove 之后重跑 → 收敛到 rolled_back,凭据只一条,终态效果只落一次',
    ],
    restored: true,
  },
  {
    id: 'lock_loss_swallowed',
    failed: 1,
    skipped: 0,
    killedBy: [
      '失败语义:逐候选继续的只有枚举集合;丢锁 / 完整性 / 权威状态不明 → halted 或上抛 judge_step_lock_lost_stops:个人锁丢失(PersonalLockLost)/ rsi 锁丢失 → 原样上抛(S2 的 classify 处置),不被逐候选容错吞掉',
    ],
    restored: true,
  },
  {
    id: 'check_signal_ok',
    failed: 2,
    skipped: 0,
    killedBy: [
      '增影响侧:check 的取值表 judge_check_table:signal',
      '增影响侧:check 的取值表 judge_check_fresh_each_call:每次现算(不缓存):先 signal 后 none → 第二次 ok',
    ],
    restored: true,
  },
  {
    id: 'check_indet_ok',
    failed: 2,
    skipped: 0,
    killedBy: [
      '增影响侧:check 的取值表 judge_check_table:unreadable',
      '增影响侧:check 的取值表 judge_check_throw_rejects_growth:evaluate 抛错 → judge_indeterminate;经 checkJudgeGrowth 的抛错 / 超时 / 非法值也收敛成拒绝',
    ],
    restored: true,
  },
  {
    id: 'check_gone_ok',
    failed: 1,
    skipped: 0,
    killedBy: ['增影响侧:check 的取值表 judge_check_table:run_gone'],
    restored: true,
  },
  {
    id: 'check_nosrc_ok',
    failed: 1,
    skipped: 0,
    killedBy: ['增影响侧:check 的取值表 judge_check_table:no_link(防御:有链接却报 no_link)'],
    restored: true,
  },
  {
    id: 'check_clear_deny',
    failed: 6,
    skipped: 0,
    killedBy: [
      '增影响侧:check 的取值表 judge_check_table:run_excluded',
      '增影响侧:check 的取值表 judge_check_table:invalid(内容类)',
      '增影响侧:check 的取值表 judge_check_table:rule_changed',
      '增影响侧:check 的取值表 judge_check_table:not_verified',
      '增影响侧:check 的取值表 judge_check_table:not_tightening',
      '增影响侧:check 的取值表 judge_check_fresh_each_call:每次现算(不缓存):先 signal 后 none → 第二次 ok',
    ],
    restored: true,
  },
  {
    id: 'check_null_link_evaluated',
    failed: 2,
    skipped: 0,
    killedBy: [
      '增影响侧:check 的取值表 judge_check_null_link_ok:source_proposal 为 null / 缺失 → ok(冻结契约:null = 不消费),且不调 evaluate',
      '未装配:与缺省槽同一份「不可用」共享契约 判决槽共享契约(不可用状态):真实现(evaluate = null) check:source_proposal 为 null / 缺失 → ok(契约:null = 不消费;来源缺失由 evaluateGrowth 的 G6 另行拒绝)',
    ],
    restored: true,
  },
  {
    id: 'check_unwired_ok',
    failed: 1,
    skipped: 0,
    killedBy: [
      '未装配:与缺省槽同一份「不可用」共享契约 判决槽共享契约(不可用状态):真实现(evaluate = null) check:带 source_proposal 的记录 → 拒绝(judge_unavailable 或 judge_indeterminate),绝不是 ok',
    ],
    restored: true,
  },
  {
    id: 'check_throw_as_clear',
    failed: 1,
    skipped: 0,
    killedBy: [
      '增影响侧:check 的取值表 judge_check_throw_rejects_growth:evaluate 抛错 → judge_indeterminate;经 checkJudgeGrowth 的抛错 / 超时 / 非法值也收敛成拒绝',
    ],
    restored: true,
  },
  {
    id: 'hook_never_called',
    failed: 13,
    skipped: 0,
    killedBy: [
      'judge_new_candidate_evaluated_before_g0 钩子在闸之前被调用,带上全部 proposed 的 id;放行时候选照常过闸进 shadow(对照)',
      '未放行 → 新建候选本步不增影响(green 不转移;闸事实只读,照常计算以便红闸仍能收紧),不改状态,不 halt judge_unwired_blocks_promotion:钩子报 blocked',
      '未放行 → 新建候选本步不增影响(green 不转移;闸事实只读,照常计算以便红闸仍能收紧),不改状态,不 halt judge_unwired_blocks_promotion:钩子报 unavailable',
      '未放行 → 新建候选本步不增影响(green 不转移;闸事实只读,照常计算以便红闸仍能收紧),不改状态,不 halt judge_unwired_blocks_promotion:钩子抛错',
      '未放行 → 新建候选本步不增影响(green 不转移;闸事实只读,照常计算以便红闸仍能收紧),不改状态,不 halt judge_unwired_blocks_promotion:报告畸形(空对象)',
      '未放行 → 新建候选本步不增影响(green 不转移;闸事实只读,照常计算以便红闸仍能收紧),不改状态,不 halt judge_unwired_blocks_promotion:报告畸形(blocked 里没有 id)',
      '未放行 → 新建候选本步不增影响(green 不转移;闸事实只读,照常计算以便红闸仍能收紧),不改状态,不 halt judge_unwired_blocks_promotion:报告畸形(halted 是未知字符串)',
      '未放行 → 新建候选本步不增影响(green 不转移;闸事实只读,照常计算以便红闸仍能收紧),不改状态,不 halt judge_unwired_blocks_promotion:缺钩子(未装配)',
      '未放行 → 新建候选本步不增影响(green 不转移;闸事实只读,照常计算以便红闸仍能收紧),不改状态,不 halt 钩子抛错记 effectsFailed(judge:run_threw),不吞;被拦的候选记 growthDenied(judge_blocked)',
      'judge_blocked_candidate_reevaluated_next_step 上一步被拦、仍停在 proposed 的候选:下一步没有新建也照样先评估;仍被拦 → 仍不过闸;放行后才进 shadow',
      '减影响不受影响;halted / 丢锁照常中止 钩子报 halted(完整性)→ runPersonalStep halted 同值,不过闸',
      '减影响不受影响;halted / 丢锁照常中止 钩子抛 rsi 丢锁 → halted lock_lost',
      '减影响不受影响;halted / 丢锁照常中止 钩子抛个人锁丢失(PersonalLockLost)→ 原样上抛,不当成钩子故障继续',
    ],
    restored: true,
  },
  {
    id: 'hook_only_created',
    failed: 1,
    skipped: 0,
    killedBy: [
      'judge_blocked_candidate_reevaluated_next_step 上一步被拦、仍停在 proposed 的候选:下一步没有新建也照样先评估;仍被拦 → 仍不过闸;放行后才进 shadow',
    ],
    restored: true,
  },
  {
    id: 'hook_unwired_passes',
    failed: 1,
    skipped: 0,
    killedBy: [
      '未放行 → 新建候选本步不增影响(green 不转移;闸事实只读,照常计算以便红闸仍能收紧),不改状态,不 halt judge_unwired_blocks_promotion:缺钩子(未装配)',
    ],
    restored: true,
  },
  {
    id: 'hook_unavail_passes',
    failed: 1,
    skipped: 0,
    killedBy: [
      '未放行 → 新建候选本步不增影响(green 不转移;闸事实只读,照常计算以便红闸仍能收紧),不改状态,不 halt judge_unwired_blocks_promotion:钩子报 unavailable',
    ],
    restored: true,
  },
  {
    id: 'hook_throw_passes',
    failed: 2,
    skipped: 0,
    killedBy: [
      '未放行 → 新建候选本步不增影响(green 不转移;闸事实只读,照常计算以便红闸仍能收紧),不改状态,不 halt judge_unwired_blocks_promotion:钩子抛错',
      '未放行 → 新建候选本步不增影响(green 不转移;闸事实只读,照常计算以便红闸仍能收紧),不改状态,不 halt 钩子抛错记 effectsFailed(judge:run_threw),不吞;被拦的候选记 growthDenied(judge_blocked)',
    ],
    restored: true,
  },
  {
    id: 'hook_blocked_ignored',
    failed: 2,
    skipped: 0,
    killedBy: [
      '未放行 → 新建候选本步不增影响(green 不转移;闸事实只读,照常计算以便红闸仍能收紧),不改状态,不 halt judge_unwired_blocks_promotion:钩子报 blocked',
      'judge_blocked_candidate_reevaluated_next_step 上一步被拦、仍停在 proposed 的候选:下一步没有新建也照样先评估;仍被拦 → 仍不过闸;放行后才进 shadow',
    ],
    restored: true,
  },
  {
    id: 'hook_blocks_red',
    failed: 1,
    skipped: 0,
    killedBy: [
      '减影响不受影响;halted / 丢锁照常中止 红闸(gate_red)对被拦的新建候选照常 rejected(只拦增影响的 green)',
    ],
    restored: true,
  },
  {
    id: 'hook_halted_ignored',
    failed: 1,
    skipped: 0,
    killedBy: [
      '减影响不受影响;halted / 丢锁照常中止 钩子报 halted(完整性)→ runPersonalStep halted 同值,不过闸',
    ],
    restored: true,
  },
  {
    id: 'hook_lock_swallowed',
    failed: 1,
    skipped: 0,
    killedBy: ['减影响不受影响;halted / 丢锁照常中止 钩子抛 rsi 丢锁 → halted lock_lost'],
    restored: true,
  },
  {
    id: 'hook_personal_lock_swallowed',
    failed: 1,
    skipped: 0,
    killedBy: [
      '减影响不受影响;halted / 丢锁照常中止 钩子抛个人锁丢失(PersonalLockLost)→ 原样上抛,不当成钩子故障继续',
    ],
    restored: true,
  },
];
