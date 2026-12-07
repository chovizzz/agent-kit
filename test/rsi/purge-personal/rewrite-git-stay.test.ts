/**
 * D3a 真 git:purge 改写私有仓库历史(R0–R7)—— rewrite-git-stay(由 rewrite-git.test.ts 按主题拆分,用例标题与断言不变;共享夹具在 git-fixture.ts)。
 * 判据 a–e(外部可观测):a 新 tip 的树无 F 路径 b 历史任一提交无 F 路径 c 无 F 的 blob d 消息无 F 标记(id / sha)e 旧对象物理已清除。
 */
import { describe, expect, it } from 'vitest';
import { rewritePersonalHead } from '../../../src/rsi/personal/commit.js';
import { git, makeWorld, repoDeps, withLock, slowTests } from '../personal/repo-helpers.js';
import {
  BAD_RUN,
  commitFiles,
  drive,
  pathsAtTip,
  realPort,
  recordJson,
  refsOf,
  seedHistory,
  SHA_X,
  tipOf,
  X,
  Y,
} from './git-fixture.js';

slowTests();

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
