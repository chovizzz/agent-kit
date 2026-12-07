/**
 * D3a 第 11 轮验收评审的对照 / 证伪用例(现状应全绿):
 *  高 1 的「外部 git 直接删记录」路径已被既有基线检查拒绝(`lifecycle/**` 的非新增改动 → situation ② → personal_repo_diverged),
 *  只有「用户随后 `rsi auto rebase-baseline`」这条授权路径才会让缺记录的 tip 通过入口(那条见 retro-red.test.ts)。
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

slowTests();

describe('高 1 的外部 git 路径已被基线检查拒绝', () => {
  it('external_git_record_delete_rejected_by_baseline:外部提交删 lifecycle 记录、基线未重定 → personal_repo_diverged,refs 不动', async () => {
    const w = await makeWorld('rc-h1-');
    await seedHistory(w);
    await commitFiles(w, [
      { path: `lifecycle/${X}.json`, content: recordJson(X, BAD_RUN, SHA_X, 'shadow', 3) },
    ]);
    git(w, ['rm', '-q', '--', `lifecycle/${X}.json`]);
    git(w, ['commit', '-q', '-m', 'user: drop record']);
    expect(pathsAtTip(w)).not.toContain(`lifecycle/${X}.json`);
    const before = refsOf(w);
    const out = await drive(realPort(w), null);
    expect(out.stay?.code).toBe('personal_repo_diverged');
    expect(refsOf(w)).toBe(before);
  });

  it('nonterminal_record_present_stays_rollback_pending:记录在、非终态 → rollback_pending(对照)', async () => {
    const w = await makeWorld('rc-h1b-');
    await seedHistory(w);
    await commitFiles(w, [
      { path: `lifecycle/${X}.json`, content: recordJson(X, BAD_RUN, SHA_X, 'shadow', 3) },
    ]);
    const before = refsOf(w);
    const out = await drive(realPort(w), null);
    expect(out.stay?.code).toBe('rollback_pending');
    expect(refsOf(w)).toBe(before);
  });
});
