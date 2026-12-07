/**
 * D3a 真 git:purge 改写私有仓库历史(R0–R7)—— rewrite-git-cas(由 rewrite-git.test.ts 按主题拆分,用例标题与断言不变;共享夹具在 git-fixture.ts)。
 * 判据 a–e(外部可观测):a 新 tip 的树无 F 路径 b 历史任一提交无 F 路径 c 无 F 的 blob d 消息无 F 标记(id / sha)e 旧对象物理已清除。
 */
import { describe, expect, it } from 'vitest';
import { gitRaw, git, makeWorld, slowTests } from '../personal/repo-helpers.js';
import {
  BAD_RUN,
  commitFiles,
  drive,
  K,
  KEEP_RUN,
  realPort,
  recordJson,
  refsOf,
  seedHistory,
  SHA_K,
  step,
  tipOf,
} from './git-fixture.js';

slowTests();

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

  it('record_blob_at_other_lifecycle_path_unclassifiable:同一记录 blob 出现在别的 lifecycle 路径(blob 缓存命中)→ history_unclassifiable,不猜', async () => {
    const w = await makeWorld('pg-alias-id-');
    await seedHistory(w);
    // 别名路径的 id 必须排在 K 之后:树条目按路径排序,先见到 K 才会在别名处命中 blob 缓存;
    // 排在前面则首次解析就因 id 与路径不符抛出,缓存分支的校验根本没走到(变异 record_id_path_cache_hit_unchecked 会存活)
    const ALIAS = 'ra_d4d4d4d4d4d4';
    await commitFiles(w, [
      { path: `lifecycle/${ALIAS}.json`, content: recordJson(K, KEEP_RUN, SHA_K) },
    ]);
    const out = await drive(realPort(w), null);
    expect(out.stay?.code).toBe('history_unclassifiable');
  });
});
