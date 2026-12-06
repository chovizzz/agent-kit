/**
 * D3a 真 git:purge 改写私有仓库历史(R0–R7)—— rewrite-git-e1(由 rewrite-git.test.ts 按主题拆分,用例标题与断言不变;共享夹具在 git-fixture.ts)。
 * 判据 a–e(外部可观测):a 新 tip 的树无 F 路径 b 历史任一提交无 F 路径 c 无 F 的 blob d 消息无 F 标记(id / sha)e 旧对象物理已清除。
 */
import { describe, expect, it } from 'vitest';
import { makeWorld, slowTests } from '../personal/repo-helpers.js';
import {
  allMessages,
  BAD_RUN,
  commitFiles,
  drive,
  K,
  KEEP_RUN,
  LATE_RUN,
  pathsAtTip,
  realPort,
  recordJson,
  seedHistory,
  SHA_Y,
  step,
  userCommit,
  X,
  Y,
} from './git-fixture.js';

slowTests();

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
