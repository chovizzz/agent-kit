/**
 * D3a 第 11 轮验收评审高 1(先于修复写成的真 git 失败用例,修复后全绿;W0-33 第 9 条①):权威记录缺失不是「已到终态」的证明。
 */
import { describe, expect, it } from 'vitest';
import { git, makeWorld, slowTests } from '../personal/repo-helpers.js';
import {
  BAD_RUN,
  SHA_X,
  X,
  commitFiles,
  drive,
  pathsAtTip,
  realPort,
  recordJson,
  refsOf,
  seedHistory,
} from './git-fixture.js';
import { syncBaseline } from './retro-fixture.js';

slowTests();

describe('高 1:权威记录缺失不是「已到终态」的证明', () => {
  it('missing_record_with_nonterminal_history_not_rewritten:历史里最后一个版本非终态,tip 只删了记录(候选文件仍在,基线已重定)→ rollback_pending,refs 不动', async () => {
    const w = await makeWorld('rr-h1-');
    await seedHistory(w);
    await commitFiles(w, [
      { path: `lifecycle/${X}.json`, content: recordJson(X, BAD_RUN, SHA_X, 'shadow', 3) },
    ]);
    const pre = await drive(realPort(w), null);
    expect(pre.stay?.code, '前提:删记录之前,非终态候选停在 rollback_pending').toBe(
      'rollback_pending',
    );
    git(w, ['rm', '-q', '--', `lifecycle/${X}.json`]);
    git(w, ['commit', '-q', '-m', 'user: drop record']);
    await syncBaseline(w); // `rsi auto rebase-baseline` 的写入等价
    expect(pathsAtTip(w), '前提:候选文件仍在、记录没了').toContain(`rules/${X}.md`);
    expect(pathsAtTip(w)).not.toContain(`lifecycle/${X}.json`);
    const before = refsOf(w);
    const out = await drive(realPort(w), null);
    expect(refsOf(w), '不得改写').toBe(before);
    expect(out.stay?.code).toBe('rollback_pending');
  });

  it('missing_record_with_terminal_history_proceeds:历史里最近的版本是终态,tip 只删了记录(基线已重定)→ 照常改写完成(对照:回溯历史不是一律拦截)', async () => {
    const w = await makeWorld('rr-h1c-');
    await seedHistory(w); // X 的版本都是 rejected(终态)
    git(w, ['rm', '-q', '--', `lifecycle/${X}.json`]);
    git(w, ['commit', '-q', '-m', 'user: drop record']);
    await syncBaseline(w);
    expect(pathsAtTip(w), '前提:记录没了').not.toContain(`lifecycle/${X}.json`);
    const out = await drive(realPort(w), null);
    expect(out.stay).toBeNull();
    expect(out.rec?.state).toBe('cleaned');
  });
});
