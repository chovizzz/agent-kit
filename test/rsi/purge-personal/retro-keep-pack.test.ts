/**
 * D3a 第 11 轮验收评审中 1(先于修复写成的真 git 失败用例,修复后全绿;W0-33 第 9 条③):消息含候选 id 的旧提交被 .keep pack 留住。
 */
import { describe, expect, it } from 'vitest';
import { git, gitRaw, makeWorld, slowTests, writeUserFile } from '../personal/repo-helpers.js';
import { X, drive, objectExists, realPort, seedHistory } from './git-fixture.js';

slowTests();

describe('中:旧提交消息经 .keep pack 留存', () => {
  it('redacted_commit_kept_by_keep_pack_is_gc_incomplete:消息含候选 id 的旧提交被 .keep pack 留住 → gc_incomplete(对象库声明不能只覆盖 blob)', async () => {
    const w = await makeWorld('rr-keep-');
    const { c2 } = await seedHistory(w); // c2 的消息含 X 的 id
    const packed = gitRaw(w, ['pack-objects', `${w.h.repoDir}/.git/objects/pack/pack`], {
      input: `${c2}\n`,
    });
    expect(packed.status, '前提').toBe(0);
    await writeUserFile(w, `.git/objects/pack/pack-${packed.stdout.trim()}.keep`, '');
    expect(git(w, ['log', '-1', '--format=%B', c2])).toContain(X);
    const out = await drive(realPort(w), null);
    expect(objectExists(w, c2), '前提:旧提交仍在 .keep pack 里').toBe(true);
    expect(out.stay?.code).toBe('gc_incomplete');
  });
});
