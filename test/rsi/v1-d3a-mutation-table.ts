/**
 * §21 V1 D3a 必杀变异(purge 改写私有仓库历史 + 个人 journal;contracts W0-33〔占位号〕;gc 引用语料含私有仓库记录)。
 * 执行方式同 W9b:验证机私有检出里 cp 备份 → 按锚点替换(每个锚点在对应文件里**恰好出现一次**)→ 跑 `tests` → 失败集合非空、全部命中 `expectRed`、
 * `mustKill` 每项至少命中一个、没有 skipped → cp 还原并逐文件 sha256 核对。**不用 git checkout / stash 还原**。
 * `expectRed` 是杀手测试名里的字面子串:先列本变异的专属用例名,再列所在测试文件的 describe 前缀(同一源文件的改动会连带变红同文件里的其它用例)。
 * 结果由主代理执行变异后回填 `V1_D3A_RESULTS`(实装块不执行变异,故留空)。锚点是 prettier 之后的文本。
 *
 * 不在本表的点(如实记录,不是遗漏):
 *  ①`commitPersonalRewrite` 的 `head !== spec.oldHead → cas_failed`:同一保护由后面 `update-ref <新> <旧>` 的比较交换重复给出(冗余防线,单点变异不可杀);
 *  ②`checkRewritable` 的合并提交检查:`rebuild` 里还有一道同名检查(冗余);③交接判定 `head === rec.target_tip` 与其后的祖先判定在 `head === target_tip` 时互为冗余;
 *  ④CAS 前钩子里的 `new_member` / `member_not_terminal` / `taint_changed` 复核:钩子对 `old_head` 的历史重新发现,old_head 固定,所以这些分支只在规划期之后 old_head 之内出现新内容时触发——
 *    实际由 T1/T2 的 reduced 步重新发现(用例 manual_commit_before_cas)覆盖,钩子是纵深防御,未做单点变异;
 *  ⑤`assemble-purge.ts` 的 `finalize`(删候选工作副本 / 已完成的回滚 journal)没有单测级变异,由 `inject.test.ts` 钉住注入点,行为在端到端装配用例里观察。
 */
export interface Edit {
  file: string;
  anchor: string;
  replacement: string;
}

export interface V1D3AMutation {
  id: string;
  /** 契约条款 / 该不变量 */
  clause: string;
  edits: readonly Edit[];
  /** 相对 `test/` */
  tests: readonly string[];
  expectRed: readonly string[];
  mustKill: readonly string[];
}

export interface V1D3AResult {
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

const PJ = 'src/rsi/services/purge-journal.ts';
const PE = 'src/rsi/services/purge-engine.ts';
const PP = 'src/rsi/personal/purge-port.ts';
const PG = 'src/rsi/personal/purge-git.ts';
const CM = 'src/rsi/personal/commit.ts';
const CT = 'src/contracts/rsi.ts';
const GC = 'src/reflect/gc-plan.ts';

const JT = 'rsi/purge-personal/journal-transition.test.ts';
const ET = 'rsi/purge-personal/engine.test.ts';
// rewrite-git 按主题拆成 6 个文件(单文件在验证机上 < 3 分钟,mut-run 单次 vitest 上限 600 秒)
const RGM = 'rsi/purge-personal/rewrite-git-main.test.ts'; // 主路径 / 终态 / 冻结路径是目录
const RGS = 'rsi/purge-personal/rewrite-git-stay.test.ts'; // 前提不满足 stay / rollback_pending
const RGE1 = 'rsi/purge-personal/rewrite-git-e1.test.ts'; // E1 规划期间新写入
const RGE2 = 'rsi/purge-personal/rewrite-git-e2.test.ts'; // E2 物理清理
const RGC = 'rsi/purge-personal/rewrite-git-cas.test.ts'; // CAS 与清理前的再核(伪造 / recheck / 额外引用 / 记录 blob)
const RGP = 'rsi/purge-personal/rewrite-git-physical.test.ts'; // 出口 / 入口物理对象复核
const RC = 'rsi/purge-personal/rewrite-commit.test.ts';
const CG = 'rsi/purge-personal/criteria-git.test.ts';
const GP = 'reflect/gc-personal.test.ts';

const D_EDGE = 'transition writer:唯一转换表';
const D_OWN = 'writePurgeTransition:真实写盘与所有权';
const D_STAY = 'stay 分类';
const D_CHAIN = '端口循环:先持久化后动作';
const D_PROBE = '缺省 fs 探测';
const D_MAIN = '主路径:改写 + 清理';
const D_PRE = '前提不满足';
const D_E1 = 'E1:规划期间出现新写入';
const D_E2 = 'E2 / 物理清理';
const D_CRIT = '判据 a–d';
const D_CE = '判据 e 与快照';
const D_ASSERT = 'commitPersonalRewrite 的运行时断言';
const D_GC = 'gc 引用语料含私有仓库记录';

export const V1_D3A_MUTATIONS: readonly V1D3AMutation[] = [
  // ---- journal transition writer(W0-33 第 1 条) ----
  {
    id: 'plan_gen_step_loose',
    clause: 'E1/E2 回边 plan_gen 恰好 +1',
    edits: [
      swap(
        PJ,
        "if (b.plan_gen !== a.plan_gen + 1) return 'plan_gen_step';",
        "if (b.plan_gen < a.plan_gen + 1) return 'plan_gen_step';",
      ),
    ],
    tests: [JT],
    expectRed: ['transition_writer_plan_gen_regress_rejected', D_EDGE],
    mustKill: ['transition_writer_plan_gen_regress_rejected'],
  },
  {
    id: 'plan_gen_regress_code_lost',
    // 诊断码回归:精确 +1 守卫仍会拒绝回退,所以这条只证明回退被报成专属码,不计为「放行回退」的行为变异(行为由 plan_gen_step_loose 与 stale_prev_ignored 守)
    clause: 'plan_gen 回退的专属拒绝码(诊断)',
    edits: [swap(PJ, "if (b.plan_gen < a.plan_gen) return 'plan_gen_regress';", '')],
    tests: [JT],
    expectRed: ['transition_writer_plan_gen_regress_rejected', D_EDGE],
    mustKill: ['transition_writer_plan_gen_regress_rejected'],
  },
  {
    id: 'frozen_shrink_allowed',
    clause: 'frozen 只增不减',
    edits: [swap(PJ, "if (!frozenGrows(a, b)) return 'frozen_shrink';", '')],
    tests: [JT],
    expectRed: ['transition_writer_frozen_shrink_rejected', D_EDGE],
    mustKill: ['transition_writer_frozen_shrink_rejected'],
  },
  {
    id: 'op_id_change_allowed',
    clause: '同一 journal 内 op_id 不变',
    edits: [swap(PJ, "if (next.op_id !== prev.op_id) return 'op_id_change';", '')],
    tests: [JT],
    expectRed: ['transition_writer_op_id_change_rejected', D_EDGE],
    mustKill: ['transition_writer_op_id_change_rejected'],
  },
  {
    id: 'cas_gone_absent_allowed',
    clause: 'CAS 之后私有仓库消失不是 absent(异常,不得落成合法终态)',
    edits: [
      swap(
        PJ,
        "prev.state === 'rewritten' || prev.state === 'verified' ? 'illegal_edge' : null",
        'null',
      ),
    ],
    tests: [JT],
    expectRed: ['transition_writer_illegal_edge_rejected', D_EDGE],
    mustKill: ['transition_writer_illegal_edge_rejected'],
  },
  {
    id: 'unsettled_phase_advance',
    clause: '外层仅 cleaned | absent 可进入 personal_rewritten 及其后阶段',
    edits: [swap(PJ, '    !personalSettled(next.personal)\n  ) {', '    false\n  ) {')],
    tests: [JT],
    expectRed: ['整份 journal', D_EDGE],
    mustKill: ['整份 journal'],
  },
  {
    id: 'stale_prev_ignored',
    clause:
      '所有权:盘上内容必须与调用方期望的 prev 一致(stale_plan_cannot_overwrite_new_purge_plan)',
    edits: [swap(PJ, '|| !same(cur.journal, prev)', '')],
    tests: [JT],
    expectRed: ['stale_plan_cannot_overwrite_new_purge_plan', D_OWN],
    mustKill: ['stale_plan_cannot_overwrite_new_purge_plan'],
  },
  // ---- engine(W0-33 第 1 / 5 条) ----
  {
    id: 'human_stay_swallowed',
    clause: 'stay 分类:需人处置类必须抛 purge_incomplete,暂态只返回',
    edits: [swap(PE, 'if (!isTransientStay(p.stay.code))', 'if (isTransientStay(p.stay.code))')],
    tests: [ET],
    expectRed: [
      'human_needed_stay_background_throws_purge_incomplete_safety',
      'transient_stay_does_not_throw_or_trip_breaker',
      D_STAY,
      D_PROBE,
      D_CHAIN,
    ],
    mustKill: [
      'human_needed_stay_background_throws_purge_incomplete_safety',
      'transient_stay_does_not_throw_or_trip_breaker',
    ],
  },
  {
    id: 'unwired_passes',
    clause: '有私有仓库而无端口 → 暂态 personal_unwired(不得放行信号删除)',
    edits: [swap(PE, 'return { j, stay: DEFAULT_UNWIRED };', 'return { j, stay: null };')],
    tests: [ET],
    expectRed: ['tick_with_repo_present_returns_personal_unwired_no_throw_no_breaker', D_PROBE],
    mustKill: ['tick_with_repo_present_returns_personal_unwired_no_throw_no_breaker'],
  },
  {
    id: 'probe_error_is_absent',
    clause: '缺省探测只有 ENOENT 才算 absent,其它错误 fail-closed(personal_probe_failed)',
    edits: [
      swap(
        PE,
        "code === 'ENOENT' ? 'absent' : 'unreadable'",
        "code === 'ENOENT' ? 'absent' : 'absent'",
      ),
    ],
    tests: [ET],
    expectRed: ['purge_probe_non_enoent_fails_closed', D_PROBE],
    mustKill: ['purge_probe_non_enoent_fails_closed'],
  },
  {
    id: 'next_not_validated',
    clause: '端口返回值跨信任边界:strict schema 校验,失败不信(personal_record_invalid)',
    edits: [swap(PE, 'if (!parsed.success) return { j, stay: RECORD_INVALID };', '')],
    tests: [ET],
    expectRed: ['端口返回不合规记录', D_CHAIN],
    mustKill: ['端口返回不合规记录'],
  },
  {
    id: 'recheck_constant_true',
    // 变异后 recheck 返回非布尔(&& 链的 canonicalJson 串)/ 恒真:chainPort 的 expect(recheck()).toBe(true) 与整份 journal 比较用例同样合理地变红
    clause: 'recheck:盘上 personal 被换成别的计划后必须为假',
    edits: [swap(PE, '=== canonicalJson(at)', '|| true')],
    tests: [ET],
    expectRed: [
      'recheck:计划被替换后端口能发现',
      'recheck_compares_whole_journal',
      D_PROBE,
      D_CHAIN,
    ],
    mustKill: ['recheck:计划被替换后端口能发现'],
  },
  {
    id: 'edge_hook_dropped',
    clause: '先持久化后动作:每条边落盘前经 beforeWrite 命名点',
    edits: [swap(PE, 'await deps.beforeWrite?.(`personal_${parsed.data.state}`);', '')],
    tests: [ET],
    expectRed: ['全链路', D_CHAIN],
    mustKill: ['全链路'],
  },
  // ---- purge-git(R0–R6) ----
  {
    id: 'extra_refs_ignored',
    clause: 'R0:只有 refs/heads/rsi 一个引用(其它分支 / 标签 → extra_refs,不删用户引用)',
    edits: [swap(PG, "refs.some((r) => r !== 'refs/heads/rsi')", 'false')],
    tests: [RGC, RGS],
    expectRed: [
      'extra_refs',
      'extra_ref_after_plan_blocks_cas',
      'extra_ref_after_cas_blocks_cleanup',
      D_PRE,
    ],
    mustKill: ['extra_refs'],
  },
  {
    id: 'message_not_redacted',
    clause: 'R3 / 判据 d:提交消息含 F 的 id / content_sha256 → 整条替换',
    edits: [
      swap(PG, 'messageHasMarker(rc.message, f) ? REDACTED_MESSAGE : rc.message', 'rc.message'),
    ],
    tests: [RGM],
    expectRed: ['完整驱动 → cleaned', D_MAIN, 'SHA_X 只作为内容摘要出现于记录'],
    mustKill: ['完整驱动 → cleaned'],
  },
  {
    id: 'f_paths_kept',
    clause: 'R3 / 判据 a–b:重建的树去掉 F 的全部路径',
    edits: [swap(PG, 'if (drop.has(e.path)) continue;', '')],
    tests: [RGM, RGE1, RGE2],
    expectRed: [
      '完整驱动 → cleaned',
      D_MAIN,
      D_E1,
      D_E2,
      'unknown_provenance',
      'SHA_X 只作为内容摘要出现于记录',
    ],
    mustKill: ['完整驱动 → cleaned'],
  },
  {
    id: 'author_not_verbatim',
    clause: 'R3:author / committer 行逐字复制(身份与日期不变)',
    edits: [
      swap(
        PG,
        '${rc.author}\\n${rc.committer}\\n\\n${msg}',
        'author x <x@x.invalid> 0 +0000\\n${rc.committer}\\n\\n${msg}',
      ),
    ],
    tests: [RGM],
    expectRed: ['作者 / 提交者 / 日期逐字保留', D_MAIN],
    mustKill: ['作者 / 提交者 / 日期逐字保留'],
  },
  {
    id: 'cleanup_gc_dropped',
    clause: 'R5:gc --prune=now 物理清除旧对象(判据 e)',
    edits: [swap(PG, "gitMust(git, 'gc', ['gc', '--prune=now', '--quiet']);", '')],
    tests: [RGM, RGE1, RGE2],
    expectRed: ['完整驱动 → cleaned', D_MAIN, D_E2, D_E1, 'unknown_provenance'],
    mustKill: ['完整驱动 → cleaned'],
  },
  {
    id: 'cleanup_reflog_kept',
    clause: 'R5:reflog expire --expire-unreachable=now(reflog 不得让旧对象保持可达)',
    edits: [
      swap(PG, "'--expire=now'", "'--expire=never'"),
      swap(PG, "'--expire-unreachable=now'", "'--expire-unreachable=never'"),
    ],
    tests: [RGM, RGE1, RGE2],
    expectRed: [
      '完整驱动 → cleaned',
      D_MAIN,
      D_E2,
      D_E1,
      'unknown_provenance',
      'SHA_X 只作为内容摘要出现于记录',
    ],
    mustKill: ['完整驱动 → cleaned'],
  },
  {
    id: 'still_present_blind',
    clause: '判据 e:cat-file --batch-check 仍存在的对象必须报出',
    edits: [swap(PG, "if (!line.endsWith(' missing'))", 'if (false)')],
    tests: [CG],
    expectRed: ['stillPresent', D_CE],
    mustKill: ['stillPresent'],
  },
  {
    id: 'criteria_path_dropped',
    clause: '判据 b:F 路径在任何提交的树里无条目',
    edits: [
      swap(
        PG,
        "if (drop.has(p) || underFrozenPath(p, drop)) return { kind: 'reintroduced', why: 'path' };",
        '',
      ),
    ],
    tests: [CG],
    expectRed: ['改写之后 F 路径 / F 的 id 出现在提交消息里', D_CRIT],
    mustKill: ['改写之后 F 路径 / F 的 id 出现在提交消息里'],
  },
  {
    id: 'criteria_message_dropped',
    clause: '判据 d:提交消息不含 F 的 id / content_sha256',
    edits: [
      swap(PG, "if (messageHasMarker(m, f)) return { kind: 'reintroduced', why: 'message' };", ''),
    ],
    tests: [CG],
    expectRed: ['改写之后 F 路径 / F 的 id 出现在提交消息里', D_CRIT],
    mustKill: ['改写之后 F 路径 / F 的 id 出现在提交消息里'],
  },
  {
    id: 'shared_blob_as_failure',
    clause: '判据 c 例外:共享 blob 逐条列出,不算失败(shared_blob_listed_not_failed)',
    edits: [
      swap(PG, 'shared.push({ oid, path: p });', "return { kind: 'reintroduced', why: 'object' };"),
    ],
    tests: [CG],
    expectRed: ['shared_blob_listed_not_failed', D_CRIT],
    mustKill: ['shared_blob_listed_not_failed'],
  },
  // ---- purge-port(R2 / R4 / R5–R7) ----
  {
    id: 'nonterminal_ignored',
    clause: 'R2:F 的成员在权威记录里必须是终态,否则暂态 rollback_pending',
    edits: [swap(PP, "if (pending.length > 0) return stay('rollback_pending');", '')],
    tests: [RGS],
    expectRed: ['rollback_pending:F 里有候选尚未到终态'],
    mustKill: ['rollback_pending:F 里有候选尚未到终态'],
  },
  {
    id: 'reintroduced_ignored',
    clause: 'E2:判据 a–d 失败且 HEAD 是 target_tip 后代 → 回 frozen(plan_gen+1)',
    edits: [swap(PP, "if (c.kind === 'reintroduced') {", 'if (false) {')],
    tests: [RGE2],
    expectRed: ['rewritten 之后新提交重新引入 F 路径', D_E2],
    mustKill: ['rewritten 之后新提交重新引入 F 路径'],
  },
  {
    // 真端口下 HEAD 被 reset 到旧历史时,openPersonalRepo 先以 deferred 拒绝(head.json 与 HEAD 不符),
    // 由 advance 入口的 postCas 分支报 diverged_after_rewrite;rewritten() 内的同名检查是纵深防御,真端口走不到,
    // 所以变异锚在实际生效的那一处(r5 锚在 rewritten() 内,0 条变红)。
    id: 'diverged_after_rewrite_accepted',
    clause:
      '改写之后 HEAD 既非新 tip 后代也非旧 tip → diverged_after_rewrite(不动用户引用、不自动接受)',
    edits: [
      swap(
        PP,
        "return stay(postCas ? 'diverged_after_rewrite' : 'personal_repo_diverged');",
        "return stay('personal_repo_diverged');",
      ),
    ],
    tests: [RGE2],
    expectRed: ['diverged_after_rewrite', D_E2],
    mustKill: ['diverged_after_rewrite'],
  },
  {
    id: 'replan_plan_gen_const',
    clause: 'E1:重规划 plan_gen 恰好 +1',
    edits: [swap(PP, 'plan_gen: from.plan_gen + 1,', 'plan_gen: from.plan_gen,')],
    tests: [RGE1, RGE2],
    expectRed: ['manual_commit_before_cas', D_E1, D_E2],
    mustKill: ['manual_commit_before_cas'],
  },
  {
    id: 'legacy_phase_gate_dropped',
    clause:
      '外层阶段只许在 personal 已 settled 时「推进进入」personal_rewritten 及其后;旧 journal 已在这些阶段时补跑不推进阶段',
    edits: [swap(PJ, '    next.phase !== prev.phase &&\n', '')],
    tests: [JT, ET],
    expectRed: [
      '整份 journal',
      'legacy_journal_resumes_personal_without_advancing_phase',
      D_EDGE,
      D_CHAIN,
    ],
    mustKill: ['legacy_journal_resumes_personal_without_advancing_phase'],
  },
  {
    id: 'rebuild_equality_unchecked',
    clause:
      'CAS 前独立复核 target_tip 是 rebuild(old_head, frozen) 的确定性结果(forged_target_tip_rejected_before_cas)',
    edits: [
      swap(
        PP,
        "if (again.targetTip !== rec.target_tip) return stay('personal_record_invalid');",
        '',
      ),
    ],
    tests: [RGC],
    expectRed: [
      'forged_target_tip_rejected_before_cas',
      'forged_target_tip_same_tree_rejected_before_cas',
      'CAS 与清理前的再核',
    ],
    mustKill: [
      'forged_target_tip_rejected_before_cas',
      'forged_target_tip_same_tree_rejected_before_cas',
    ],
  },
  {
    id: 'recheck_not_consulted',
    clause: 'CAS 前复核:计划仍是盘上那份(real_port_recheck_false_blocks_cas)',
    edits: [
      swap(PP, "if (!(await a.recheck())) throw new BeforeRefUpdateDenied('plan_mismatch');", ''),
    ],
    tests: [RGC],
    expectRed: ['real_port_recheck_false_blocks_cas', 'CAS 与清理前的再核'],
    mustKill: ['real_port_recheck_false_blocks_cas'],
  },
  {
    id: 'extra_ref_after_plan_ignored',
    clause: 'R0 在 CAS 前再核(extra_ref_after_plan_blocks_cas)',
    edits: [swap(PP, 'checkRewritable(git); // R0 再核:CAS', '// R0 再核:CAS')],
    tests: [RGC],
    expectRed: ['extra_ref_after_plan_blocks_cas', 'CAS 与清理前的再核'],
    mustKill: ['extra_ref_after_plan_blocks_cas'],
  },
  {
    id: 'extra_ref_before_cleanup_ignored',
    clause: 'R0 在破坏性清理(reflog expire --all)之前再核(extra_ref_after_cas_blocks_cleanup)',
    edits: [swap(PP, 'checkRewritable(git); // R0 再核:破坏性清理', '// R0 再核:破坏性清理')],
    tests: [RGC],
    expectRed: ['extra_ref_after_cas_blocks_cleanup', 'CAS 与清理前的再核'],
    mustKill: ['extra_ref_after_cas_blocks_cleanup'],
  },
  {
    id: 'physical_gate_dropped',
    clause: 'verified → cleaned 的完成门槛复核判据 a–e(verified_gate_rechecks_physical_objects)',
    edits: [
      swap(
        PP,
        'if (!verifiedOk()) return back;\n  const r = await d.cleanup.finalize',
        'if (false) return back;\n  const r = await d.cleanup.finalize',
      ),
    ],
    tests: [RGP],
    expectRed: ['verified_gate_rechecks_physical_objects', 'CAS 与清理前的再核'],
    mustKill: ['verified_gate_rechecks_physical_objects'],
  },
  {
    id: 'alias_names_dropped',
    clause: '判据 c 例外用全部路径别名判定(同一 oid 的每个路径都逐条列出,不依赖 rev-list 选的名字)',
    edits: [
      swap(
        PG,
        'const names = new Set(aliases.get(oid) ?? []);',
        'const names = new Set<string>();',
      ),
    ],
    tests: [CG],
    expectRed: ['shared_blob_listed_not_failed', D_CRIT],
    mustKill: ['shared_blob_listed_not_failed'],
  },
  {
    id: 'done_unsettled_schema_dropped',
    clause: 'done 阶段的 personal 只能是 cleaned | absent(done_with_unsettled_personal_rejected)',
    edits: [swap(CT, "j.phase === 'done' &&", "j.phase === 'never' &&")],
    tests: [JT],
    expectRed: ['done_with_unsettled_personal_rejected', 'parser:单份文档的静态有效性'],
    mustKill: ['done_with_unsettled_personal_rejected'],
  },
  {
    id: 'physical_gate_exit_dropped',
    clause: 'verified → cleaned 出口(finalize 之后)再复核判据 a–e',
    edits: [
      swap(
        PP,
        "if (!verifiedOk()) return back;\n  return { kind: 'edge', next: { ...rec, state: 'cleaned' } };",
        "if (false) return back;\n  return { kind: 'edge', next: { ...rec, state: 'cleaned' } };",
      ),
    ],
    tests: [RGP],
    expectRed: ['verified_gate_rechecks_physical_objects_after_finalize', 'CAS 与清理前的再核'],
    mustKill: ['verified_gate_rechecks_physical_objects_after_finalize'],
  },
  {
    id: 'non_utf8_path_accepted',
    clause: '路径无法无损重建(含替换字符)→ history_unclassifiable',
    edits: [swap(PG, "p.includes('\\uFFFD')", 'false')],
    tests: [CG],
    expectRed: ['non_utf8_path_unclassifiable', '路径无法无损重建'],
    mustKill: ['non_utf8_path_unclassifiable'],
  },
  {
    id: 'record_id_path_cache_hit_unchecked',
    clause: '每个 lifecycle 条目都校验记录 id 与路径(blob 缓存命中也不跳过)',
    edits: [swap(PG, '} else if (`lifecycle/${v.id}.json` !== e.path) {', '} else if (false) {')],
    tests: [RGC],
    expectRed: ['record_blob_at_other_lifecycle_path_unclassifiable', 'CAS 与清理前的再核'],
    mustKill: ['record_blob_at_other_lifecycle_path_unclassifiable'],
  },
  {
    id: 'recheck_personal_only',
    clause:
      'recheck 比较整份 journal(阶段 / keys / taint 目标 / personal),不只比 personal(recheck_compares_whole_journal)',
    edits: [
      swap(
        PE,
        'canonicalJson(cur.journal) === canonicalJson(at)',
        'canonicalJson(cur.journal.personal ?? null) === canonicalJson(at.personal ?? null)',
      ),
    ],
    tests: [ET],
    expectRed: ['recheck_compares_whole_journal', 'recheck 比较整份 journal'],
    mustKill: ['recheck_compares_whole_journal'],
  },
  {
    id: 'personal_rewritten_parser_dropped',
    clause: 'personal_rewritten 阶段的 personal 必须 settled(parser 读端也要求)',
    edits: [swap(CT, "j.phase === 'personal_rewritten' &&", "j.phase === 'never' &&")],
    tests: [JT],
    expectRed: ['personal_rewritten_requires_settled_personal', 'parser:单份文档的静态有效性'],
    mustKill: ['personal_rewritten_requires_settled_personal'],
  },
  {
    id: 'frozen_dir_path_deleted',
    clause: '冻结路径在某提交里是目录 → history_unclassifiable(不删子树)',
    edits: [
      swap(
        PG,
        'if (underFrozenPath(e.path, drop))\n        throw new PurgeHistoryError(',
        'if (false)\n        throw new PurgeHistoryError(',
      ),
    ],
    tests: [RGM],
    expectRed: ['frozen_path_is_dir_unclassifiable', '冻结路径是目录'],
    mustKill: ['frozen_path_is_dir_unclassifiable'],
  },
  {
    id: 'frozen_union_unbounded',
    clause: '并集回边的冻结集上限复核(frozen_union_overflow_detected)',
    edits: [swap(PG, 'f.ids.length <= RSI_PURGE_FROZEN_MAX.ids &&', 'true &&')],
    tests: [CG],
    expectRed: ['frozen_union_overflow_detected', '冻结集上限'],
    mustKill: ['frozen_union_overflow_detected'],
  },
  // ---- commitPersonalRewrite(W0-33 第 2 条) ----
  {
    id: 'rewrite_kind_unchecked',
    clause: '改写写者只接受 kind=purge_rewrite(不是通用写入口)',
    edits: [swap(CM, "(spec as { kind?: unknown }).kind !== 'purge_rewrite'", 'false')],
    tests: [RC],
    expectRed: ['kind 不是 purge_rewrite', D_ASSERT],
    mustKill: ['kind 不是 purge_rewrite'],
  },
  {
    id: 'rewrite_hook_optional',
    clause: '改写写者必带 beforeRefUpdate(CAS 前复核)',
    edits: [swap(CM, "typeof spec.beforeRefUpdate !== 'function'", 'false')],
    tests: [RC],
    expectRed: ['kind 不是 purge_rewrite', D_ASSERT],
    mustKill: ['kind 不是 purge_rewrite'],
  },
  {
    id: 'rewrite_tree_unchecked',
    clause: '不信调用方自述:targetTip 的真实树必须等于 targetTree',
    edits: [swap(CM, '!== spec.targetTree) {', "=== '') {")],
    tests: [RC],
    expectRed: ['targetTree 与 targetTip 的真实树不符'],
    mustKill: ['targetTree 与 targetTip 的真实树不符'],
  },
  // ---- gc 引用语料(owner 2026-12-04) ----
  {
    id: 'gc_personal_walk_removed',
    clause: 'gc 引用语料含私有仓库权威记录(gc_keeps_run_referenced_by_personal_lifecycle)',
    edits: [
      swap(GC, "await walk(path.join(home, ...PERSONAL_REPO_REL.split('/'), 'lifecycle'), 0);", ''),
    ],
    tests: [GP],
    expectRed: [
      'gc_keeps_run_referenced_by_personal_lifecycle',
      'gc_personal_corpus_unreadable_deletes_nothing',
      D_GC,
    ],
    mustKill: [
      'gc_keeps_run_referenced_by_personal_lifecycle',
      'gc_personal_corpus_unreadable_deletes_nothing',
    ],
  },
  {
    id: 'gc_home_unchecked',
    clause: 'HOME 无法确定 → GC_REFERENCE_SCAN_FAILED(不静默当作没有私有仓库)',
    edits: [swap(GC, "if (typeof home !== 'string' || !path.isAbsolute(home)) {", 'if (false) {')],
    tests: [GP],
    expectRed: ['HOME 不是绝对路径', D_GC],
    mustKill: ['HOME 不是绝对路径'],
  },
];

/** 执行后由主代理回填(实装块不执行变异) */
export const V1_D3A_RESULTS: readonly V1D3AResult[] = [];
