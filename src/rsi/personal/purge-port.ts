/**
 * `PersonalPurgePort` 的真实现(W0-33;设计 v4 §5、计划 §3.1):把私有仓库历史改写 R0–R7 切成**边**,每次 `advance` 至多一条。
 *
 * 分工(单一职责):
 *  - 本文件:状态机的「每条边做什么、什么情况回边 / 停留」;**不写 purge journal**(引擎经 `writePurgeTransition` 是唯一写者),不读 journal(只经入参 `record` 与 `recheck`);
 *  - `purge-git.ts`:git 层读 / 悬空对象写 / R5 清理 / 快照与判据(经 `ClosedGit`,自己不 import `runSync`);
 *  - `commit.ts` 的 `commitPersonalRewrite`:唯一的 CAS 写者(五 phase journal、`beforeRefUpdate`、工作树同步、`head.json`)。
 *
 * 每次 `advance`:先 `tryAcquire` personal 锁(被占 → 暂态 `stay{lock_busy}`,零写入)→ **持锁后**才 `openPersonalRepo({mode:'read'})`
 * (其内部先 `recoverCommitJournal`:`purge_rewrite` 的在途提交 journal 因此在任何判定之前被续完)→ 复核本边前置(读真实 ref / 树 / owner,**不信 journal 自述**)→ 动作 → finally 放锁。
 * 动作幂等:重入同一 `record` 得同一 `next`(R3 重建只写悬空对象且输入确定;CAS 之后重入走交接判定)。
 */
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import {
  PersonalLifecycleRecordSchema,
  type PersonalLifecycleRecord,
} from '../../contracts/rsi-personal.js';
import type { PersonalPurgeRecord, PurgeFrozenSet } from '../../contracts/rsi.js';
import { lstat } from '../../io/read-fs.js';
import { RsiLockError } from '../lock-error.js';
import type { RsiLockHandle } from '../lock.js';
import type {
  PersonalAdvance,
  PersonalPurgePort,
  PurgeStay,
  PurgeStayCode,
} from '../services/purge-engine.js';
import {
  BeforeRefUpdateDenied,
  commitPersonalRewrite,
  openPersonalRepo,
  type PersonalRepoDeps,
} from './commit.js';
import type { PersonalLocks } from './commit-journal.js';
import type { PersonalHome } from './home-state.js';
import type { PersonalLockHandle } from './personal-lock.js';
import {
  checkCriteria,
  checkRewritable,
  cleanup,
  discover,
  frozenCovers,
  frozenUnion,
  frozenWithinMax,
  latestRecordBlob,
  PersonalGitError,
  PurgeHistoryError,
  rebuild,
  snapshotRecord,
  snapshotsEqual,
  stillPresent,
  takeSnapshot,
  uncoveredFrozenPathOids,
  uncoveredMarkerCommits,
} from './purge-git.js';
import { revParse, gitMust, type ClosedGit } from './repo-check.js';
import { isTerminalLifecycle } from './transition-table.js';

/** R7 的收尾端口:删 F 的工作副本(`.state/rsi/candidates/<id>.json`,含证据与签名)与已完成的回滚 journal;`pending` = 还有在途事务(暂态,下一轮再来) */
export interface PurgeCleanup {
  /** 每个删除写点之前必须复核 `held` 里的两把锁(`assertHeld`;丢锁的 `RsiLockError('lock_lost')` / `PERSONAL_LOCK_LOST` 原样上抛,该写点不执行) */
  finalize(
    ids: readonly string[],
    held: { rsi: RsiLockHandle; personal: PersonalLockHandle },
  ): Promise<'done' | 'pending'>;
}

/** 报告项(本实现只通过观察者往外给;不进 journal) */
export interface PurgeInfo {
  /** 来源未知(`source_proposal` 缺失)而**未纳入** F 的候选 id */
  provenanceUnknown?: readonly string[];
  /** 与保留路径共享的 blob(不属失败,逐条列出) */
  sharedBlobRetained?: readonly { oid: string; path: string }[];
}

export interface PurgePortDeps {
  readonly h: PersonalHome;
  /** 每次 `advance` 现取(`ownerRepoFp` 要异步算) */
  readonly repoDeps: () => Promise<PersonalRepoDeps>;
  /** 试锁:被占用抛 `RsiLockError('locked' | 'locked_over_ttl')`(其余错误 fail-closed,原样传播) */
  readonly acquirePersonal: () => Promise<PersonalLockHandle>;
  readonly cleanup: PurgeCleanup;
  readonly onInfo?: (i: PurgeInfo) => void;
}

// ---------------------------------------------------------------------------
// 固定文案(会原样进 stderr:不含路径 / id / 内容)
// ---------------------------------------------------------------------------
const HINTS: Readonly<Record<PurgeStayCode, string>> = Object.freeze({
  lock_busy: '个人锁被占用;稍后重试 rsi purge --resume',
  rollback_pending: '冻结集里仍有候选在回滚 / 未到终态;等后台回滚完成后重试 rsi purge --resume',
  personal_busy: '私有仓库正在建仓;稍后重试 rsi purge --resume',
  personal_unwired: '私有仓库存在,本入口未装配改写端口;由后台 worker 或 rsi purge --resume 完成',
  diverged_after_rewrite:
    '改写之后私有仓库的 HEAD 既不是新 tip 的后代也不是旧 tip(被 reset 或分叉);不会动你的引用,处理后用 rsi auto rebase-baseline 再 rsi purge --resume',
  extra_refs:
    '私有仓库里有 refs/heads/rsi 以外的引用(分支 / stash / 标签);不会删你的引用,清理后重试 rsi purge --resume',
  history_not_linear: '私有仓库历史含合并提交,无法自动改写;人工处理后重试',
  history_unclassifiable:
    '私有仓库历史里有无法解析的候选记录、无法逐字复制的提交、冻结路径上的目录条目或无法自动消除的共享对象别名;人工处理后重试',
  history_unstable: '私有仓库历史在清理期间持续变化;停止写入后重试 rsi purge --resume',
  gc_incomplete: '旧对象在垃圾回收后仍然存在;检查 git gc 是否被占用后重试 rsi purge --resume',
  frozen_set_too_large: '需清除的候选 / 路径 / 对象数量超过上限;不会截断,需人工分批处理',
  journal_recovery_diverged:
    '私有仓库的在途提交无法自动恢复(引用被外部改动);不会自动接受,用 rsi auto rebase-baseline 处理后重试',
  personal_probe_failed: '私有仓库状态无法确认(目录不可读);修复权限或路径后重试 rsi purge --resume',
  owner_changed:
    '私有仓库归属已变化;先 rsi auto rebase-baseline --adopt-owner,再 rsi purge --resume',
  worktree_conflict:
    '私有仓库工作树有未提交改动与改写冲突;用户改动原样保留,处理后重试 rsi purge --resume',
  personal_repo_invalid: '私有仓库结构校验未通过;按 rsi 状态提示修复后重试 rsi purge --resume',
  personal_repo_diverged:
    '私有仓库被人工改动(分叉 / 暂存 / 切换分支);不会动你的引用,处理后用 rsi auto rebase-baseline 再 rsi purge --resume',
  personal_record_invalid: '私有仓库改写的持久记录不一致;journal 原样保留,不再前进',
});

const stay = (code: PurgeStayCode): PurgeStay => ({ kind: 'stay', code, hint: HINTS[code] });

const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');
const runsHash = (runs: readonly string[]): string => sha256(runs.join('\n'));

type Active = Exclude<PersonalPurgeRecord, { state: 'absent' }>;

/** 计划代号入 id:旧计划的残留 commit journal 不会被当成新计划的提交 */
const rewriteTxnId = (r: Active, targetTree: string): string =>
  sha256(['purge_rewrite', r.op_id, String(r.plan_gen), r.old_head, targetTree].join('|')).slice(
    0,
    16,
  );

function isAncestor(git: ClosedGit, anc: string, desc: string): boolean {
  const r = git.run(['merge-base', '--is-ancestor', anc, desc], { readOnly: true });
  if (r.status === 0) return true;
  if (r.status === 1) return false;
  throw new PersonalGitError('merge-base --is-ancestor', r);
}

/**
 * R2 的校验:F 里每个候选在 `head` 的树里读到的权威记录必须是终态;返回仍非终态的 id。
 * `head` 树里缺记录**不等于**已到终态(W0-33 第 9 条①):只有该 id 在 `head` 可达历史里一个版本也没有、**且此前换过代**(`afterRewrite`,即 journal 的 `rewritten_once === true`——**已发生过 CAS**,不是 `plan_gen > 1`:E1 换代发生在 CAS 之前,不证明任何改写发生过;W0-40第 8 条:
 * 第 1 代之后才可能发生过改写,记录因此被前一代改写移除)才放行,否则取离 `head` 最近的存在版本判终态——只在 tip 删记录、候选文件仍在的历史不会因此被改写。
 * 第 1 代里「历史从未出现」不是「已被移除」的证明(F 在 R1 取自当时的历史,之后被外部重置 / 重定基线才会出现):fail-closed `history_unclassifiable`。
 */
function nonTerminal(
  git: ClosedGit,
  head: string,
  ids: readonly string[],
  afterRewrite: boolean,
): string[] {
  const pending: string[] = [];
  for (const id of ids) {
    const blob = revParse(git, `${head}:lifecycle/${id}.json`) ?? latestRecordBlob(git, head, id);
    if (blob === null) {
      if (!afterRewrite) throw new PurgeHistoryError('history_unclassifiable', 'record_never_seen');
      continue;
    }
    let rec: PersonalLifecycleRecord;
    try {
      const p = PersonalLifecycleRecordSchema.safeParse(
        JSON.parse(gitMust(git, 'cat-file', ['cat-file', 'blob', blob], { readOnly: true })),
      );
      if (!p.success) throw new PurgeHistoryError('history_unclassifiable', 'record_schema');
      rec = p.data;
    } catch (e) {
      if (e instanceof PurgeHistoryError) throw e;
      if (e instanceof PersonalGitError) throw e;
      throw new PurgeHistoryError('history_unclassifiable', 'record_json');
    }
    if (!isTerminalLifecycle(rec.lifecycle)) pending.push(id);
  }
  return pending;
}

const MAX_RETRY = 3;

/** 每个写点(R5 清理、R7 删除、CAS)之前复核两把锁;丢锁的错误原样上抛(`advance` 只把历史 / git 类错误转成停留) */
async function assertLocks(locks: PersonalLocks): Promise<void> {
  await locks.personal.assertHeld();
  if (locks.rsi !== undefined) await locks.rsi.assertHeld();
}

export function createPersonalPurgePort(d: PurgePortDeps): PersonalPurgePort {
  return {
    async probe() {
      try {
        await lstat(path.join(d.h.repoDir, '.git'));
        return 'present';
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unreadable';
      }
    },

    async advance(a): Promise<PersonalAdvance> {
      let lock: PersonalLockHandle;
      try {
        lock = await d.acquirePersonal();
      } catch (e) {
        if (e instanceof RsiLockError && (e.kind === 'locked' || e.kind === 'locked_over_ttl')) {
          return stay('lock_busy'); // 零写入
        }
        throw e;
      }
      try {
        return await edge(d, a, lock);
      } catch (e) {
        // 历史不满足前提 / git 读取失败:fail-closed 停留(journal 原样);其它错误(含丢锁)原样传播
        if (e instanceof PurgeHistoryError) return stay(e.code);
        if (e instanceof PersonalGitError) return stay('history_unclassifiable');
        throw e;
      } finally {
        await lock.release();
      }
    },
  };
}

type AdvanceArgs = Parameters<PersonalPurgePort['advance']>[0];

async function edge(
  d: PurgePortDeps,
  a: AdvanceArgs,
  lock: PersonalLockHandle,
): Promise<PersonalAdvance> {
  const rec = a.record;
  if (rec !== null && (rec.state === 'absent' || rec.state === 'cleaned')) {
    return { kind: 'edge', next: rec }; // 终态:幂等回显
  }
  const deps = await d.repoDeps();
  const locks: PersonalLocks = { personal: lock, rsi: a.held.rsi };
  const open = await openPersonalRepo(deps, locks, { mode: 'read' });
  const postCas = rec !== null && (rec.state === 'rewritten' || rec.state === 'verified');
  switch (open.kind) {
    case 'absent':
      // CAS 之后仓库消失不是 `absent`(异常,停留);之前消失 = 没有可改写的历史
      return postCas
        ? stay('personal_repo_invalid')
        : { kind: 'edge', next: { state: 'absent', op_id: a.opId } };
    case 'invalid':
      return stay('personal_repo_invalid');
    case 'bootstrap_pending':
    case 'bootstrap_denied':
      return stay('personal_busy');
    case 'deferred': {
      if (open.reason === 'personal_owner_changed') return stay('owner_changed');
      if (open.why === 'journal_recovery') return stay('journal_recovery_diverged');
      if (open.why === 'worktree_dirty') return stay('worktree_conflict');
      return stay(postCas ? 'diverged_after_rewrite' : 'personal_repo_diverged');
    }
    case 'ready':
      break;
  }
  const git = open.ctx.git;
  const head = open.head;
  const taintHash = runsHash(a.taintRuns);
  const tell = d.onInfo;

  // ---- pending → frozen(R0 + R1:只读发现)----
  if (rec === null) {
    const tip = checkRewritable(git);
    if (tip !== head) return stay('personal_repo_diverged');
    const disc = discover(git, [head], a.taintRuns);
    tell?.({ provenanceUnknown: disc.provenanceUnknown });
    return {
      kind: 'edge',
      next: {
        state: 'frozen',
        op_id: a.opId,
        plan_gen: 1,
        taint_runs_sha256: taintHash,
        frozen: disc.frozen,
        old_head: head,
        target_tip: null,
      },
    };
  }

  if (rec.state === 'frozen') {
    // ---- frozen → reduced(R2 的校验:F 全终态;凭据与回滚由既有 taint 管线在 P 步写)----
    const pending = nonTerminal(git, head, rec.frozen.ids, rec.rewritten_once === true);
    if (pending.length > 0) return stay('rollback_pending');
    return { kind: 'edge', next: { ...rec, state: 'reduced', target_tip: null } };
  }

  // E1 的回边记录:并集取新值,`plan_gen + 1`,`old_head = 当前 HEAD`,整体回 R2
  // `atHead`:新计划的 `old_head`,由调用方显式给出(E2 必须是本轮现读且已验证的 tip,不是入口时的 HEAD)
  const replan: Replan = (from, newer, atHead) => {
    const union = frozenUnion(from.frozen, newer);
    if (!frozenWithinMax(union)) return stay('frozen_set_too_large'); // 并集可能比任何一代都大:不截断
    return {
      kind: 'edge',
      next: {
        state: 'frozen',
        op_id: from.op_id,
        plan_gen: from.plan_gen + 1,
        taint_runs_sha256: taintHash,
        frozen: union,
        old_head: atHead,
        target_tip: null,
        // E1 继承原值、E2 继承 `true`(W0-40第 8 条):换代本身不证明发生过 CAS
        ...(from.rewritten_once === true ? { rewritten_once: true as const } : {}),
      },
    };
  };

  if (rec.state === 'reduced') {
    // ---- reduced → planned_rewrite(R3:重新发现 → 确定性重建)----
    if (head !== rec.old_head) {
      // T2:HEAD 是第三个值;只有 `old_head` 的后代才能并入重规划
      if (!isAncestor(git, rec.old_head, head)) return stay('personal_repo_diverged');
      return replan(rec, discover(git, [head], a.taintRuns, rec.frozen).frozen, head);
    }
    checkRewritable(git);
    const disc = discover(git, [head], a.taintRuns, rec.frozen);
    // T1(F′ 比 F 多)/ T3(taint 目标集合变了)
    if (!frozenCovers(rec.frozen, disc.frozen) || taintHash !== rec.taint_runs_sha256) {
      return replan(rec, disc.frozen, head);
    }
    const plan = rebuild(git, head, rec.frozen);
    return { kind: 'edge', next: { ...rec, state: 'planned_rewrite', target_tip: plan.targetTip } };
  }

  if (rec.state === 'planned_rewrite') return planned(a, rec, git, head, deps, locks, replan);

  if (rec.state === 'rewritten') return rewritten(d, a, rec, git, locks, replan);

  // verified → cleaned(R7)
  return verifiedStep(d, a, rec, git, head, lock);
}

type Replan = (from: Active, newer: PurgeFrozenSet, atHead: string) => PersonalAdvance;

/** planned_rewrite → rewritten(R4:CAS;崩溃后重入走交接判定) */
async function planned(
  a: AdvanceArgs,
  rec: Extract<Active, { state: 'planned_rewrite' }>,
  git: ClosedGit,
  head: string,
  deps: PersonalRepoDeps,
  locks: PersonalLocks,
  replan: Replan,
): Promise<PersonalAdvance> {
  const taintHash = runsHash(a.taintRuns);
  // 交接判定(`openPersonalRepo` 已先 `recoverCommitJournal`):`= target_tip` 或为其后代 → 那次 CAS 已发生;`target_tip` 是 R3 新建对象,
  // 不可能是 `old_head` 的祖先,所以该判据不会把分叉误当已提交。
  // `rewritten_once` = 「已发生过 CAS」(W0-40第 8 条):`target_tip === old_head`(改写后与原历史逐字相同)时 `head === target_tip` 无法区分「CAS 已做」与「尚未做」,
  // 交接不能证明任何 CAS——**不走交接**,落到下面照常做一次真 CAS(`update-ref target old` 在值相同时是一次有效的比较并交换),由 `committed` 分支置真;
  // 此时 `head` 若是 `old_head` 的后代(期间别的写者提交)走 replan,其余为分叉
  const noopRewrite = rec.target_tip === rec.old_head;
  if (
    !noopRewrite &&
    (head === rec.target_tip || (head !== rec.old_head && isAncestor(git, rec.target_tip, head)))
  ) {
    return { kind: 'edge', next: { ...rec, state: 'rewritten', rewritten_once: true as const } };
  }
  if (head !== rec.old_head) {
    // 第三个值:`old_head` 的后代(期间别的写者提交)→ T2 / E1;其余 = 分叉
    if (!isAncestor(git, rec.old_head, head)) return stay('personal_repo_diverged');
    return replan(rec, discover(git, [head], a.taintRuns, rec.frozen).frozen, head);
  }
  // CAS 之前独立复核 `target_tip` 确实是 `rebuild(old_head, frozen)` 的确定性结果(不信盘上记录自述;悬空对象被清走时这一步同时把它重建出来)
  const again = rebuild(git, rec.old_head, rec.frozen);
  if (again.targetTip !== rec.target_tip) return stay('personal_record_invalid');
  const targetTree = again.targetTree;
  const denial: { code: string | null } = { code: null };
  const r = await commitPersonalRewrite(deps, locks, {
    kind: 'purge_rewrite',
    txnId: rewriteTxnId(rec, targetTree),
    candidateIds: rec.frozen.ids,
    oldHead: rec.old_head,
    targetTip: rec.target_tip,
    targetTree,
    beforeRefUpdate: async () => {
      // CAS 前复核(H1):①对 old_head 全历史重新发现,结果 ⊆ frozen;②F 的每个成员读到终态;④ taint 目标集合未变;⑤ 计划仍是盘上那份(`recheck`);⑥两锁由提交函数复核
      try {
        if (!(await a.recheck())) throw new BeforeRefUpdateDenied('plan_mismatch');
        checkRewritable(git); // R0 再核:CAS 与 R3 之间不得出现别的引用(`PurgeHistoryError` 原样传播 → 停留,引用不动)
        const disc = discover(git, [rec.old_head], a.taintRuns, rec.frozen);
        if (!frozenCovers(rec.frozen, disc.frozen)) throw new BeforeRefUpdateDenied('new_member');
        if (
          nonTerminal(git, rec.old_head, rec.frozen.ids, rec.rewritten_once === true).length > 0
        ) {
          throw new BeforeRefUpdateDenied('member_not_terminal');
        }
        if (taintHash !== rec.taint_runs_sha256) throw new BeforeRefUpdateDenied('taint_changed');
      } catch (e) {
        if (e instanceof BeforeRefUpdateDenied) denial.code = e.code;
        throw e;
      }
    },
  });
  switch (r.status) {
    case 'committed':
      return { kind: 'edge', next: { ...rec, state: 'rewritten', rewritten_once: true as const } };
    case 'denied': {
      if (denial.code === 'plan_mismatch') return stay('personal_record_invalid');
      // T4:新成员 / 成员非终态 / taint 变化 → E1,整体回 R2(重新发现的 F′ 取并集)
      const disc = discover(git, [rec.old_head], a.taintRuns, rec.frozen);
      return replan(rec, disc.frozen, rec.old_head);
    }
    case 'cas_failed':
      return stay('journal_recovery_diverged');
    case 'deferred':
      return stay(
        r.why === 'worktree_sync_refused' ? 'worktree_conflict' : 'personal_repo_diverged',
      );
    case 'invalid':
      return stay('personal_repo_invalid');
    case 'absent':
      return { kind: 'edge', next: { state: 'absent', op_id: rec.op_id } };
  }
}

/**
 * rewritten → verified(R5 清理 + R6 判据 a–e,同一份快照;快照变化重做,≤3 次)。
 * **每一轮**(含重试轮)先复核两把锁,再**现读** tip 做 R0(无额外引用 / 线性)与祖先判定,最后才 R5 清理——入口时的 HEAD 只代表入口那一刻,
 * 不能授权之后的破坏性清理(`reflog expire` / `gc --prune`);E2 的 `old_head` 也取这一份已验证的现读 tip。
 */
async function rewritten(
  d: PurgePortDeps,
  a: AdvanceArgs,
  rec: Extract<Active, { state: 'rewritten' }>,
  git: ClosedGit,
  locks: PersonalLocks,
  replan: Replan,
): Promise<PersonalAdvance> {
  let lastPresent = false;
  for (let i = 0; i < MAX_RETRY; i++) {
    await assertLocks(locks); // R5 写点之前;与下面的读、清理之间没有异步间隙
    const tip = checkRewritable(git); // R0:清理之前不得有别的引用(否则会清掉用户其它分支的 reflog);返回现读的 tip
    if (tip !== rec.target_tip && !isAncestor(git, rec.target_tip, tip)) {
      return stay('diverged_after_rewrite'); // 不动用户引用,不自动接受基线
    }
    // R5 清掉 reflog 之前:只被 reflog 引用的后继提交若在冻结路径上写过新对象,其 OID 必须先并入 F(换代)再清理,否则判据 e 永远不会去问它
    const roots = takeSnapshot(git).roots;
    const extra = [
      ...uncoveredFrozenPathOids(git, roots, rec.frozen),
      ...uncoveredMarkerCommits(git, roots, rec.frozen),
    ];
    if (extra.length > 0) {
      return replan(rec, { ids: [], paths: [], oids: extra, shas: [] }, tip);
    }
    cleanup(git); // R5(幂等)
    const s1 = takeSnapshot(git);
    // 授权与快照绑定:R6 验证的快照必须就是被授权的那份历史(清理期间 tip 动了 / 出现了别的引用 → 本轮作废,下一轮重做 R0)
    if (s1.tip !== tip || checkRewritable(git) !== tip) {
      lastPresent = false;
      continue;
    }
    const c = checkCriteria(git, s1, rec.frozen, a.taintRuns);
    if (c.kind === 'reintroduced') {
      // E2:`tip` 是 `target_tip` 的后代(上面已核)→ 以它为 old_head 回 R2;先确认快照未变(不在变化的历史上重规划)
      if (!snapshotsEqual(s1, takeSnapshot(git))) {
        lastPresent = false;
        continue;
      }
      // 不可修复的别名(F 的 blob 经非 F 的 lifecycle 路径可达):E2 换代删不掉它,同一 tip 上固定停留,不涨 plan_gen、不扩大删除(W0-33 第 9 条④)
      if (c.unrepairable === true) return stay('history_unclassifiable');
      return replan(rec, discover(git, [tip], a.taintRuns, rec.frozen).frozen, tip);
    }
    d.onInfo?.({ sharedBlobRetained: c.shared });
    const present = stillPresent(git, rec.frozen.oids, new Set(c.shared.map((x) => x.oid)));
    const s2 = takeSnapshot(git);
    if (!snapshotsEqual(s1, s2)) {
      lastPresent = false;
      continue; // 快照变化:丢弃本次结果,重做 R0 + R5 + R6
    }
    if (present.length > 0) {
      lastPresent = true;
      continue; // 判据 e:物理对象仍在,R5 重试
    }
    return { kind: 'edge', next: { ...rec, state: 'verified', verified: snapshotRecord(s1) } };
  }
  return stay(lastPresent ? 'gc_incomplete' : 'history_unstable');
}

/** verified → cleaned(R7:入口与出口各取一次快照与 `verified` 逐项比较;变化 → 旧证明失效,回 R5 + R6) */
async function verifiedStep(
  d: PurgePortDeps,
  a: AdvanceArgs,
  rec: Extract<Active, { state: 'verified' }>,
  git: ClosedGit,
  head: string,
  lock: PersonalLockHandle,
): Promise<PersonalAdvance> {
  // 同一份捕获的快照:摘要与 `verified` 逐项比较、判据 a–e 都针对它,最后再取一次确认未变(跨快照拼不出 `cleaned` 证明)
  const verifiedOk = (): boolean => {
    const s1 = takeSnapshot(git);
    const cur = snapshotRecord(s1);
    const v = rec.verified;
    if (
      cur.tip !== v.tip ||
      cur.refs_sha256 !== v.refs_sha256 ||
      cur.reflog_sha256 !== v.reflog_sha256 ||
      cur.roots_sha256 !== v.roots_sha256
    ) {
      return false;
    }
    const c = checkCriteria(git, s1, rec.frozen, a.taintRuns);
    if (c.kind !== 'ok') return false;
    if (stillPresent(git, rec.frozen.oids, new Set(c.shared.map((x) => x.oid))).length > 0) {
      return false;
    }
    return snapshotsEqual(s1, takeSnapshot(git));
  };
  // 旧证明失效:回 `rewritten`(同一 plan_gen / target_tip),重做 R5 + R6(`verified` 字段不得带入 rewritten 形状)
  const back: PersonalAdvance = {
    kind: 'edge',
    next: {
      state: 'rewritten',
      op_id: rec.op_id,
      plan_gen: rec.plan_gen,
      taint_runs_sha256: rec.taint_runs_sha256,
      frozen: rec.frozen,
      old_head: rec.old_head,
      target_tip: rec.target_tip,
      rewritten_once: true as const,
    },
  };
  if (head !== rec.target_tip && !isAncestor(git, rec.target_tip, head)) {
    return stay('diverged_after_rewrite');
  }
  // 完成门槛:判据 a–e 与摘要同一份快照复核——失败走同一代 `verified → rewritten`(旧 blob 可能在不改任何引用的情况下被写回成悬空对象)
  if (!verifiedOk()) return back;
  const r = await d.cleanup.finalize(rec.frozen.ids, { rsi: a.held.rsi, personal: lock });
  if (r === 'pending') return stay('rollback_pending');
  if (!verifiedOk()) return back;
  return { kind: 'edge', next: { ...rec, state: 'cleaned' } };
}
