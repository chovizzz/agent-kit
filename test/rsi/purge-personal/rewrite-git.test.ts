/**
 * D3a 真 git:purge 改写私有仓库历史(R0–R7)。被测:`purge-git.ts` / `purge-port.ts` / `commitPersonalRewrite` 全部真实;git 经真子进程。
 * 判据 a–e(外部可观测):a 新 tip 的树无 F 路径 b 历史任一提交无 F 路径 c 无 F 的 blob d 消息无 F 标记(id / sha)e 旧对象物理已清除。
 */
import { describe, expect, it } from 'vitest';
import { rewritePersonalHead } from '../../../src/rsi/personal/commit.js';
import { gitRaw, git, makeWorld, repoDeps, slowTests, withLock } from '../personal/repo-helpers.js';
import {
  BAD_RUN,
  K,
  KEEP_RUN,
  LATE_RUN,
  SHA_K,
  SHA_X,
  X,
  Y,
  SHA_Y,
  commitFiles,
  drive,
  objectExists,
  pathsAtTip,
  realPort,
  recordJson,
  refsOf,
  seedHistory,
  step,
  tipOf,
  userCommit,
} from './git-fixture.js';

slowTests();

const allPaths = (w: Parameters<typeof git>[0]): string[] =>
  git(w, ['log', '--format=', '--name-only', 'refs/heads/rsi'])
    .split('\n')
    .filter((x) => x !== '');
const allMessages = (w: Parameters<typeof git>[0]): string =>
  git(w, ['log', '--format=%B', 'refs/heads/rsi']);

describe('主路径:改写 + 清理', () => {
  it('完整驱动 → cleaned;判据 a–e 成立;保留候选与无关文件完好;旧对象物理消失', async () => {
    const w = await makeWorld('pg-main-');
    const { c2 } = await seedHistory(w);
    const oldBlobX = git(w, ['rev-parse', `${c2}:rules/${X}.md`]);
    const oldTip = tipOf(w);
    const infos: unknown[] = [];
    const out = await drive(
      realPort(w, (i) => infos.push(i)),
      null,
    );
    expect(out.stay).toBeNull();
    expect(out.rec?.state).toBe('cleaned');
    expect(out.trail).toEqual([
      'frozen',
      'reduced',
      'planned_rewrite',
      'rewritten',
      'verified',
      'cleaned',
    ]);
    const tip = tipOf(w);
    expect(tip).not.toBe(oldTip);
    // a / b
    expect(pathsAtTip(w).some((p) => p.includes(X))).toBe(false);
    expect(allPaths(w).some((p) => p.includes(X))).toBe(false);
    // d:提交消息里的 F id 已被整条替换
    expect(allMessages(w)).not.toContain(X);
    expect(allMessages(w)).toContain('rsi: purge_rewrite redacted');
    // 保留项
    expect(pathsAtTip(w)).toEqual(
      expect.arrayContaining([`lifecycle/${K}.json`, `rules/${K}.md`, 'rules/unrelated.md']),
    );
    // c / e:blob 与旧提交在 gc 之后不可达且已物理删除
    expect(objectExists(w, oldBlobX)).toBe(false);
    expect(objectExists(w, oldTip)).toBe(false);
    expect(gitRaw(w, ['status', '--porcelain']).stdout).toBe('');
    expect(refsOf(w)).toBe(`refs/heads/rsi ${tip}`);
  });

  it('rebuild_tip_identical_across_now:不同的「现在」时钟重复重建得同一 target_tip(重建不调 commit-tree、不依赖时钟;作者 / 提交者逐字复制)', async () => {
    const w = await makeWorld('pg-det-');
    await seedHistory(w);
    const p1 = realPort(w);
    const planned = await drive(p1, null, [BAD_RUN], 'planned_rewrite');
    if (planned.rec?.state !== 'planned_rewrite') throw new Error('夹具');
    const later = realPort(w, undefined, undefined, () => new Date('2031-06-01T12:34:56.000Z'));
    const again = await step(later, { ...planned.rec, state: 'reduced', target_tip: null });
    expect(again).toMatchObject({
      kind: 'edge',
      next: { state: 'planned_rewrite', target_tip: planned.rec.target_tip },
    });
  });

  it('作者 / 提交者 / 日期逐字保留:保留提交的身份信息在改写后不变', async () => {
    const w = await makeWorld('pg-ident-');
    await seedHistory(w);
    const before = git(w, ['log', '--format=%an|%ae|%aI|%cn|%ce|%cI|%s', 'refs/heads/rsi']).split(
      '\n',
    );
    await drive(realPort(w), null);
    const after = git(w, ['log', '--format=%an|%ae|%aI|%cn|%ce|%cI|%s', 'refs/heads/rsi']).split(
      '\n',
    );
    // 提交数不变(只重写,不丢提交);身份 / 日期逐项相同;主题只允许被整条替换为固定文案
    expect(after.length).toBe(before.length);
    for (let i = 0; i < before.length; i++) {
      const [b, a] = [before[i]!.split('|'), after[i]!.split('|')];
      expect(a.slice(0, 6)).toEqual(b.slice(0, 6));
    }
  });

  it('无命中的 taint run(F 为空)→ 不改历史:target_tip 与旧 tip 逐字相同,CAS 免做,仍走完到 cleaned', async () => {
    const w = await makeWorld('pg-empty-');
    await seedHistory(w);
    const old = tipOf(w);
    const out = await drive(realPort(w), null, ['run-nothing']);
    expect(out.rec?.state).toBe('cleaned');
    expect(tipOf(w)).toBe(old);
  });

  it('unknown_provenance:缺 source_proposal 的候选不纳入 F,只作为报告项给观察者', async () => {
    const w = await makeWorld('pg-unk-');
    await seedHistory(w);
    await commitFiles(w, [{ path: `lifecycle/${Y}.json`, content: recordJson(Y, null, SHA_Y) }]);
    const infos: { provenanceUnknown?: readonly string[] }[] = [];
    const out = await drive(
      realPort(w, (i) => infos.push(i)),
      null,
    );
    expect(out.rec?.state).toBe('cleaned');
    expect(infos.flatMap((i) => [...(i.provenanceUnknown ?? [])])).toContain(Y);
    expect(pathsAtTip(w)).toContain(`lifecycle/${Y}.json`);
    expect(pathsAtTip(w).some((p) => p.includes(X))).toBe(false);
  });
});

describe('前提不满足 → 需人处置类 stay,历史与引用逐字不动', () => {
  it('extra_refs:有 refs/heads/rsi 以外的引用(标签)→ stay,不删用户引用', async () => {
    const w = await makeWorld('pg-refs-');
    await seedHistory(w);
    git(w, ['tag', 'user-tag', tipOf(w)]);
    const before = refsOf(w);
    const out = await drive(realPort(w), null);
    expect(out.stay?.code).toBe('extra_refs');
    expect(refsOf(w)).toBe(before);
  });

  it('history_not_linear:含合并提交 → stay', async () => {
    const w = await makeWorld('pg-merge-');
    const { c1 } = await seedHistory(w);
    const tree = git(w, ['rev-parse', 'refs/heads/rsi^{tree}']);
    const side = git(w, ['commit-tree', '-p', c1, '-m', 'side', tree]);
    const merge = git(w, ['commit-tree', '-p', tipOf(w), '-p', side, '-m', 'merge', tree]);
    git(w, ['update-ref', 'refs/heads/rsi', merge, tipOf(w)]);
    const before = refsOf(w);
    const out = await drive(realPort(w), null);
    expect(out.stay?.code).toBe('history_not_linear');
    expect(refsOf(w)).toBe(before);
  });

  it('frozen_set_overflow:F 超上限 → stay frozen_set_too_large,不截断', async () => {
    const w = await makeWorld('pg-big-');
    await seedHistory(w);
    // 1001 个同源候选 > RSI_PURGE_FROZEN_MAX.ids(1000)
    const files = Array.from({ length: 1001 }, (_, i) => {
      const id = `ra_${i.toString(16).padStart(12, '0')}`;
      return { path: `lifecycle/${id}.json`, content: recordJson(id, BAD_RUN, SHA_X) };
    });
    // 经 git fast-import 一次性造出这个大提交(逐文件走 commitPersonal 要数分钟);之后 reset --hard 让工作树与新 tip 一致
    const base = tipOf(w);
    const entries = files.map(
      (f) => `M 100644 inline ${f.path}\ndata ${Buffer.byteLength(f.content)}\n${f.content}\n`,
    );
    const stream =
      `commit refs/heads/rsi\ncommitter t <t@example.invalid> 1700000000 +0000\n` +
      `data 4\nbulk\nfrom ${base}\n${entries.join('')}`;
    git(w, ['fast-import', '--quiet'], { input: stream });
    git(w, ['reset', '--hard', 'refs/heads/rsi']);
    // 与「经 commitPersonal 写入」等价:同步私有仓库记录的 head(head.json),否则 openPersonalRepo 先判 personal_repo_diverged
    await withLock(w, (locks) => rewritePersonalHead(repoDeps(w), locks, 'baseline', tipOf(w)));
    const before = refsOf(w);
    const out = await drive(realPort(w), null);
    expect(out.stay?.code).toBe('frozen_set_too_large');
    expect(refsOf(w)).toBe(before);
  });

  it('history_unclassifiable:历史里有无法解析的候选记录 → stay,不猜', async () => {
    const w = await makeWorld('pg-garbage-');
    await seedHistory(w);
    await commitFiles(w, [{ path: `lifecycle/${Y}.json`, content: '{not json' }]);
    const out = await drive(realPort(w), null);
    expect(out.stay?.code).toBe('history_unclassifiable');
  });
});

describe('rollback_pending:F 里有候选尚未到终态', () => {
  it('F 的成员在权威记录里还是非终态(proposed)→ 暂态 stay rollback_pending,历史不动;转终态后再推进即通过', async () => {
    const w = await makeWorld('pg-pending-');
    await seedHistory(w);
    await commitFiles(w, [
      { path: `lifecycle/${X}.json`, content: recordJson(X, BAD_RUN, SHA_X, 'proposed', 3) },
    ]);
    const tip = tipOf(w);
    const port = realPort(w);
    const out = await drive(port, null);
    expect(out.stay?.code).toBe('rollback_pending');
    expect(out.rec?.state).toBe('frozen');
    expect(tipOf(w)).toBe(tip);
    await commitFiles(w, [
      { path: `lifecycle/${X}.json`, content: recordJson(X, BAD_RUN, SHA_X, 'rejected', 4) },
    ]);
    // 新提交使 old_head 前移:从**落盘的 frozen 记录**续做(旧 old_head / 旧 F),由 T2 并入重规划;最终完成且原冻结成员已清除
    const again = await drive(port, out.rec);
    expect(again.rec?.state).toBe('cleaned');
    expect(pathsAtTip(w).some((p) => p.includes(X))).toBe(false);
  });
});

describe('E1:规划期间出现新写入', () => {
  it('manual_commit_before_cas:planned_rewrite 之后别的写者提交了新成员 → 回 frozen(plan_gen+1,frozen 并集),最终新成员也被清除', async () => {
    const w = await makeWorld('pg-e1-');
    await seedHistory(w);
    const port = realPort(w);
    const planned = await drive(port, null, [BAD_RUN], 'planned_rewrite');
    expect(planned.rec?.state).toBe('planned_rewrite');
    // 新的同源候选(来源 run-bad)在规划之后被提交
    const Z = 'ra_e5e5e5e5e5e5';
    await commitFiles(w, [
      { path: `lifecycle/${Z}.json`, content: recordJson(Z, BAD_RUN, 'f'.repeat(64)) },
    ]);
    const next = await step(port, planned.rec);
    expect(next.kind).toBe('edge');
    if (next.kind !== 'edge' || next.next.state !== 'frozen')
      throw new Error(`应回 frozen:${JSON.stringify(next)}`);
    expect(next.next.plan_gen).toBe(2);
    expect(next.next.frozen.ids).toEqual(expect.arrayContaining([X, Z]));
    const fin = await drive(port, next.next);
    expect(fin.rec?.state).toBe('cleaned');
    expect(pathsAtTip(w).some((p) => p.includes(Z) || p.includes(X))).toBe(false);
  });

  it('用户在清理前提交了无关内容:被并入后保留(提交不丢),F 路径仍清除', async () => {
    const w = await makeWorld('pg-user-');
    await seedHistory(w);
    const port = realPort(w);
    const frozenRec = await drive(port, null, [BAD_RUN], 'frozen');
    userCommit(w, 'rules/mine.md', 'mine\n', 'my own note ünïcode');
    const fin = await drive(port, frozenRec.rec);
    expect(fin.rec?.state).toBe('cleaned');
    expect(pathsAtTip(w)).toContain('rules/mine.md');
    expect(allMessages(w)).toContain('my own note ünïcode');
  });

  it('LATE_RUN 与 KEEP_RUN 不在 taint 集合内的候选不被误删', async () => {
    const w = await makeWorld('pg-keep-');
    await seedHistory(w);
    await commitFiles(w, [
      { path: `lifecycle/${Y}.json`, content: recordJson(Y, LATE_RUN, SHA_Y) },
    ]);
    const out = await drive(realPort(w), null, [BAD_RUN]);
    expect(out.rec?.state).toBe('cleaned');
    expect(pathsAtTip(w)).toEqual(
      expect.arrayContaining([`lifecycle/${Y}.json`, `lifecycle/${K}.json`]),
    );
    void KEEP_RUN;
  });
});

describe('E2 / 物理清理', () => {
  it('rewritten 之后新提交重新引入 F 路径 → 判据失败走 E2:回 frozen(plan_gen+1),再次改写后清除', async () => {
    const w = await makeWorld('pg-e2-');
    await seedHistory(w);
    const port = realPort(w);
    const rw = await drive(port, null, [BAD_RUN], 'rewritten');
    expect(rw.rec?.state).toBe('rewritten');
    await commitFiles(w, [{ path: `rules/${X}.md`, content: 'SECRET-AGAIN\n' }]);
    const next = await step(port, rw.rec);
    expect(next.kind).toBe('edge');
    if (next.kind !== 'edge' || next.next.state !== 'frozen')
      throw new Error(`应回 frozen:${JSON.stringify(next)}`);
    expect(next.next.plan_gen).toBe((rw.rec as { plan_gen: number }).plan_gen + 1);
    const fin = await drive(port, next.next);
    expect(fin.rec?.state).toBe('cleaned');
    expect(pathsAtTip(w).some((p) => p.includes(X))).toBe(false);
  });

  it('diverged_after_rewrite:rewritten 之后 HEAD 被 reset 到旧历史 → stay,不动引用', async () => {
    const w = await makeWorld('pg-div-');
    const { c1 } = await seedHistory(w);
    const port = realPort(w);
    const rw = await drive(port, null, [BAD_RUN], 'rewritten');
    // 用 reset --hard(同步索引与工作树):只动 update-ref 会让工作树相对新 HEAD 变脏,那是另一条停留原因 worktree_conflict
    git(w, ['reset', '--hard', c1]);
    const before = refsOf(w);
    const out = await step(port, rw.rec);
    expect(out).toMatchObject({ kind: 'stay', code: 'diverged_after_rewrite' });
    expect(refsOf(w)).toBe(before);
  });

  it('verified 之后快照变化(新增 reflog / 引用)→ 回 rewritten(旧证明失效),再次验证后 cleaned', async () => {
    const w = await makeWorld('pg-snap-');
    await seedHistory(w);
    const port = realPort(w);
    const v = await drive(port, null, [BAD_RUN], 'verified');
    expect(v.rec?.state).toBe('verified');
    await commitFiles(w, [{ path: 'rules/after.md', content: 'after\n' }]);
    const r = await step(port, v.rec);
    expect(r.kind).toBe('edge');
    if (r.kind === 'edge') expect(r.next.state).toBe('rewritten');
    const nxt = r.kind === 'edge' ? r.next : null;
    expect(nxt).not.toBeNull();
    const fin = await drive(port, nxt);
    expect(fin.rec?.state).toBe('cleaned');
  });
});

describe('终态与不存在', () => {
  it('终态记录幂等回显;仓库不存在(CAS 之前)→ absent', async () => {
    const w = await makeWorld('pg-term-');
    const port = realPort(w);
    const r = await step(port, null);
    expect(r).toMatchObject({ kind: 'edge', next: { state: 'absent' } });
    if (r.kind !== 'edge') return;
    expect(await step(port, r.next)).toEqual({ kind: 'edge', next: r.next });
  });

  it('SHA_X 只作为内容摘要出现于记录;消息里含 content_sha256 的提交整条被替换(判据 d 的 sha 分支)', async () => {
    const w = await makeWorld('pg-sha-');
    await seedHistory(w);
    await commitFiles(w, [{ path: 'rules/note.md', content: 'n\n' }], { message: `note ${SHA_X}` });
    await drive(realPort(w), null);
    expect(allMessages(w)).not.toContain(SHA_X);
  });
});

describe('CAS 与清理前的再核', () => {
  it('forged_target_tip_rejected_before_cas:planned_rewrite 记录的 target_tip 被换成别的真实提交 → personal_record_invalid,引用 / 工作树不动', async () => {
    const w = await makeWorld('pg-forge-');
    const { c1 } = await seedHistory(w);
    const port = realPort(w);
    const p = await drive(port, null, [BAD_RUN], 'planned_rewrite');
    if (p.rec?.state !== 'planned_rewrite') throw new Error('夹具');
    const before = refsOf(w);
    const r = await step(port, { ...p.rec, target_tip: c1 });
    expect(r).toMatchObject({ kind: 'stay', code: 'personal_record_invalid' });
    expect(refsOf(w)).toBe(before);
    expect(gitRaw(w, ['status', '--porcelain']).stdout).toBe('');
  });

  it('forged_target_tip_same_tree_rejected_before_cas:同一棵树、不同提交 OID 的目标也不通过(独立于树校验)', async () => {
    const w = await makeWorld('pg-forge2-');
    await seedHistory(w);
    const port = realPort(w);
    const p = await drive(port, null, [BAD_RUN], 'planned_rewrite');
    if (p.rec?.state !== 'planned_rewrite') throw new Error('夹具');
    const tree = git(w, ['rev-parse', `${p.rec.target_tip}^{tree}`]);
    const forged = git(w, ['commit-tree', tree, '-m', 'forged'], {
      env: { GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' },
    });
    expect(forged).not.toBe(p.rec.target_tip);
    const before = refsOf(w);
    const r = await step(port, { ...p.rec, target_tip: forged });
    expect(r).toMatchObject({ kind: 'stay', code: 'personal_record_invalid' });
    expect(refsOf(w)).toBe(before);
  });

  it('real_port_recheck_false_blocks_cas:计划在 CAS 前失效(recheck 为假)→ 不改引用、不返回 rewritten', async () => {
    const w = await makeWorld('pg-recheck-');
    await seedHistory(w);
    const port = realPort(w);
    const p = await drive(port, null, [BAD_RUN], 'planned_rewrite');
    const before = refsOf(w);
    const r = await step(port, p.rec, [BAD_RUN], { recheck: async () => false });
    expect(r).toMatchObject({ kind: 'stay', code: 'personal_record_invalid' });
    expect(refsOf(w)).toBe(before);
  });

  it('extra_ref_after_plan_blocks_cas:R3 与 CAS 之间出现别的引用 → extra_refs,rsi 引用不动', async () => {
    const w = await makeWorld('pg-late-ref-');
    await seedHistory(w);
    const port = realPort(w);
    const p = await drive(port, null, [BAD_RUN], 'planned_rewrite');
    git(w, ['tag', 'late-tag', tipOf(w)]);
    const old = tipOf(w);
    const r = await step(port, p.rec);
    expect(r).toMatchObject({ kind: 'stay', code: 'extra_refs' });
    expect(tipOf(w)).toBe(old);
  });

  it('extra_ref_after_cas_blocks_cleanup:CAS 之后出现别的分支 → 先 extra_refs,不清它的 reflog(破坏性清理之前再核 R0)', async () => {
    const w = await makeWorld('pg-late-ref2-');
    await seedHistory(w);
    const port = realPort(w);
    const rw = await drive(port, null, [BAD_RUN], 'rewritten');
    git(w, ['update-ref', 'refs/heads/other', tipOf(w)]);
    const reflogBefore = gitRaw(w, ['reflog', 'show', 'refs/heads/other']).stdout;
    const r = await step(port, rw.rec);
    expect(r).toMatchObject({ kind: 'stay', code: 'extra_refs' });
    expect(gitRaw(w, ['reflog', 'show', 'refs/heads/other']).stdout).toBe(reflogBefore);
  });

  it('verified_gate_rechecks_physical_objects_after_finalize:finalize 期间旧 blob 被写回成悬空对象(引用 / reflog 摘要不变)→ 出口复核发现,回 rewritten', async () => {
    const w = await makeWorld('pg-phys-exit-');
    await seedHistory(w);
    let wrote = false;
    const port = realPort(w, undefined, {
      finalize: async () => {
        git(w, ['hash-object', '-w', '--stdin'], { input: 'SECRET-CONTENT-OF-X\n' });
        wrote = true;
        return 'done';
      },
    });
    const v = await drive(port, null, [BAD_RUN], 'verified');
    const r = await step(port, v.rec);
    expect(wrote).toBe(true);
    expect(r.kind).toBe('edge');
    if (r.kind === 'edge') expect(r.next.state).toBe('rewritten');
  });

  it('record_blob_at_other_lifecycle_path_unclassifiable:同一记录 blob 出现在别的 lifecycle 路径(blob 缓存命中)→ history_unclassifiable,不猜', async () => {
    const w = await makeWorld('pg-alias-id-');
    await seedHistory(w);
    await commitFiles(w, [
      { path: `lifecycle/${Y}.json`, content: recordJson(K, KEEP_RUN, SHA_K) },
    ]);
    const out = await drive(realPort(w), null);
    expect(out.stay?.code).toBe('history_unclassifiable');
  });

  it('verified_gate_rechecks_physical_objects:verified 之后只把旧 blob 写回成悬空对象(引用 / reflog 摘要都不变)→ 不得 cleaned,回 rewritten,再清后才完成', async () => {
    const w = await makeWorld('pg-phys-');
    const { c2 } = await seedHistory(w);
    const oldBlob = git(w, ['rev-parse', `${c2}:rules/${X}.md`]);
    let finalized = 0;
    const port = realPort(w, undefined, {
      finalize: async () => {
        finalized += 1;
        return 'done';
      },
    });
    const v = await drive(port, null, [BAD_RUN], 'verified');
    expect(v.rec?.state).toBe('verified');
    expect(objectExists(w, oldBlob)).toBe(false);
    git(w, ['hash-object', '-w', '--stdin'], { input: 'SECRET-CONTENT-OF-X\n' });
    expect(objectExists(w, oldBlob)).toBe(true);
    const r = await step(port, v.rec);
    expect(r.kind).toBe('edge');
    if (r.kind === 'edge') expect(r.next.state).toBe('rewritten');
    expect(finalized).toBe(0); // 入口复核就已拦下:finalize(删工作副本)一次都不得被调用
    const nxt = r.kind === 'edge' ? r.next : null;
    expect(nxt).not.toBeNull();
    const fin = await drive(port, nxt);
    expect(fin.rec?.state).toBe('cleaned');
    expect(objectExists(w, oldBlob)).toBe(false);
  });
});

describe('冻结路径是目录', () => {
  it('frozen_path_is_dir_unclassifiable:冻结路径 rules/<id>.md 在某个提交里是目录(其下有文件)→ history_unclassifiable,不删子树、不宣告完成', async () => {
    const w = await makeWorld('pg-dir-');
    await seedHistory(w);
    // 新候选 Z(来源 run-bad):它的目标路径只以「目录」形态出现
    const Z = 'ra_f6f6f6f6f6f6';
    await commitFiles(w, [
      { path: `lifecycle/${Z}.json`, content: recordJson(Z, BAD_RUN, 'f'.repeat(64)) },
      { path: `rules/${Z}.md/child.txt`, content: 'nested\n' },
    ]);
    const before = refsOf(w);
    const out = await drive(realPort(w), null);
    expect(out.stay?.code).toBe('history_unclassifiable');
    expect(refsOf(w)).toBe(before);
  });
});
