/**
 * §21 V1 D3a 必杀变异(purge 改写私有仓库历史 + 个人 journal;contracts W0-33;gc 引用语料含私有仓库记录)。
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
 *  ⑤`assemble-purge.ts` 的 `finalize`(删候选工作副本 / 已完成的回滚 journal):生产装配的删除边界与写点丢锁由 `finalize-assembly.test.ts` 钉住(变异 finalize_*),注入点由 `inject.test.ts` 钉住;
 *  ⑥-b `checkCriteria` 里「可达却没有精确路径别名 → reintroduced」的 fail-closed 分支:别名取自同一批提交的树,与 rev-list 可达集一致,没有可造的用例,不做单点变异;
 *  ⑥验收 1 的补充不变量见表尾(R5 每轮现读 tip / 锁、`update-ref -d --no-deref`、快照含 reflog 旧侧、gc 祖先逐级、外层阶段受检推进、`commitPersonalRewrite` 别名导入);未做单点变异的:
 *    · `writePurgeTransition` 的 `assertHeld` 与 `writePurgeJournal` 内的 `assertLockBelongs` 互为冗余,journal 持久化写点丢锁用 `engine-phase-writer.test.ts` 的遍历用例钉住行为,不做单点变异;
 *    · R5 清理后的「授权绑定快照」复核(`s1.tip !== tip || checkRewritable(git) !== tip`、E2 前的快照再取)只存在于同步段内,没有可确定性复现的注入缝(只有外部并发 git 能打进去),不做单点变异;
 *    · `gc-plan.ts` 祖先 lstat 的「非 ENOENT 读错误」分支,没有可移植的用例造出(权限类错误依赖运行身份),只有符号链接 / 非目录 / ENOENT 三类被钉住。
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
const AP = 'src/rsi/assemble-purge.ts';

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
const LIN = 'rsi/purge-personal/criteria-lineage.test.ts'; // E2 换代沿用冻结路径 / 共享别名不解析显示名
const GP = 'reflect/gc-personal.test.ts';
const GA = 'reflect/gc-personal-ancestors.test.ts';
const FT = 'rsi/purge-personal/rewrite-git-fresh-tip.test.ts'; // R5 每轮现读 tip / 伪引用不解引用
const LL = 'rsi/purge-personal/lock-lost.test.ts'; // 各写点丢锁
const FA = 'rsi/purge-personal/finalize-assembly.test.ts'; // 生产 finalize 的删除边界与丢锁
const EPW = 'rsi/purge-personal/engine-phase-writer.test.ts'; // 外层阶段受检推进
const CRS = 'rsi/purge-personal/criteria-reflog-sides.test.ts'; // 快照含 reflog 旧侧
const ARCH = 'rsi/d1b2/growth-sinks-arch.test.ts';
const INJ = 'rsi/purge-personal/inject.test.ts';
// 第 12 轮(W0-33 第 9 条;验收评审 2 的返工):按主题分文件,单文件在验证机上 < 3 分钟
const RMR = 'rsi/purge-personal/retro-missing-record.test.ts'; // 高 1:记录缺失不是终态证明
const RLA = 'rsi/purge-personal/retro-live-alias.test.ts'; // 高 2 + E2 不可修复别名
const RES = 'rsi/purge-personal/retro-empty-subtree.test.ts'; // 空子树
const RKP = 'rsi/purge-personal/retro-keep-pack.test.ts'; // .keep pack 留住旧提交
const RCR = 'rsi/purge-personal/retro-criteria.test.ts'; // 补扫消息提交 / commit OID / 判据 b 目录条目 / sha 沿用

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
    // r12 之后 R5 前补扫不再排除 tip 活 OID:往冻结路径写**新内容**的用例被补扫接走(回 frozen),到不了判据——杀手改为**同一份字节**(OID 已在 F 内)
    tests: [RGE2],
    expectRed: ['rewritten 之后新提交以相同字节重新引入 F 路径', D_E2],
    mustKill: ['rewritten 之后新提交以相同字节重新引入 F 路径'],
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
    // 验收 1 高 1:R0 现在每一轮(含重试轮)都在循环内做,并返回现读的 tip;去掉它 = 清理前不核引用集合
    edits: [
      swap(
        PP,
        'const tip = checkRewritable(git); // R0:清理之前',
        "const tip = revParse(git, 'refs/heads/rsi^{commit}') as string; // R0:清理之前",
      ),
    ],
    tests: [RGC, FT],
    expectRed: [
      'extra_ref_after_cas_blocks_cleanup',
      'rewritten_retry_round_redoes_r0',
      'CAS 与清理前的再核',
    ],
    mustKill: ['extra_ref_after_cas_blocks_cleanup', 'rewritten_retry_round_redoes_r0'],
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
    edits: [swap(PG, 'const names = aliases.get(oid);', 'const names = new Set<string>();')],
    tests: [CG],
    expectRed: ['shared_blob_listed_not_failed', D_CRIT],
    mustKill: ['shared_blob_listed_not_failed'],
  },
  {
    id: 'discover_prior_paths_dropped',
    clause: 'E2 换代沿用旧一代冻结路径:后继提交写在冻结路径上的新 blob 进 F.oids(判据 e)',
    edits: [
      swap(PG, 'const paths = new Set<string>(keep.paths);', 'const paths = new Set<string>();'),
    ],
    tests: [LIN],
    expectRed: [
      'e2_successor_blob_on_frozen_path_enters_oids',
      'discover_keeps_prior_paths',
      'E2 换代沿用旧冻结路径',
    ],
    // r13:R5 前补扫(第 9 条②)会独立把后继 blob 收进 F,e2_successor_… 对本变异不再必红;仍列 expectRed
    mustKill: ['discover_keeps_prior_paths'],
  },
  {
    id: 'r5_reflog_only_oids_unchecked',
    clause: 'R5 清掉 reflog 之前把只被 reflog 引用的后继提交在冻结路径上的新 OID 并入 F(换代)',
    edits: [swap(PP, 'if (extra.length > 0) {', 'if (extra.length < 0) {')],
    tests: [LIN],
    expectRed: ['reflog_only_successor_blob_enters_oids_before_cleanup', 'E2 换代沿用旧冻结路径'],
    mustKill: ['reflog_only_successor_blob_enters_oids_before_cleanup'],
  },
  {
    id: 'reflog_only_scan_not_lenient',
    clause:
      'R5 前的补收是只读查询:无法无损表示的路径跳过,不抛 history_unclassifiable(重建层的无损校验保留)',
    edits: [swap(PG, 'treeEntries(git, c.oid, true)', 'treeEntries(git, c.oid)')],
    tests: [LIN],
    expectRed: ['uncovered_scan_skips_gitlinks_lossy_paths_and_empty_frozen'],
    mustKill: ['uncovered_scan_skips_gitlinks_lossy_paths_and_empty_frozen'],
  },
  {
    id: 'reflog_only_scan_takes_gitlinks',
    clause: 'R5 前的补收只取 blob(gitlink 的 OID 不是本仓库对象)',
    edits: [swap(PG, "e.type === 'blob' && drop.has(e.path)", 'drop.has(e.path)')],
    tests: [LIN],
    expectRed: ['uncovered_scan_skips_gitlinks_lossy_paths_and_empty_frozen'],
    mustKill: ['uncovered_scan_skips_gitlinks_lossy_paths_and_empty_frozen'],
  },
  {
    id: 'rev_list_display_name_trusted',
    clause:
      '共享别名只用 ls-tree -z 的精确路径;rev-list --objects 的有损显示名(换行处截断)不参与判定',
    edits: [
      swap(
        PG,
        'const names = aliases.get(oid);',
        "const names = new Set(aliases.get(oid) ?? []);\n    names.add(sp < 0 ? '' : line.slice(sp + 1));",
      ),
    ],
    tests: [LIN],
    expectRed: [
      'shared_alias_with_newline_path_not_reintroduced',
      'shared_alias_with_leading_newline_path',
      '共享别名不解析有损显示名',
    ],
    mustKill: [
      'shared_alias_with_newline_path_not_reintroduced',
      'shared_alias_with_leading_newline_path',
    ],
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
    // 两处同时去掉:`rebuild` 用 `ls-tree -r -t`,冻结路径上的目录条目先被「树条目」分支拦下,叶子分支的 `underFrozenPath` 是冗余纵深
    // (r12 之前只有叶子分支;只去掉其中一处,另一处照样拦住,单点变异不可杀 = 等价变异)——所以双编辑才是「目录条目检查整体失效」
    id: 'frozen_dir_path_deleted',
    clause:
      '冻结路径在某提交里是目录 → history_unclassifiable(不删子树;树条目分支与叶子分支两道检查)',
    edits: [
      swap(PG, 'if (drop.has(e.path) || underFrozenPath(e.path, drop))', 'if (false)'),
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
    edits: [swap(GC, "if (present) await walk(path.join(cur, 'lifecycle'), 0);", '')],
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
  // ---- 验收 1(2026-12-05 主代理验收,aebb258):R5 每轮现读 tip / 锁、不解引用、快照旧侧、gc 祖先、阶段受检推进、别名导入 ----
  {
    id: 'r5_retry_skips_r0',
    clause: '快照变化重试的第 2 轮重新做 R0(新增引用 → extra_refs,不清掉新分支的 reflog)',
    edits: [
      swap(
        PP,
        'const tip = checkRewritable(git); // R0:清理之前',
        "const tip = i === 0 ? checkRewritable(git) : (revParse(git, 'refs/heads/rsi^{commit}') as string); // R0:清理之前",
      ),
    ],
    tests: [FT],
    expectRed: ['rewritten_retry_round_redoes_r0'],
    mustKill: ['rewritten_retry_round_redoes_r0'],
  },
  {
    id: 'diverged_after_rewrite_inner_accepted',
    // rewritten() 内每轮对**现读 tip** 的祖先判定(入口 postCas 那条由 diverged_after_rewrite_accepted 钉住);「入口 ready 但非后代」只有这一处能拦
    clause: '每轮清理前现读 tip 必须是 target_tip 或其后代,否则 diverged_after_rewrite 且不清理',
    edits: [
      swap(
        PP,
        'if (tip !== rec.target_tip && !isAncestor(git, rec.target_tip, tip)) {',
        'if (false) {',
      ),
    ],
    tests: [FT, RGE2],
    expectRed: [
      'rewritten_entry_ready_but_not_descendant',
      'rewritten_moved_ref_after_entry_no_cleanup',
    ],
    mustKill: [
      'rewritten_entry_ready_but_not_descendant',
      'rewritten_moved_ref_after_entry_no_cleanup',
    ],
  },
  {
    id: 'e2_old_head_stale',
    clause: 'E2 的 old_head 取本轮现读且已验证的 tip(不是入口 HEAD / target_tip)',
    edits: [
      swap(
        PP,
        'return replan(rec, discover(git, [tip], a.taintRuns, rec.frozen).frozen, tip);',
        'return replan(rec, discover(git, [tip], a.taintRuns, rec.frozen).frozen, rec.target_tip);',
      ),
    ],
    // 同上:新内容的杀手走补扫的 replan(下一条变异 prescan_replan_old_head_stale 钉它),判据的 E2 分支由同一份字节的用例钉住
    tests: [FT, RGE2],
    expectRed: ['rewritten_e2_old_head_is_fresh_tip_same_bytes', D_E2],
    mustKill: ['rewritten_e2_old_head_is_fresh_tip_same_bytes'],
  },
  {
    id: 'prescan_replan_old_head_stale',
    clause: 'R5 前补扫换代的 old_head 取本轮现读且已验证的 tip(不是入口 HEAD / target_tip)',
    edits: [
      swap(
        PP,
        'return replan(rec, { ids: [], paths: [], oids: extra, shas: [] }, tip);',
        'return replan(rec, { ids: [], paths: [], oids: extra, shas: [] }, rec.target_tip);',
      ),
    ],
    tests: [FT],
    expectRed: ['rewritten_e2_old_head_is_fresh_tip:'],
    mustKill: ['rewritten_e2_old_head_is_fresh_tip:'],
  },
  {
    id: 'r5_lock_assert_dropped',
    clause: 'R5 清理写点之前复核两把锁(每一轮)',
    edits: [
      swap(PP, 'await assertLocks(locks); // R5 写点之前;与下面的读、清理之间没有异步间隙', ''),
    ],
    tests: [LL],
    expectRed: ['r5_lock_lost_rsi', 'r5_lock_lost_personal'],
    mustKill: ['r5_lock_lost_rsi', 'r5_lock_lost_personal'],
  },
  {
    id: 'r5_personal_assert_dropped',
    clause: 'R5 写点前复核 personal 锁',
    edits: [swap(PP, 'await locks.personal.assertHeld();', '')],
    tests: [LL],
    expectRed: ['r5_lock_lost_personal'],
    mustKill: ['r5_lock_lost_personal'],
  },
  {
    id: 'r5_rsi_assert_dropped',
    clause: 'R5 写点前复核 rsi 锁',
    edits: [swap(PP, 'if (locks.rsi !== undefined) await locks.rsi.assertHeld();', '')],
    tests: [LL],
    expectRed: ['r5_lock_lost_rsi'],
    mustKill: ['r5_lock_lost_rsi'],
  },
  {
    id: 'lock_lost_swallowed',
    clause: '丢锁(RsiLockError lock_lost)原样上抛,不得降级成 stay',
    edits: [
      swap(
        PP,
        "if (e instanceof PersonalGitError) return stay('history_unclassifiable');\n        throw e;",
        "if (e instanceof PersonalGitError) return stay('history_unclassifiable');\n        if (e instanceof RsiLockError) return stay('lock_busy');\n        throw e;",
      ),
    ],
    tests: [LL],
    expectRed: [
      'cas_lock_lost_rsi',
      'cas_lock_lost_personal',
      'r5_lock_lost_rsi',
      'r5_lock_lost_personal',
      'finalize_lock_lost_propagates',
    ],
    mustKill: ['cas_lock_lost_rsi', 'r5_lock_lost_rsi', 'finalize_lock_lost_propagates'],
  },
  {
    id: 'cas_post_hook_lock_unchecked',
    clause: 'CAS:beforeRefUpdate 钩子(async 现读)之后到 update-ref 之间再复核锁',
    edits: [
      swap(CM, 'await assertLocks(ctx); // 钩子是 async 现读:它之后到 update-ref 之间不得丢锁', ''),
    ],
    tests: [LL],
    expectRed: ['cas_lock_lost_rsi', 'cas_lock_lost_personal'],
    mustKill: ['cas_lock_lost_rsi', 'cas_lock_lost_personal'],
  },
  {
    id: 'finalize_personal_lock_not_passed',
    clause: 'R7:端口把真实的 personal 锁句柄交给 finalize',
    edits: [
      swap(
        PP,
        '{ rsi: a.held.rsi, personal: lock }',
        '{ rsi: a.held.rsi, personal: { assertHeld: async () => undefined } as never }',
      ),
    ],
    tests: [LL],
    expectRed: ['finalize_receives_both_real_handles'],
    mustKill: ['finalize_receives_both_real_handles'],
  },
  {
    id: 'finalize_candidate_delete_unasserted',
    clause: 'R7 删候选工作副本之前复核两把锁',
    edits: [
      swap(
        AP,
        'await assertBoth(held); // 每个删除写点之前(紧贴删除,在异步形状读取之后):丢锁 → 原样上抛,该文件不删',
        '',
      ),
    ],
    tests: [FA],
    expectRed: [
      'finalize_lost_before_first_copy',
      'finalize_lost_between_copies',
      'finalize_lost_before_txn_remove',
      'finalize_personal_lock_alone_is_enough',
    ],
    mustKill: ['finalize_lost_before_first_copy', 'finalize_lost_between_copies'],
  },
  {
    id: 'finalize_txn_delete_unasserted',
    clause: 'R7 删已完成回滚 journal 之前复核两把锁(list / read 有异步间隙)',
    edits: [swap(AP, 'await assertBoth(held); // list / read 都有异步间隙:删之前再复核', '')],
    tests: [FA],
    expectRed: ['finalize_lost_before_txn_remove'],
    mustKill: ['finalize_lost_before_txn_remove'],
  },
  {
    id: 'finalize_candidate_shape_unchecked',
    clause: 'R7 删候选副本是单文件边界:路径上是目录 / 符号链接 → fail-closed,不递归删除',
    edits: [swap(AP, "if (shape !== 'file') throw new RsiLockError('state_dir_unsafe');", '')],
    tests: [FA],
    expectRed: ['finalize_refuses_non_regular_candidate_path'],
    mustKill: ['finalize_refuses_non_regular_candidate_path'],
  },
  {
    id: 'finalize_candidates_dir_unchecked',
    clause: 'R7:`candidates/` 本身必须是真实目录(符号链接 → 删除会落到别处)',
    edits: [
      swap(
        AP,
        "if (dshape !== 'dir' && dshape !== 'missing') throw new RsiLockError('state_dir_unsafe');",
        '',
      ),
    ],
    tests: [FA],
    expectRed: ['finalize_refuses_symlinked_candidates_dir'],
    mustKill: ['finalize_refuses_symlinked_candidates_dir'],
  },
  {
    id: 'finalize_personal_unchecked',
    clause: 'R7 的删除写点复核 personal 锁(不只 rsi 锁)',
    edits: [swap(AP, 'await held.personal.assertHeld();', '')],
    tests: [FA],
    expectRed: ['finalize_personal_lock_alone_is_enough'],
    mustKill: ['finalize_personal_lock_alone_is_enough'],
  },
  {
    id: 'finalize_deletes_non_f_txns',
    clause: 'R7 只删 F 的回滚 journal(非 F 的已完成 journal 保留)',
    edits: [swap(AP, 'if (!want.has(t.value.candidate_id)) continue;', '')],
    tests: [FA],
    expectRed: ['finalize_deletes_only_f_copies_and_completed_txns'],
    mustKill: ['finalize_deletes_only_f_copies_and_completed_txns'],
  },
  {
    id: 'finalize_deletes_incomplete_txns',
    clause: 'R7 只删已完成(rollback_complete)的回滚 journal;未完成 = pending,不删',
    edits: [swap(AP, "if (t.value.phase === 'rollback_complete') {", 'if (true) {')],
    tests: [FA],
    expectRed: ['finalize_deletes_only_f_copies_and_completed_txns'],
    mustKill: ['finalize_deletes_only_f_copies_and_completed_txns'],
  },
  {
    id: 'cleanup_update_ref_derefs',
    clause: 'R5 删伪引用不解引用(符号 ORIG_HEAD → refs/heads/rsi 不得删掉真分支)',
    edits: [
      swap(
        PG,
        "git.run(['update-ref', '-d', '--no-deref', ref])",
        "git.run(['update-ref', '-d', ref])",
      ),
    ],
    tests: [FT],
    expectRed: ['cleanup_symref_orig_head_keeps_branch'],
    mustKill: ['cleanup_symref_orig_head_keeps_branch'],
  },
  {
    id: 'snapshot_roots_new_side_only',
    clause: 'R6 快照根集合含 reflog 条目两侧(旧侧可达的含 F 提交不得漏检)',
    edits: [swap(PG, 'for (const h of sides) roots.add(h);', '')],
    tests: [CRS],
    expectRed: ['snapshot_roots_include_reflog_old_side'],
    mustKill: ['snapshot_roots_include_reflog_old_side'],
  },
  {
    id: 'gc_ancestor_symlink_ignored',
    clause: 'gc 私有语料路径的祖先逐级核对:符号链接(含悬空)/ 非目录 → GC_REFERENCE_SCAN_FAILED',
    edits: [
      swap(
        GC,
        "if (!st.isDirectory() || st.isSymbolicLink()) return scanFail('私有仓库路径不是真实目录');",
        '',
      ),
    ],
    tests: [GA],
    expectRed: ['gc_personal_ancestor_not_real_dir_deletes_nothing'],
    mustKill: ['gc_personal_ancestor_not_real_dir_deletes_nothing'],
  },
  {
    id: 'gc_ancestor_enoent_as_failure',
    clause: 'gc 私有语料路径的祖先明确 ENOENT = 没有私有仓库(不是失败;对照)',
    edits: [swap(GC, 'present = false;', "return scanFail('私有仓库路径不存在');")],
    tests: [GA, GP],
    expectRed: ['gc_personal_ancestor_enoent_is_no_corpus', '对照:无私有仓库(ENOENT)'],
    mustKill: ['gc_personal_ancestor_enoent_is_no_corpus'],
  },
  {
    id: 'phase_skip_allowed',
    clause:
      'transition writer 拒绝外层阶段向前跳级(唯一例外 tainted → signals_rewritten 且无 personal 键)',
    edits: [swap(PJ, "return 'phase_skip';", 'return null;')],
    tests: [EPW],
    expectRed: ['phase_forward_skip_rejected'],
    mustKill: ['phase_forward_skip_rejected'],
  },
  {
    id: 'engine_set_phase_unchecked',
    clause: '引擎的外层阶段推进经受检入口(stale_prev),不直接 writePurgeJournal',
    edits: [
      swap(
        PE,
        'await writePurgeTransition(ctx, lock, prev, j, hooks);',
        'await writePurgeJournal(ctx, lock, j, hooks);',
      ),
    ],
    tests: [EPW],
    expectRed: ['engine_set_phase_is_checked_writer'],
    mustKill: ['engine_set_phase_is_checked_writer'],
  },
  {
    id: 'rewrite_writer_alias_import',
    clause: '唯一改写写者:src/rsi/** 不得有 commitPersonalRewrite 的具名 import 别名(架构门)',
    edits: [
      swap(
        PG,
        "import { createHash } from 'node:crypto';",
        "import { createHash } from 'node:crypto';\nimport { commitPersonalRewrite as rewriteAlias } from './commit.js';\nexport const rewriteAliasProbe = rewriteAlias;",
      ),
    ],
    tests: [ARCH],
    expectRed: ['D3a:改写写者 commitPersonalRewrite'],
    mustKill: ['D3a:改写写者 commitPersonalRewrite'],
  },
  // ---- 第 12 轮:被清除内容不可读回的闭集判据(W0-33 第 9 条) ----
  {
    id: 'missing_record_as_terminal',
    clause: '第 9 条①:head 树里缺记录不得直接当作终态(历史里仍有版本时取离 head 最近的版本判终态)',
    edits: [swap(PP, ' ?? latestRecordBlob(git, head, id)', '')],
    tests: [RMR],
    expectRed: [
      'missing_record_with_nonterminal_history_not_rewritten',
      '高 1:权威记录缺失不是「已到终态」的证明',
    ],
    mustKill: ['missing_record_with_nonterminal_history_not_rewritten'],
  },
  {
    id: 'latest_record_picks_oldest',
    clause: '第 9 条①:缺记录时判的是离 head 最近的版本,不是最老的版本',
    edits: [
      swap(
        PG,
        "const out = gitMust(git, 'rev-list', ['rev-list', head, '--', path], { readOnly: true });\n  for (const c of out.split('\\n').filter((x) => x !== '')) {",
        "const out = gitMust(git, 'rev-list', ['rev-list', head, '--', path], { readOnly: true });\n  for (const c of out\n    .split('\\n')\n    .filter((x) => x !== '')\n    .reverse()) {",
      ),
    ],
    tests: [RMR],
    expectRed: [
      'missing_record_with_nonterminal_history_not_rewritten',
      '高 1:权威记录缺失不是「已到终态」的证明',
    ],
    mustKill: ['missing_record_with_nonterminal_history_not_rewritten'],
  },
  {
    id: 'reflog_only_live_blob_excluded',
    clause: '第 9 条②:R5 前补扫不排除 tip 里仍活着的 OID(「tip 里活着」不能代替共享分类)',
    edits: [
      swap(
        PP,
        '...uncoveredFrozenPathOids(git, roots, rec.frozen),',
        "...uncoveredFrozenPathOids(git, roots, rec.frozen).filter(\n        (o) => !git.run(['ls-tree', '-r', tip], { readOnly: true }).stdout.includes(o),\n      ),",
      ),
    ],
    tests: [RLA, LIN],
    expectRed: [
      'reflog_only_blob_alive_at_ordinary_path_reported_shared',
      'reflog_only_blob_alive_at_lifecycle_path_not_completed',
      'reflog_only_copy_of_live_blob_replans',
      '高 2:reflog-only 提交写到冻结路径的 blob',
      'E2 换代沿用旧冻结路径',
    ],
    mustKill: [
      'reflog_only_blob_alive_at_ordinary_path_reported_shared',
      'reflog_only_blob_alive_at_lifecycle_path_not_completed',
    ],
  },
  {
    id: 'unrepairable_alias_replans',
    clause: '第 9 条④:不可修复别名在同一 tip 上固定停留,不涨 plan_gen、不换代',
    edits: [swap(PP, "if (c.unrepairable === true) return stay('history_unclassifiable');", '')],
    tests: [RLA, LIN],
    expectRed: [
      'e2_unrepairable_lifecycle_alias_stays_without_new_generation',
      'reflog_only_blob_alive_at_lifecycle_path_not_completed',
      'reflog_only_copy_of_live_blob_replans',
      '中:E2 不可修复的别名不空转',
      '高 2:reflog-only 提交写到冻结路径的 blob',
      'E2 换代沿用旧冻结路径',
    ],
    mustKill: [
      'e2_unrepairable_lifecycle_alias_stays_without_new_generation',
      'reflog_only_blob_alive_at_lifecycle_path_not_completed',
    ],
  },
  {
    id: 'lifecycle_alias_misclassified',
    clause: '第 9 条④:经非 F 的 lifecycle 路径可达 = 不可修复(别名分类不得把它当共享)',
    edits: [
      swap(
        PG,
        'if (isLifecyclePath(p) && !drop.has(p)) {',
        'if (isLifecyclePath(p) && drop.has(p)) {',
      ),
    ],
    tests: [RLA],
    expectRed: [
      'e2_unrepairable_lifecycle_alias_stays_without_new_generation',
      'reflog_only_blob_alive_at_lifecycle_path_not_completed',
      '中:E2 不可修复的别名不空转',
      '高 2:reflog-only 提交写到冻结路径的 blob',
    ],
    mustKill: [
      'e2_unrepairable_lifecycle_alias_stays_without_new_generation',
      'reflog_only_blob_alive_at_lifecycle_path_not_completed',
    ],
  },
  {
    id: 'marker_commit_oids_not_frozen',
    clause: '第 9 条③:R1 发现时消息含 F 标识的原提交 OID 并入 frozen.oids(判据 e 物理检查)',
    edits: [swap(PG, 'for (const o of markerCommits(git, roots, { ids, shas })) oids.add(o);', '')],
    tests: [RKP],
    // R5 前补扫会把仍被 reflog 持有的旧提交补回 F,所以原杀手(reflog 仍在)杀不死它;R1 冻结只在「改写之后 reflog 已清空」时才是唯一防线
    expectRed: [
      'redacted_commit_kept_by_keep_pack_after_reflog_expired_is_gc_incomplete',
      '中:旧提交消息经 .keep pack 留存',
    ],
    mustKill: ['redacted_commit_kept_by_keep_pack_after_reflog_expired_is_gc_incomplete'],
  },
  {
    id: 'prescan_marker_commits_dropped',
    clause: '第 9 条③:R5 前补扫把只被 reflog 持有、消息含 F 标识的提交并入 F',
    edits: [swap(PP, '...uncoveredMarkerCommits(git, roots, rec.frozen),', '')],
    tests: [RCR],
    expectRed: [
      'reflog_only_marker_commit_kept_by_keep_pack_is_gc_incomplete',
      'R5 前补扫:reflog-only 的消息含 F 标识的提交',
    ],
    mustKill: ['reflog_only_marker_commit_kept_by_keep_pack_is_gc_incomplete'],
  },
  {
    id: 'discover_prior_shas_dropped',
    clause:
      '第 9 条③:discover 沿用旧一代 content_sha256(记录被改写移除后仍能认出只含旧 sha 的提交)',
    edits: [swap(PG, 'new Set<string>(keep.shas ?? [])', 'new Set<string>()')],
    tests: [RCR],
    expectRed: [
      'discover_keeps_prior_shas_for_marker_commits',
      'discover 沿用旧一代的 content_sha256',
    ],
    mustKill: ['discover_keeps_prior_shas_for_marker_commits'],
  },
  {
    id: 'commit_oid_type_unchecked',
    clause: '第 9 条③:既无路径别名又不是 commit 的 F oid → history_unclassifiable(类型封口)',
    edits: [
      swap(
        PG,
        "if (t !== 'commit') throw new PurgeHistoryError('history_unclassifiable', 'oid_type');",
        '',
      ),
    ],
    tests: [RCR],
    expectRed: [
      'alias_less_non_commit_oid_is_unclassifiable',
      '判据 c 对 commit OID / 判据 b 对目录条目',
    ],
    mustKill: ['alias_less_non_commit_oid_is_unclassifiable'],
  },
  {
    id: 'commit_oid_ignored_by_criteria_c',
    clause: '第 9 条③:F.oids 里的 commit OID 仍可达 → reintroduced(object),不进共享分类',
    edits: [
      swap(
        PG,
        '      objectBack = true;\n      continue;\n    }\n    // 不可修复优先',
        '      continue;\n    }\n    // 不可修复优先',
      ),
    ],
    tests: [RCR],
    expectRed: [
      'commit_oid_reachable_is_reintroduced_object_not_shared',
      '判据 c 对 commit OID / 判据 b 对目录条目',
    ],
    mustKill: ['commit_oid_reachable_is_reintroduced_object_not_shared'],
  },
  {
    id: 'scan_tree_entries_dropped',
    clause: '第 9 条⑤:判据 b 把冻结路径上的目录 / 空子树条目也算作条目',
    edits: [swap(PG, 'treeEntries(git, c.oid, false, true)', 'treeEntries(git, c.oid)')],
    tests: [RCR],
    expectRed: [
      'criteria_b_sees_empty_tree_on_frozen_path',
      '判据 c 对 commit OID / 判据 b 对目录条目',
      'lifecycle_subtree_entry_unclassifiable', // 同一不变量:扫描看不到树条目
    ],
    mustKill: ['criteria_b_sees_empty_tree_on_frozen_path'],
  },
  {
    id: 'rebuild_trees_not_listed',
    clause: '第 9 条⑤:R3 的树读取包含目录条目(ls-tree -r -t)——空子树不再「看不见」',
    edits: [
      swap(
        PG,
        'const ents = treeEntries(git, oid, false, true);',
        'const ents = treeEntries(git, oid);',
      ),
    ],
    tests: [RES],
    expectRed: [
      'frozen_empty_subtree_rejected',
      'unrelated_empty_subtree_preserved',
      'rebuild_direct_empty_subtrees',
      '中:空 git 子树',
    ],
    mustKill: [
      'frozen_empty_subtree_rejected',
      'unrelated_empty_subtree_preserved',
      'rebuild_direct_empty_subtrees',
    ],
  },
  {
    id: 'frozen_tree_entry_unchecked',
    clause: '第 9 条⑤:冻结路径本身(或其下)是树条目(含空树)→ history_unclassifiable',
    edits: [
      swap(
        PG,
        'if (drop.has(e.path) || underFrozenPath(e.path, drop))\n          throw new PurgeHistoryError',
        'if (false)\n          throw new PurgeHistoryError',
      ),
    ],
    tests: [RES],
    expectRed: ['frozen_empty_subtree_rejected', 'rebuild_direct_empty_subtrees', '中:空 git 子树'],
    mustKill: ['frozen_empty_subtree_rejected', 'rebuild_direct_empty_subtrees'],
  },
  {
    id: 'empty_tree_not_kept',
    clause: '第 9 条⑤:无关路径上原本就是空树的条目原样保留',
    edits: [
      swap(PG, "if (!hasChild.has(e.path)) dirOf(root, e.path.split('/')).keepEmpty = true;", ''),
    ],
    tests: [RES],
    expectRed: [
      'unrelated_empty_subtree_preserved',
      'rebuild_direct_empty_subtrees',
      '中:空 git 子树',
    ],
    mustKill: ['unrelated_empty_subtree_preserved', 'rebuild_direct_empty_subtrees'],
  },
  {
    id: 'emptied_parent_kept',
    clause: '第 9 条⑤:因删除 F 路径而变空的父目录仍按现状消失(不是「原本空树」)',
    edits: [
      swap(
        PG,
        "if (!hasChild.has(e.path)) dirOf(root, e.path.split('/')).keepEmpty = true;",
        "dirOf(root, e.path.split('/')).keepEmpty = true;",
      ),
    ],
    tests: [RCR],
    expectRed: [
      'emptied_parent_dir_still_vanishes',
      'discover 沿用旧一代的 content_sha256;变空的父目录仍消失',
    ],
    mustKill: ['emptied_parent_dir_still_vanishes'],
  },
  {
    id: 'lifecycle_tree_entry_accepted',
    clause: '第 9 条⑤:lifecycle/ 下出现任何子树条目(含空树)→ 扫描 history_unclassifiable',
    edits: [
      swap(
        PG,
        "`lifecycle/` 下不许有任何子树\n        if (e.path.startsWith('lifecycle/')) {",
        '`lifecycle/` 下不许有任何子树\n        if (false) {',
      ),
    ],
    tests: [RCR],
    expectRed: ['lifecycle_subtree_entry_unclassifiable', 'discover 沿用旧一代的 content_sha256'],
    mustKill: ['lifecycle_subtree_entry_unclassifiable'],
  },
  {
    id: 'assemble_purge_imported_outside_entries',
    clause:
      '注入门:src/** 全量反查 assemble-purge 的调用方(任何新增调用方 = 红,不只看四个入口的闭包)',
    edits: [
      swap(
        GC,
        "import { RunIdSchema } from '../contracts/common.js';",
        "import { RunIdSchema } from '../contracts/common.js';\nimport '../rsi/assemble-purge.js';",
      ),
    ],
    tests: [INJ],
    // 同一不变量的另一处断言:tick / worker / purge-engine 的闭包不含 assemble-purge(把它塞进 gc-plan 的 import 链,这条闭包断言一并变红)
    expectRed: ['谁 import assemble-purge(src/** 全量反查', 'purge_callers_inject_personal_port'],
    mustKill: ['谁 import assemble-purge(src/** 全量反查'],
  },
  // ---- 第 13 轮:第 1 代里「历史从未出现」不是「已被前一代改写移除」的证明(验收 3 前必补) ----
  {
    id: 'record_never_seen_accepted',
    clause:
      '第 9 条①(第 13 轮收紧):第 1 代、F 的候选记录在 head 可达历史里从未出现 → history_unclassifiable(不放行)',
    edits: [
      swap(
        PP,
        "if (!afterRewrite) throw new PurgeHistoryError('history_unclassifiable', 'record_never_seen');",
        "if (false) throw new PurgeHistoryError('history_unclassifiable', 'record_never_seen');",
      ),
    ],
    tests: [RMR],
    expectRed: [
      'first_generation_record_never_in_history_stays',
      '高 1:权威记录缺失不是「已到终态」的证明',
    ],
    mustKill: ['first_generation_record_never_in_history_stays'],
  },
  {
    // CAS 前钩子里的同一复核是纵深防御(规划期之后 old_head 固定,R2 已按同一口径放行 / 拦下),不做单点变异
    id: 'after_rewrite_flag_always_true',
    clause:
      '第 9 条①(第 13 轮收紧;W0-40第 8 条改取 rewritten_once):「已发生过改写」的前提取自 journal 的 rewritten_once,不是恒真',
    edits: [
      swap(
        PP,
        'nonTerminal(git, head, rec.frozen.ids, rec.rewritten_once === true)',
        'nonTerminal(git, head, rec.frozen.ids, true)',
      ),
    ],
    tests: [RMR],
    expectRed: [
      'first_generation_record_never_in_history_stays',
      '高 1:权威记录缺失不是「已到终态」的证明',
    ],
    mustKill: ['first_generation_record_never_in_history_stays'],
  },
];

/** 执行后由主代理回填(实装块不执行变异) */
export const V1_D3A_RESULTS: readonly V1D3AResult[] = [
  {
    id: 'plan_gen_step_loose',
    failed: 1,
    skipped: 0,
    killedBy: [
      'transition writer:唯一转换表(纯判定) transition_writer_plan_gen_regress_rejected / 步长 / 普通边不得改 plan_gen',
    ],
    restored: true,
  },
  {
    id: 'plan_gen_regress_code_lost',
    failed: 1,
    skipped: 0,
    killedBy: [
      'transition writer:唯一转换表(纯判定) transition_writer_plan_gen_regress_rejected / 步长 / 普通边不得改 plan_gen',
    ],
    restored: true,
  },
  {
    id: 'frozen_shrink_allowed',
    failed: 1,
    skipped: 0,
    killedBy: [
      'transition writer:唯一转换表(纯判定) transition_writer_frozen_shrink_rejected / 普通边不得改 frozen、old_head、target_tip、快照',
    ],
    restored: true,
  },
  {
    id: 'op_id_change_allowed',
    failed: 1,
    skipped: 0,
    killedBy: [
      'transition writer:唯一转换表(纯判定) transition_writer_op_id_change_rejected:同一 journal 里 op_id 不变',
    ],
    restored: true,
  },
  {
    id: 'cas_gone_absent_allowed',
    failed: 1,
    skipped: 0,
    killedBy: [
      'transition writer:唯一转换表(纯判定) transition_writer_illegal_edge_rejected:禁止的边与终态之后的任何边',
    ],
    restored: true,
  },
  {
    id: 'unsettled_phase_advance',
    failed: 1,
    skipped: 0,
    killedBy: [
      'transition writer:唯一转换表(纯判定) 整份 journal:identity 不得变;阶段不得回退;personal 不得被删;未 settled 不得进入 personal_rewritten 及其后',
    ],
    restored: true,
  },
  {
    id: 'stale_prev_ignored',
    failed: 1,
    skipped: 0,
    killedBy: [
      'writePurgeTransition:真实写盘与所有权 合法转换落盘;盘上内容不是调用方期望的 prev → stale_prev,不覆盖(stale_plan_cannot_overwrite_new_purge_plan)',
    ],
    restored: true,
  },
  {
    id: 'human_stay_swallowed',
    failed: 9,
    skipped: 0,
    killedBy: [
      '缺省 fs 探测(未注入端口) tick_with_repo_present_returns_personal_unwired_no_throw_no_breaker:有仓库而无端口 → 暂态 stay,返回不抛,journal 原样,后续阶段未执行',
      '缺省 fs 探测(未注入端口) 无 personal 键的旧 journal 停在 signals_rewritten:有仓库时在 done 之前补跑(不因阶段下标跳过),而不是放行',
      '缺省 fs 探测(未注入端口) legacy_journal_resumes_personal_without_advancing_phase:旧 journal 停在 signals_rewritten / indexed 且有私有仓库 → 端口补跑到 cleaned,外层阶段不被改写,之后正常完成',
      '缺省 fs 探测(未注入端口) purge_probe_non_enoent_fails_closed:lstat 报 ENOENT 之外的错误 → 需人处置类 personal_probe_failed(抛 purge_incomplete),不当 absent',
      '端口循环:先持久化后动作 端口返回不合规记录 → personal_record_invalid(需人处置,抛),journal 原样',
      '端口循环:先持久化后动作 端口从 CAS 之后的相位续做:record 带入(rewritten),引擎不重置',
      'stay 分类 transient_stay_does_not_throw_or_trip_breaker:暂态 stay 返回结果,journal 原样,后续阶段未执行',
      'stay 分类 human_needed_stay_background_throws_purge_incomplete_safety:需人处置 stay 抛 PurgeStayError(reason=purge_incomplete),journal 原样',
      'stay 分类 lock_busy_stays_without_journal_change:stay 之后盘上 journal 与进入前逐字一致',
    ],
    restored: true,
  },
  {
    id: 'unwired_passes',
    failed: 3,
    skipped: 0,
    killedBy: [
      '缺省 fs 探测(未注入端口) tick_with_repo_present_returns_personal_unwired_no_throw_no_breaker:有仓库而无端口 → 暂态 stay,返回不抛,journal 原样,后续阶段未执行',
      '缺省 fs 探测(未注入端口) 无 personal 键的旧 journal 停在 signals_rewritten:有仓库时在 done 之前补跑(不因阶段下标跳过),而不是放行',
      '缺省 fs 探测(未注入端口) legacy_journal_resumes_personal_without_advancing_phase:旧 journal 停在 signals_rewritten / indexed 且有私有仓库 → 端口补跑到 cleaned,外层阶段不被改写,之后正常完成',
    ],
    restored: true,
  },
  {
    id: 'probe_error_is_absent',
    failed: 1,
    skipped: 0,
    killedBy: [
      '缺省 fs 探测(未注入端口) purge_probe_non_enoent_fails_closed:lstat 报 ENOENT 之外的错误 → 需人处置类 personal_probe_failed(抛 purge_incomplete),不当 absent',
    ],
    restored: true,
  },
  {
    id: 'next_not_validated',
    failed: 1,
    skipped: 0,
    killedBy: [
      '端口循环:先持久化后动作 端口返回不合规记录 → personal_record_invalid(需人处置,抛),journal 原样',
    ],
    restored: true,
  },
  {
    id: 'recheck_constant_true',
    failed: 6,
    skipped: 0,
    killedBy: [
      '缺省 fs 探测(未注入端口) tick_with_repo_present_returns_personal_unwired_no_throw_no_breaker:有仓库而无端口 → 暂态 stay,返回不抛,journal 原样,后续阶段未执行',
      '缺省 fs 探测(未注入端口) legacy_journal_resumes_personal_without_advancing_phase:旧 journal 停在 signals_rewritten / indexed 且有私有仓库 → 端口补跑到 cleaned,外层阶段不被改写,之后正常完成',
      '端口循环:先持久化后动作 全链路:每次 advance 的入参 = 盘上已落盘的记录;结束后 journal 删除;阶段顺序 personal_* → personal_rewritten → signals_rewritten',
      '端口循环:先持久化后动作 端口写盘失败(beforeWrite 崩溃)→ 该边未落盘;重入从同一 record 再 advance,得同一 next(advance_edge_not_persisted_reentry_same_next)',
      'recheck:计划被替换后端口能发现 盘上 personal 被换成别的计划后,recheck 为假',
      'recheck 比较整份 journal recheck_compares_whole_journal:personal 完全不变、只有外层 created_at 被换 → recheck 为假(只比 personal 的实现区分不出)',
    ],
    restored: true,
  },
  {
    id: 'edge_hook_dropped',
    failed: 2,
    skipped: 0,
    killedBy: [
      '端口循环:先持久化后动作 全链路:每次 advance 的入参 = 盘上已落盘的记录;结束后 journal 删除;阶段顺序 personal_* → personal_rewritten → signals_rewritten',
      '端口循环:先持久化后动作 端口写盘失败(beforeWrite 崩溃)→ 该边未落盘;重入从同一 record 再 advance,得同一 next(advance_edge_not_persisted_reentry_same_next)',
    ],
    restored: true,
  },
  {
    id: 'extra_refs_ignored',
    failed: 3,
    skipped: 0,
    killedBy: [
      'CAS 与清理前的再核 extra_ref_after_plan_blocks_cas:R3 与 CAS 之间出现别的引用 → extra_refs,rsi 引用不动',
      'CAS 与清理前的再核 extra_ref_after_cas_blocks_cleanup:CAS 之后出现别的分支 → 先 extra_refs,不清它的 reflog(破坏性清理之前再核 R0)',
      '前提不满足 → 需人处置类 stay,历史与引用逐字不动 extra_refs:有 refs/heads/rsi 以外的引用(标签)→ stay,不删用户引用',
    ],
    restored: true,
  },
  {
    id: 'message_not_redacted',
    failed: 4,
    skipped: 0,
    killedBy: [
      '主路径:改写 + 清理 完整驱动 → cleaned;判据 a–e 成立;保留候选与无关文件完好;旧对象物理消失',
      '主路径:改写 + 清理 作者 / 提交者 / 日期逐字保留:保留提交的身份信息在改写后不变',
      '主路径:改写 + 清理 unknown_provenance:缺 source_proposal 的候选不纳入 F,只作为报告项给观察者',
      '终态与不存在 SHA_X 只作为内容摘要出现于记录;消息里含 content_sha256 的提交整条被替换(判据 d 的 sha 分支)',
    ],
    restored: true,
  },
  {
    id: 'f_paths_kept',
    failed: 10,
    skipped: 0,
    killedBy: [
      'E1:规划期间出现新写入 manual_commit_before_cas:planned_rewrite 之后别的写者提交了新成员 → 回 frozen(plan_gen+1,frozen 并集),最终新成员也被清除',
      'E1:规划期间出现新写入 用户在清理前提交了无关内容:被并入后保留(提交不丢),F 路径仍清除',
      'E1:规划期间出现新写入 LATE_RUN 与 KEEP_RUN 不在 taint 集合内的候选不被误删',
      'E2 / 物理清理 rewritten 之后新提交重新引入 F 路径 → 判据失败走 E2:回 frozen(plan_gen+1),再次改写后清除',
      'E2 / 物理清理 rewritten 之后新提交以相同字节重新引入 F 路径(oid 已在 F 内,补扫不命中)→ 判据 b 失败走 E2:回 frozen(plan_gen+1),再次改写后清除',
      'E2 / 物理清理 verified 之后快照变化(新增 reflog / 引用)→ 回 rewritten(旧证明失效),再次验证后 cleaned',
      '主路径:改写 + 清理 完整驱动 → cleaned;判据 a–e 成立;保留候选与无关文件完好;旧对象物理消失',
      '主路径:改写 + 清理 作者 / 提交者 / 日期逐字保留:保留提交的身份信息在改写后不变',
      '主路径:改写 + 清理 unknown_provenance:缺 source_proposal 的候选不纳入 F,只作为报告项给观察者',
      '终态与不存在 SHA_X 只作为内容摘要出现于记录;消息里含 content_sha256 的提交整条被替换(判据 d 的 sha 分支)',
    ],
    restored: true,
  },
  {
    id: 'author_not_verbatim',
    failed: 2,
    skipped: 0,
    killedBy: [
      '主路径:改写 + 清理 作者 / 提交者 / 日期逐字保留:保留提交的身份信息在改写后不变',
      '主路径:改写 + 清理 无命中的 taint run(F 为空)→ 不改历史:target_tip 与旧 tip 逐字相同,CAS 免做,仍走完到 cleaned',
    ],
    restored: true,
  },
  {
    id: 'cleanup_gc_dropped',
    failed: 8,
    skipped: 0,
    killedBy: [
      'E1:规划期间出现新写入 manual_commit_before_cas:planned_rewrite 之后别的写者提交了新成员 → 回 frozen(plan_gen+1,frozen 并集),最终新成员也被清除',
      'E1:规划期间出现新写入 用户在清理前提交了无关内容:被并入后保留(提交不丢),F 路径仍清除',
      'E1:规划期间出现新写入 LATE_RUN 与 KEEP_RUN 不在 taint 集合内的候选不被误删',
      'E2 / 物理清理 rewritten 之后新提交重新引入 F 路径 → 判据失败走 E2:回 frozen(plan_gen+1),再次改写后清除',
      'E2 / 物理清理 rewritten 之后新提交以相同字节重新引入 F 路径(oid 已在 F 内,补扫不命中)→ 判据 b 失败走 E2:回 frozen(plan_gen+1),再次改写后清除',
      'E2 / 物理清理 verified 之后快照变化(新增 reflog / 引用)→ 回 rewritten(旧证明失效),再次验证后 cleaned',
      '主路径:改写 + 清理 完整驱动 → cleaned;判据 a–e 成立;保留候选与无关文件完好;旧对象物理消失',
      '主路径:改写 + 清理 unknown_provenance:缺 source_proposal 的候选不纳入 F,只作为报告项给观察者',
    ],
    restored: true,
  },
  {
    id: 'cleanup_reflog_kept',
    failed: 10,
    skipped: 0,
    killedBy: [
      'E1:规划期间出现新写入 manual_commit_before_cas:planned_rewrite 之后别的写者提交了新成员 → 回 frozen(plan_gen+1,frozen 并集),最终新成员也被清除',
      'E1:规划期间出现新写入 用户在清理前提交了无关内容:被并入后保留(提交不丢),F 路径仍清除',
      'E1:规划期间出现新写入 LATE_RUN 与 KEEP_RUN 不在 taint 集合内的候选不被误删',
      'E2 / 物理清理 rewritten 之后新提交重新引入 F 路径 → 判据失败走 E2:回 frozen(plan_gen+1),再次改写后清除',
      'E2 / 物理清理 rewritten 之后新提交以相同字节重新引入 F 路径(oid 已在 F 内,补扫不命中)→ 判据 b 失败走 E2:回 frozen(plan_gen+1),再次改写后清除',
      'E2 / 物理清理 verified 之后快照变化(新增 reflog / 引用)→ 回 rewritten(旧证明失效),再次验证后 cleaned',
      '主路径:改写 + 清理 完整驱动 → cleaned;判据 a–e 成立;保留候选与无关文件完好;旧对象物理消失',
      '主路径:改写 + 清理 作者 / 提交者 / 日期逐字保留:保留提交的身份信息在改写后不变',
      '主路径:改写 + 清理 unknown_provenance:缺 source_proposal 的候选不纳入 F,只作为报告项给观察者',
      '终态与不存在 SHA_X 只作为内容摘要出现于记录;消息里含 content_sha256 的提交整条被替换(判据 d 的 sha 分支)',
    ],
    restored: true,
  },
  {
    id: 'still_present_blind',
    failed: 1,
    skipped: 0,
    killedBy: [
      '判据 e 与快照 stillPresent:松散的不可达对象仍在 → 报出;列入 shared → 不报;不存在 → 不报',
    ],
    restored: true,
  },
  {
    id: 'criteria_path_dropped',
    failed: 1,
    skipped: 0,
    killedBy: ['判据 a–d 改写之后 F 路径 / F 的 id 出现在提交消息里 → 分别报 path / message'],
    restored: true,
  },
  {
    id: 'criteria_message_dropped',
    failed: 1,
    skipped: 0,
    killedBy: ['判据 a–d 改写之后 F 路径 / F 的 id 出现在提交消息里 → 分别报 path / message'],
    restored: true,
  },
  {
    id: 'shared_blob_as_failure',
    failed: 1,
    skipped: 0,
    killedBy: [
      '判据 a–d shared_blob_listed_not_failed:F 的 blob 经非 F、非 lifecycle 路径仍可达 → 逐条列出,不算失败;经 F 路径可达 → object',
    ],
    restored: true,
  },
  {
    id: 'nonterminal_ignored',
    failed: 1,
    skipped: 0,
    killedBy: [
      'rollback_pending:F 里有候选尚未到终态 F 的成员在权威记录里还是非终态(proposed)→ 暂态 stay rollback_pending,历史不动;转终态后再推进即通过',
    ],
    restored: true,
  },
  {
    id: 'reintroduced_ignored',
    failed: 1,
    skipped: 0,
    killedBy: [
      'E2 / 物理清理 rewritten 之后新提交以相同字节重新引入 F 路径(oid 已在 F 内,补扫不命中)→ 判据 b 失败走 E2:回 frozen(plan_gen+1),再次改写后清除',
    ],
    restored: true,
  },
  {
    id: 'diverged_after_rewrite_accepted',
    failed: 1,
    skipped: 0,
    killedBy: [
      'E2 / 物理清理 diverged_after_rewrite:rewritten 之后 HEAD 被 reset 到旧历史 → stay,不动引用',
    ],
    restored: true,
  },
  {
    id: 'replan_plan_gen_const',
    failed: 3,
    skipped: 0,
    killedBy: [
      'E1:规划期间出现新写入 manual_commit_before_cas:planned_rewrite 之后别的写者提交了新成员 → 回 frozen(plan_gen+1,frozen 并集),最终新成员也被清除',
      'E2 / 物理清理 rewritten 之后新提交重新引入 F 路径 → 判据失败走 E2:回 frozen(plan_gen+1),再次改写后清除',
      'E2 / 物理清理 rewritten 之后新提交以相同字节重新引入 F 路径(oid 已在 F 内,补扫不命中)→ 判据 b 失败走 E2:回 frozen(plan_gen+1),再次改写后清除',
    ],
    restored: true,
  },
  {
    id: 'legacy_phase_gate_dropped',
    failed: 2,
    skipped: 0,
    killedBy: [
      '缺省 fs 探测(未注入端口) legacy_journal_resumes_personal_without_advancing_phase:旧 journal 停在 signals_rewritten / indexed 且有私有仓库 → 端口补跑到 cleaned,外层阶段不被改写,之后正常完成',
      'transition writer:唯一转换表(纯判定) 整份 journal:identity 不得变;阶段不得回退;personal 不得被删;未 settled 不得进入 personal_rewritten 及其后',
    ],
    restored: true,
  },
  {
    id: 'rebuild_equality_unchecked',
    failed: 2,
    skipped: 0,
    killedBy: [
      'CAS 与清理前的再核 forged_target_tip_rejected_before_cas:planned_rewrite 记录的 target_tip 被换成别的真实提交 → personal_record_invalid,引用 / 工作树不动',
      'CAS 与清理前的再核 forged_target_tip_same_tree_rejected_before_cas:同一棵树、不同提交 OID 的目标也不通过(独立于树校验)',
    ],
    restored: true,
  },
  {
    id: 'recheck_not_consulted',
    failed: 1,
    skipped: 0,
    killedBy: [
      'CAS 与清理前的再核 real_port_recheck_false_blocks_cas:计划在 CAS 前失效(recheck 为假)→ 不改引用、不返回 rewritten',
    ],
    restored: true,
  },
  {
    id: 'extra_ref_after_plan_ignored',
    failed: 1,
    skipped: 0,
    killedBy: [
      'CAS 与清理前的再核 extra_ref_after_plan_blocks_cas:R3 与 CAS 之间出现别的引用 → extra_refs,rsi 引用不动',
    ],
    restored: true,
  },
  {
    id: 'extra_ref_before_cleanup_ignored',
    failed: 2,
    skipped: 0,
    killedBy: [
      'CAS 与清理前的再核 extra_ref_after_cas_blocks_cleanup:CAS 之后出现别的分支 → 先 extra_refs,不清它的 reflog(破坏性清理之前再核 R0)',
      'R5 每一轮用现读的 tip 授权(验收 1 高 1) rewritten_retry_round_redoes_r0:快照变化重试的第 2 轮重新做 R0 —— 期间出现别的分支 → extra_refs,新分支的 reflog 与悬空对象原样',
    ],
    restored: true,
  },
  {
    id: 'physical_gate_dropped',
    failed: 1,
    skipped: 0,
    killedBy: [
      'CAS 与清理前的再核 verified_gate_rechecks_physical_objects:verified 之后只把旧 blob 写回成悬空对象(引用 / reflog 摘要都不变)→ 不得 cleaned,回 rewritten,再清后才完成',
    ],
    restored: true,
  },
  {
    id: 'alias_names_dropped',
    failed: 1,
    skipped: 0,
    killedBy: [
      '判据 a–d shared_blob_listed_not_failed:F 的 blob 经非 F、非 lifecycle 路径仍可达 → 逐条列出,不算失败;经 F 路径可达 → object',
    ],
    restored: true,
  },
  {
    id: 'discover_prior_paths_dropped',
    failed: 1,
    skipped: 0,
    killedBy: [
      'E2 换代沿用旧冻结路径 discover_keeps_prior_paths:keep.paths 里的路径即使当前历史没有任何记录引用它,也收集其全部 blob OID',
    ],
    restored: true,
  },
  {
    id: 'r5_reflog_only_oids_unchecked',
    failed: 2,
    skipped: 0,
    killedBy: [
      'E2 换代沿用旧冻结路径 reflog_only_successor_blob_enters_oids_before_cleanup:后继提交只被 reflog 引用(分支已回到 target_tip)时,其冻结路径上的新 blob 也在 R5 清掉 reflog 之前并入 F(换代),不直接进 verified',
      'E2 换代沿用旧冻结路径 reflog_only_copy_of_live_blob_replans:reflog-only 提交把 tip 里仍活着的 blob(保留候选的记录)写到冻结路径 → 并入 F(换代,old_head=现读 tip),随后因不可修复别名固定停留,不走到 verified',
    ],
    restored: true,
  },
  {
    id: 'reflog_only_scan_not_lenient',
    failed: 1,
    skipped: 0,
    killedBy: [
      'E2 换代沿用旧冻结路径 uncovered_scan_skips_gitlinks_lossy_paths_and_empty_frozen:只取 blob、跳过无法无损表示的路径、tip 里仍活着的 OID 也算(第 9 条②)、冻结路径为空时不跑任何 git',
    ],
    restored: true,
  },
  {
    id: 'reflog_only_scan_takes_gitlinks',
    failed: 1,
    skipped: 0,
    killedBy: [
      'E2 换代沿用旧冻结路径 uncovered_scan_skips_gitlinks_lossy_paths_and_empty_frozen:只取 blob、跳过无法无损表示的路径、tip 里仍活着的 OID 也算(第 9 条②)、冻结路径为空时不跑任何 git',
    ],
    restored: true,
  },
  {
    id: 'rev_list_display_name_trusted',
    failed: 2,
    skipped: 0,
    killedBy: [
      '共享别名不解析有损显示名 shared_alias_with_newline_path_not_reintroduced:保留路径名含换行(截断后恰是 F 路径)→ 不误判 reintroduced,shared 列出精确路径',
      '共享别名不解析有损显示名 shared_alias_with_leading_newline_path:保留路径以换行开头(显示名为空)→ 同样不误判',
    ],
    restored: true,
  },
  {
    id: 'done_unsettled_schema_dropped',
    failed: 1,
    skipped: 0,
    killedBy: [
      'parser:单份文档的静态有效性 done_with_unsettled_personal_rejected:done 阶段的 personal 只能是 cleaned | absent;旧版没有 personal 的 done 仍合法',
    ],
    restored: true,
  },
  {
    id: 'physical_gate_exit_dropped',
    failed: 1,
    skipped: 0,
    killedBy: [
      'CAS 与清理前的再核 verified_gate_rechecks_physical_objects_after_finalize:finalize 期间旧 blob 被写回成悬空对象(引用 / reflog 摘要不变)→ 出口复核发现,回 rewritten',
    ],
    restored: true,
  },
  {
    id: 'non_utf8_path_accepted',
    failed: 1,
    skipped: 0,
    killedBy: [
      '路径无法无损重建 non_utf8_path_unclassifiable:ls-tree 的路径含替换字符(原字节不是合法 UTF-8)→ history_unclassifiable,不改名重建',
    ],
    restored: true,
  },
  {
    id: 'record_id_path_cache_hit_unchecked',
    failed: 1,
    skipped: 0,
    killedBy: [
      'CAS 与清理前的再核 record_blob_at_other_lifecycle_path_unclassifiable:同一记录 blob 出现在别的 lifecycle 路径(blob 缓存命中)→ history_unclassifiable,不猜',
    ],
    restored: true,
  },
  {
    id: 'recheck_personal_only',
    failed: 1,
    skipped: 0,
    killedBy: [
      'recheck 比较整份 journal recheck_compares_whole_journal:personal 完全不变、只有外层 created_at 被换 → recheck 为假(只比 personal 的实现区分不出)',
    ],
    restored: true,
  },
  {
    id: 'personal_rewritten_parser_dropped',
    failed: 1,
    skipped: 0,
    killedBy: [
      'parser:单份文档的静态有效性 personal_rewritten_requires_settled_personal:本版新增的阶段,parser 也要求 personal 为 cleaned | absent(续做读端不得绕过转换写端)',
    ],
    restored: true,
  },
  {
    id: 'frozen_dir_path_deleted',
    failed: 1,
    skipped: 0,
    killedBy: [
      '冻结路径是目录 frozen_path_is_dir_unclassifiable:冻结路径 rules/<id>.md 在某个提交里是目录(其下有文件)→ history_unclassifiable,不删子树、不宣告完成',
    ],
    restored: true,
  },
  {
    id: 'frozen_union_unbounded',
    failed: 1,
    skipped: 0,
    killedBy: [
      '冻结集上限(并集构造回边时复核) frozen_union_overflow_detected:并集任一维度超上限 → frozenWithinMax 为假(不截断);恰在上限 → 真',
    ],
    restored: true,
  },
  {
    id: 'rewrite_kind_unchecked',
    failed: 1,
    skipped: 0,
    killedBy: [
      'commitPersonalRewrite 的运行时断言 kind 不是 purge_rewrite / 缺钩子 / 缺 rsi 锁 / 非法哈希 → 抛 TreeSpecError,零写入',
    ],
    restored: true,
  },
  {
    id: 'rewrite_hook_optional',
    failed: 1,
    skipped: 0,
    killedBy: [
      'commitPersonalRewrite 的运行时断言 kind 不是 purge_rewrite / 缺钩子 / 缺 rsi 锁 / 非法哈希 → 抛 TreeSpecError,零写入',
    ],
    restored: true,
  },
  {
    id: 'rewrite_tree_unchecked',
    failed: 1,
    skipped: 0,
    killedBy: [
      'commitPersonalRewrite 的运行时断言 targetTree 与 targetTip 的真实树不符 → invalid(不信调用方自述)',
    ],
    restored: true,
  },
  {
    id: 'gc_personal_walk_removed',
    failed: 3,
    skipped: 0,
    killedBy: [
      'gc 引用语料含私有仓库记录 gc_keeps_run_referenced_by_personal_lifecycle:私有记录的 source_proposal.run_id 引用的 run 保留(reason=referenced),未引用的照删',
      'gc 引用语料含私有仓库记录 gc_personal_corpus_unreadable_deletes_nothing:lifecycle 是符号链接 / 含非常规条目 / 不是目录 → 退出 3 GC_REFERENCE_SCAN_FAILED,一个都不删',
      'gc 引用语料含私有仓库记录 损坏的(非 JSON)私有记录文本里出现 run_id 仍算引用(超集,宁可少删)',
    ],
    restored: true,
  },
  {
    id: 'gc_home_unchecked',
    failed: 1,
    skipped: 0,
    killedBy: ['gc 引用语料含私有仓库记录 HOME 不是绝对路径 → fail-closed(不静默当作没有私有仓库)'],
    restored: true,
  },
  {
    id: 'r5_retry_skips_r0',
    failed: 1,
    skipped: 0,
    killedBy: [
      'R5 每一轮用现读的 tip 授权(验收 1 高 1) rewritten_retry_round_redoes_r0:快照变化重试的第 2 轮重新做 R0 —— 期间出现别的分支 → extra_refs,新分支的 reflog 与悬空对象原样',
    ],
    restored: true,
  },
  {
    id: 'diverged_after_rewrite_inner_accepted',
    failed: 2,
    skipped: 0,
    killedBy: [
      'R5 每一轮用现读的 tip 授权(验收 1 高 1) rewritten_moved_ref_after_entry_no_cleanup:入口 ready 之后 rsi 被移到另一条线性历史 → 下一轮 diverged_after_rewrite;不再清理(悬空对象与新增 reflog 原样)',
      'R5 每一轮用现读的 tip 授权(验收 1 高 1) rewritten_entry_ready_but_not_descendant:入口 ready(head.json 同步、工作树干净)而 HEAD 不是 target_tip 的后代 → diverged_after_rewrite;refs / reflog / 悬空对象原样',
    ],
    restored: true,
  },
  {
    id: 'e2_old_head_stale',
    failed: 1,
    skipped: 0,
    killedBy: [
      'R5 每一轮用现读的 tip 授权(验收 1 高 1) rewritten_e2_old_head_is_fresh_tip_same_bytes:第 1 轮之后 rsi 前进到以相同字节重新引入 F 路径的后代提交(补扫不命中)→ 判据失败走 E2 回 frozen,old_head 是现读 tip',
    ],
    restored: true,
  },
  {
    id: 'prescan_replan_old_head_stale',
    failed: 1,
    skipped: 0,
    killedBy: [
      'R5 每一轮用现读的 tip 授权(验收 1 高 1) rewritten_e2_old_head_is_fresh_tip:第 1 轮之后 rsi 前进到重新引入 F 的后代提交 → E2 回 frozen,old_head 是这份现读 tip(不是入口时的 HEAD)',
    ],
    restored: true,
  },
  {
    id: 'r5_lock_assert_dropped',
    failed: 2,
    skipped: 0,
    killedBy: [
      'R5 写点丢锁(重试轮) r5_lock_lost_rsi:第 1 轮之后丢 rsi 锁、快照变化进入第 2 轮 → 第 2 轮清理之前 lock_lost 上抛,不再 expire / prune',
      'R5 写点丢锁(重试轮) r5_lock_lost_personal:第 1 轮之后丢 personal 锁、快照变化进入第 2 轮 → 第 2 轮清理之前 lock_lost 上抛,不再 expire / prune',
    ],
    restored: true,
  },
  {
    id: 'r5_personal_assert_dropped',
    failed: 1,
    skipped: 0,
    killedBy: [
      'R5 写点丢锁(重试轮) r5_lock_lost_personal:第 1 轮之后丢 personal 锁、快照变化进入第 2 轮 → 第 2 轮清理之前 lock_lost 上抛,不再 expire / prune',
    ],
    restored: true,
  },
  {
    id: 'r5_rsi_assert_dropped',
    failed: 1,
    skipped: 0,
    killedBy: [
      'R5 写点丢锁(重试轮) r5_lock_lost_rsi:第 1 轮之后丢 rsi 锁、快照变化进入第 2 轮 → 第 2 轮清理之前 lock_lost 上抛,不再 expire / prune',
    ],
    restored: true,
  },
  {
    id: 'lock_lost_swallowed',
    failed: 5,
    skipped: 0,
    killedBy: [
      'CAS 写点丢锁 cas_lock_lost_rsi:CAS 前钩子执行期间丢 rsi 锁 → lock_lost 原样上抛(不是 stay),引用不动',
      'CAS 写点丢锁 cas_lock_lost_personal:CAS 前钩子执行期间丢 personal 锁 → lock_lost 原样上抛(不是 stay),引用不动',
      'R5 写点丢锁(重试轮) r5_lock_lost_rsi:第 1 轮之后丢 rsi 锁、快照变化进入第 2 轮 → 第 2 轮清理之前 lock_lost 上抛,不再 expire / prune',
      'R5 写点丢锁(重试轮) r5_lock_lost_personal:第 1 轮之后丢 personal 锁、快照变化进入第 2 轮 → 第 2 轮清理之前 lock_lost 上抛,不再 expire / prune',
      'R7 写点丢锁 finalize_lock_lost_propagates:finalize 内丢锁 → 原样上抛(不是 stay),不进 cleaned,历史不动',
    ],
    restored: true,
  },
  {
    id: 'cas_post_hook_lock_unchecked',
    failed: 2,
    skipped: 0,
    killedBy: [
      'CAS 写点丢锁 cas_lock_lost_rsi:CAS 前钩子执行期间丢 rsi 锁 → lock_lost 原样上抛(不是 stay),引用不动',
      'CAS 写点丢锁 cas_lock_lost_personal:CAS 前钩子执行期间丢 personal 锁 → lock_lost 原样上抛(不是 stay),引用不动',
    ],
    restored: true,
  },
  {
    id: 'finalize_personal_lock_not_passed',
    failed: 1,
    skipped: 0,
    killedBy: [
      'R7 写点丢锁 finalize_receives_both_real_handles:端口把两把真句柄交给 finalize(personal 句柄的 assertHeld 受同一把锁约束)',
    ],
    restored: true,
  },
  {
    id: 'finalize_candidate_delete_unasserted',
    failed: 4,
    skipped: 0,
    killedBy: [
      '生产 finalize 每个删除写点之前复核两把锁 finalize_lost_before_first_copy:一开始就丢 → lock_lost 上抛,副本与 journal 一个都没删',
      '生产 finalize 每个删除写点之前复核两把锁 finalize_lost_between_copies:第一个副本删完后丢锁 → 第二个副本不删',
      '生产 finalize 每个删除写点之前复核两把锁 finalize_lost_before_txn_remove:副本删完后、删已完成 journal 之前丢锁(list / read 有异步间隙)→ journal 不删',
      '生产 finalize 每个删除写点之前复核两把锁 finalize_personal_lock_alone_is_enough:只丢 personal 锁(rsi 锁一直有效)同样拦住删除',
    ],
    restored: true,
  },
  {
    id: 'finalize_txn_delete_unasserted',
    failed: 1,
    skipped: 0,
    killedBy: [
      '生产 finalize 每个删除写点之前复核两把锁 finalize_lost_before_txn_remove:副本删完后、删已完成 journal 之前丢锁(list / read 有异步间隙)→ journal 不删',
    ],
    restored: true,
  },
  {
    id: 'finalize_candidate_shape_unchecked',
    failed: 1,
    skipped: 0,
    killedBy: [
      '生产 finalize 的单文件删除边界 finalize_refuses_non_regular_candidate_path:候选路径上是目录(含内容)/ 符号链接 → fail-closed 抛错,不递归删除,目录内容与链接目标原样',
    ],
    restored: true,
  },
  {
    id: 'finalize_candidates_dir_unchecked',
    failed: 1,
    skipped: 0,
    killedBy: [
      '生产 finalize 的单文件删除边界 finalize_refuses_symlinked_candidates_dir:candidates/ 本身是指向别处的符号链接 → fail-closed 抛错,链接目标里同名文件原样',
    ],
    restored: true,
  },
  {
    id: 'finalize_personal_unchecked',
    failed: 1,
    skipped: 0,
    killedBy: [
      '生产 finalize 每个删除写点之前复核两把锁 finalize_personal_lock_alone_is_enough:只丢 personal 锁(rsi 锁一直有效)同样拦住删除',
    ],
    restored: true,
  },
  {
    id: 'finalize_deletes_non_f_txns',
    failed: 1,
    skipped: 0,
    killedBy: [
      '生产 finalize 的删除边界 finalize_deletes_only_f_copies_and_completed_txns:只删 F 的副本与 F 的已完成回滚 journal;保留非 F 副本、非 F 的 journal、F 的未完成 journal、凭据与 rsi 目录其它文件;有未完成 → pending',
    ],
    restored: true,
  },
  {
    id: 'finalize_deletes_incomplete_txns',
    failed: 1,
    skipped: 0,
    killedBy: [
      '生产 finalize 的删除边界 finalize_deletes_only_f_copies_and_completed_txns:只删 F 的副本与 F 的已完成回滚 journal;保留非 F 副本、非 F 的 journal、F 的未完成 journal、凭据与 rsi 目录其它文件;有未完成 → pending',
    ],
    restored: true,
  },
  {
    id: 'cleanup_update_ref_derefs',
    failed: 1,
    skipped: 0,
    killedBy: [
      'R5 删伪引用不解引用(验收 1 高 2) cleanup_symref_orig_head_keeps_branch:ORIG_HEAD 是指向 refs/heads/rsi 的符号引用 → 清理后 ORIG_HEAD 没了,rsi 分支与 tip 仍在,完成到 cleaned',
    ],
    restored: true,
  },
  {
    id: 'snapshot_roots_new_side_only',
    failed: 1,
    skipped: 0,
    killedBy: [
      'R6 快照的根集合含 reflog 旧侧 snapshot_roots_include_reflog_old_side:含 F 路径的提交 Z 只在某条 reflog 的旧侧 → roots 含 Z,判据报 reintroduced(path),roots 摘要随之变化',
    ],
    restored: true,
  },
  {
    id: 'gc_ancestor_symlink_ignored',
    failed: 1,
    skipped: 0,
    killedBy: [
      'gc 私有语料路径的祖先(验收 1 中) gc_personal_ancestor_not_real_dir_deletes_nothing:任一级祖先是悬空符号链接 / 指向真实目录的符号链接 / 普通文件 → 退出 3 GC_REFERENCE_SCAN_FAILED,一个都不删',
    ],
    restored: true,
  },
  {
    id: 'gc_ancestor_enoent_as_failure',
    failed: 2,
    skipped: 0,
    killedBy: [
      'gc 私有语料路径的祖先(验收 1 中) gc_personal_ancestor_enoent_is_no_corpus:祖先明确不存在(ENOENT)= 没有私有仓库 → 两个过期 run 都是候选(对照)',
      'gc 引用语料含私有仓库记录 对照:无私有仓库(ENOENT)→ 两个过期 run 都是候选',
    ],
    restored: true,
  },
  {
    id: 'phase_skip_allowed',
    failed: 1,
    skipped: 0,
    killedBy: [
      '外层阶段推进:transition writer 拒绝向前跳级 phase_forward_skip_rejected:只能逐级前进;唯一例外是无 personal 键的 journal 从 tainted 直达 signals_rewritten',
    ],
    restored: true,
  },
  {
    id: 'engine_set_phase_unchecked',
    failed: 1,
    skipped: 0,
    killedBy: [
      '外层阶段推进:transition writer 拒绝向前跳级 engine_set_phase_is_checked_writer:引擎推进外层阶段前盘上 journal 被换掉 → PurgeTransitionError(stale_prev),不覆盖别人的内容,阶段不前进',
    ],
    restored: true,
  },
  {
    id: 'rewrite_writer_alias_import',
    failed: 1,
    skipped: 0,
    killedBy: [
      '④ 权威写出口反查:调用者 ⊆ 登记汇点 ∪ 精确白名单(不看钩子、不看拼写) D3a:改写写者 commitPersonalRewrite——src/rsi/** 里只有 purge-port.ts:planned 调用;不得别名 / 当值传递;类型上只收 kind=purge_rewrite 且必带 beforeRefUpdate;调用点的 beforeRefUpdate 是内联复核钩子',
    ],
    restored: true,
  },
  {
    id: 'missing_record_as_terminal',
    failed: 2,
    skipped: 0,
    killedBy: [
      '高 1:权威记录缺失不是「已到终态」的证明 missing_record_with_nonterminal_history_not_rewritten:历史里最后一个版本非终态,tip 只删了记录(候选文件仍在,基线已重定)→ rollback_pending,refs 不动',
      '高 1:权威记录缺失不是「已到终态」的证明 missing_record_with_terminal_history_proceeds:历史里最近的版本是终态,tip 只删了记录(基线已重定)→ 照常改写完成(对照:回溯历史不是一律拦截)',
    ],
    restored: true,
  },
  {
    id: 'latest_record_picks_oldest',
    failed: 1,
    skipped: 0,
    killedBy: [
      '高 1:权威记录缺失不是「已到终态」的证明 missing_record_with_nonterminal_history_not_rewritten:历史里最后一个版本非终态,tip 只删了记录(候选文件仍在,基线已重定)→ rollback_pending,refs 不动',
    ],
    restored: true,
  },
  {
    id: 'reflog_only_live_blob_excluded',
    failed: 3,
    skipped: 0,
    killedBy: [
      'E2 换代沿用旧冻结路径 reflog_only_copy_of_live_blob_replans:reflog-only 提交把 tip 里仍活着的 blob(保留候选的记录)写到冻结路径 → 并入 F(换代,old_head=现读 tip),随后因不可修复别名固定停留,不走到 verified',
      '高 2:reflog-only 提交写到冻结路径的 blob,tip 里仍有别名 reflog_only_blob_alive_at_ordinary_path_reported_shared:别名在普通保留路径 → 完成,sharedBlobRetained 列出该 oid 与路径',
      '高 2:reflog-only 提交写到冻结路径的 blob,tip 里仍有别名 reflog_only_blob_alive_at_lifecycle_path_not_completed:别名是另一个候选的合法 lifecycle 记录 → 不得宣告完成',
    ],
    restored: true,
  },
  {
    id: 'unrepairable_alias_replans',
    failed: 3,
    skipped: 0,
    killedBy: [
      'E2 换代沿用旧冻结路径 reflog_only_copy_of_live_blob_replans:reflog-only 提交把 tip 里仍活着的 blob(保留候选的记录)写到冻结路径 → 并入 F(换代,old_head=现读 tip),随后因不可修复别名固定停留,不走到 verified',
      '高 2:reflog-only 提交写到冻结路径的 blob,tip 里仍有别名 reflog_only_blob_alive_at_lifecycle_path_not_completed:别名是另一个候选的合法 lifecycle 记录 → 不得宣告完成',
      '中:E2 不可修复的别名不空转 e2_unrepairable_lifecycle_alias_stays_without_new_generation:待清除候选的规则路径上放着 K 的合法记录字节 → 固定停留,plan_gen 不再上涨,K 的记录保留',
    ],
    restored: true,
  },
  {
    id: 'lifecycle_alias_misclassified',
    failed: 2,
    skipped: 0,
    killedBy: [
      '高 2:reflog-only 提交写到冻结路径的 blob,tip 里仍有别名 reflog_only_blob_alive_at_lifecycle_path_not_completed:别名是另一个候选的合法 lifecycle 记录 → 不得宣告完成',
      '中:E2 不可修复的别名不空转 e2_unrepairable_lifecycle_alias_stays_without_new_generation:待清除候选的规则路径上放着 K 的合法记录字节 → 固定停留,plan_gen 不再上涨,K 的记录保留',
    ],
    restored: true,
  },
  {
    id: 'marker_commit_oids_not_frozen',
    failed: 1,
    skipped: 0,
    killedBy: [
      '中:旧提交消息经 .keep pack 留存 redacted_commit_kept_by_keep_pack_after_reflog_expired_is_gc_incomplete:改写之后 reflog 已被清空(旧提交不再被任何 root 持有)、旧提交被 .keep pack 留住 → 仍 gc_incomplete(R1 冻结的提交 OID 是唯一防线)',
    ],
    restored: true,
  },
  {
    id: 'prescan_marker_commits_dropped',
    failed: 1,
    skipped: 0,
    killedBy: [
      'R5 前补扫:reflog-only 的消息含 F 标识的提交 reflog_only_marker_commit_kept_by_keep_pack_is_gc_incomplete:改写之后只被 reflog 持有、消息含 F 的 id 的提交被 .keep pack 留住 → 并入 F(换代),物理仍在 → gc_incomplete',
    ],
    restored: true,
  },
  {
    id: 'discover_prior_shas_dropped',
    failed: 1,
    skipped: 0,
    killedBy: [
      'discover 沿用旧一代的 content_sha256;变空的父目录仍消失 discover_keeps_prior_shas_for_marker_commits:记录已被改写移除后,消息只含旧 sha 的后继提交仍被识别(并入 oids)',
    ],
    restored: true,
  },
  {
    id: 'commit_oid_type_unchecked',
    failed: 1,
    skipped: 0,
    killedBy: [
      '判据 c 对 commit OID / 判据 b 对目录条目 alias_less_non_commit_oid_is_unclassifiable:F.oids 里既无路径别名又不是 commit(这里是根 tree)→ history_unclassifiable,不猜',
    ],
    restored: true,
  },
  {
    id: 'commit_oid_ignored_by_criteria_c',
    failed: 1,
    skipped: 0,
    killedBy: [
      '判据 c 对 commit OID / 判据 b 对目录条目 commit_oid_reachable_is_reintroduced_object_not_shared:F.oids 里的 commit OID 仍可达 → reintroduced(object)(可修复,无 unrepairable 标记),不进共享分类',
    ],
    restored: true,
  },
  {
    id: 'scan_tree_entries_dropped',
    failed: 2,
    skipped: 0,
    killedBy: [
      '判据 c 对 commit OID / 判据 b 对目录条目 criteria_b_sees_empty_tree_on_frozen_path:改写之后后继提交把冻结路径写成空子树 → reintroduced(path)',
      'discover 沿用旧一代的 content_sha256;变空的父目录仍消失 lifecycle_subtree_entry_unclassifiable:lifecycle/ 下出现(空)子树条目 → 扫描 history_unclassifiable(fail-closed)',
    ],
    restored: true,
  },
  {
    id: 'rebuild_trees_not_listed',
    failed: 3,
    skipped: 0,
    killedBy: [
      '中:空 git 子树 frozen_empty_subtree_rejected:空子树恰是冻结路径 → history_unclassifiable,refs 不动',
      '中:空 git 子树 unrelated_empty_subtree_preserved:无关路径上的空子树改写后原样保留(逐提交)',
      '中:空 git 子树 rebuild_direct_empty_subtrees:直测 rebuild()——冻结空子树抛 history_unclassifiable;无关空子树保留',
    ],
    restored: true,
  },
  {
    id: 'frozen_tree_entry_unchecked',
    failed: 2,
    skipped: 0,
    killedBy: [
      '中:空 git 子树 frozen_empty_subtree_rejected:空子树恰是冻结路径 → history_unclassifiable,refs 不动',
      '中:空 git 子树 rebuild_direct_empty_subtrees:直测 rebuild()——冻结空子树抛 history_unclassifiable;无关空子树保留',
    ],
    restored: true,
  },
  {
    id: 'empty_tree_not_kept',
    failed: 2,
    skipped: 0,
    killedBy: [
      '中:空 git 子树 unrelated_empty_subtree_preserved:无关路径上的空子树改写后原样保留(逐提交)',
      '中:空 git 子树 rebuild_direct_empty_subtrees:直测 rebuild()——冻结空子树抛 history_unclassifiable;无关空子树保留',
    ],
    restored: true,
  },
  {
    id: 'emptied_parent_kept',
    failed: 1,
    skipped: 0,
    killedBy: [
      'discover 沿用旧一代的 content_sha256;变空的父目录仍消失 emptied_parent_dir_still_vanishes:因删除 F 路径而变空的父目录改写后消失(区别于原本就是空树的条目)',
    ],
    restored: true,
  },
  {
    id: 'lifecycle_tree_entry_accepted',
    failed: 1,
    skipped: 0,
    killedBy: [
      'discover 沿用旧一代的 content_sha256;变空的父目录仍消失 lifecycle_subtree_entry_unclassifiable:lifecycle/ 下出现(空)子树条目 → 扫描 history_unclassifiable(fail-closed)',
    ],
    restored: true,
  },
  {
    id: 'assemble_purge_imported_outside_entries',
    failed: 2,
    skipped: 0,
    killedBy: [
      'purge_callers_inject_personal_port 谁 import assemble-purge(src/** 全量反查,不看入口闭包):恰为 worker-entry.ts 与 purge.ts(任何新增调用方 = 红)',
      'purge_callers_inject_personal_port tick / worker / purge-engine 的闭包(含类型)不含 assemble-purge / purge-port / purge-git / home-fs / personal/commit(正向对照:worker-entry 的闭包含它们)',
    ],
    restored: true,
  },
  {
    id: 'record_never_seen_accepted',
    failed: 1,
    skipped: 0,
    killedBy: [
      '高 1:权威记录缺失不是「已到终态」的证明 first_generation_record_never_in_history_stays:第一代、尚未发生任何改写、F 里的候选记录在 head 可达历史里从未出现 → history_unclassifiable,refs 不动(「历史里没有」只在前一代改写之后才是「已被移除」的证明)',
    ],
    restored: true,
  },
  {
    id: 'after_rewrite_flag_always_true',
    failed: 1,
    skipped: 0,
    killedBy: [
      '高 1:权威记录缺失不是「已到终态」的证明 first_generation_record_never_in_history_stays:第一代、尚未发生任何改写、F 里的候选记录在 head 可达历史里从未出现 → history_unclassifiable,refs 不动(「历史里没有」只在前一代改写之后才是「已被移除」的证明)',
    ],
    restored: true,
  },
];
