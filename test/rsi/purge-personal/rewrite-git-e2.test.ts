/**
 * D3a 真 git:purge 改写私有仓库历史(R0–R7)—— rewrite-git-e2(由 rewrite-git.test.ts 按主题拆分,用例标题与断言不变;共享夹具在 git-fixture.ts)。
 * 判据 a–e(外部可观测):a 新 tip 的树无 F 路径 b 历史任一提交无 F 路径 c 无 F 的 blob d 消息无 F 标记(id / sha)e 旧对象物理已清除。
 */
import { describe, expect, it } from 'vitest';
import { git, makeWorld, slowTests } from '../personal/repo-helpers.js';
import {
  BAD_RUN,
  commitFiles,
  drive,
  pathsAtTip,
  realPort,
  refsOf,
  seedHistory,
  step,
  X,
} from './git-fixture.js';

slowTests();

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

  it('rewritten 之后新提交以相同字节重新引入 F 路径(oid 已在 F 内,补扫不命中)→ 判据 b 失败走 E2:回 frozen(plan_gen+1),再次改写后清除', async () => {
    // 与上一条的区别:上一条写进冻结路径的是新内容(新 blob OID),R5 前补扫先把它并入 F 换代,到不了判据;这里是**同一份字节**(OID 已在 `frozen.oids`),
    // 补扫看不到,只有判据 a–d 的 `reintroduced` 分支能发现它——该分支的唯一覆盖(变异 reintroduced_ignored)
    const w = await makeWorld('pg-e2b-');
    await seedHistory(w); // rules/X.md = 'SECRET-CONTENT-OF-X\n'
    const port = realPort(w);
    const rw = await drive(port, null, [BAD_RUN], 'rewritten');
    expect(rw.rec?.state).toBe('rewritten');
    await commitFiles(w, [{ path: `rules/${X}.md`, content: 'SECRET-CONTENT-OF-X\n' }]);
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
