/**
 * D3a 真 git:purge 改写私有仓库历史(R0–R7)—— rewrite-git-physical(由 rewrite-git.test.ts 按主题拆分,用例标题与断言不变;共享夹具在 git-fixture.ts)。
 * 判据 a–e(外部可观测):a 新 tip 的树无 F 路径 b 历史任一提交无 F 路径 c 无 F 的 blob d 消息无 F 标记(id / sha)e 旧对象物理已清除。
 */
import { describe, expect, it } from 'vitest';
import { git, makeWorld, slowTests } from '../personal/repo-helpers.js';
import { BAD_RUN, drive, objectExists, realPort, seedHistory, step, X } from './git-fixture.js';

slowTests();

describe('CAS 与清理前的再核', () => {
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
