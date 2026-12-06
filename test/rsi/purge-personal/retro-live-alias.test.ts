/**
 * D3a 第 11 轮验收评审高 2 与中「E2 不可修复别名空转」(先于修复写成的真 git 失败用例,修复后全绿;W0-33 第 9 条②④):reflog-only 提交写到冻结路径的 blob 在 tip 里仍有别名。
 */
import { describe, expect, it } from 'vitest';
import type { PurgeInfo } from '../../../src/rsi/personal/purge-port.js';
import { git, gitRaw, makeWorld, slowTests } from '../personal/repo-helpers.js';
import {
  BAD_RUN,
  K,
  KEEP_RUN,
  SHA_K,
  X,
  commitFiles,
  drive,
  objectExists,
  pathsAtTip,
  realPort,
  recordJson,
  seedHistory,
  step,
  tipOf,
} from './git-fixture.js';
import { blobOid, driveBounded, resetAndSync } from './retro-fixture.js';

slowTests();

describe('高 2:reflog-only 提交写到冻结路径的 blob,tip 里仍有别名', () => {
  it('reflog_only_blob_alive_at_ordinary_path_reported_shared:别名在普通保留路径 → 完成,sharedBlobRetained 列出该 oid 与路径', async () => {
    const w = await makeWorld('rr-h2a-');
    await seedHistory(w);
    const rw = await drive(realPort(w), null, [BAD_RUN], 'rewritten');
    const target = (rw.rec as { target_tip: string }).target_tip;
    const LEAK = 'LEAK-ONLY-IN-REFLOG\n';
    const d = await commitFiles(w, [{ path: `rules/${X}.md`, content: LEAK }]);
    await resetAndSync(w, target); // d 此后只剩 reflog 引用
    await commitFiles(w, [{ path: 'rules/keep-copy.md', content: LEAK }]);
    const leak = blobOid(w, LEAK);
    expect(gitRaw(w, ['merge-base', '--is-ancestor', d, tipOf(w)]).status, '前提').toBe(1);
    expect(git(w, ['rev-parse', `${tipOf(w)}:rules/keep-copy.md`]), '前提:tip 里有别名').toBe(leak);
    const infos: PurgeInfo[] = [];
    const fin = await drive(
      realPort(w, (i) => infos.push(i)),
      rw.rec,
    );
    expect(fin.rec?.state, '前提:普通别名不阻断完成').toBe('cleaned');
    expect(infos.flatMap((i) => [...(i.sharedBlobRetained ?? [])])).toContainEqual({
      oid: leak,
      path: 'rules/keep-copy.md',
    });
    expect(objectExists(w, leak), '共享 blob 保留').toBe(true);
  });

  it('reflog_only_blob_alive_at_lifecycle_path_not_completed:别名是另一个候选的合法 lifecycle 记录 → 不得宣告完成', async () => {
    const w = await makeWorld('rr-h2b-');
    await seedHistory(w);
    const rw = await drive(realPort(w), null, [BAD_RUN], 'rewritten');
    const target = (rw.rec as { target_tip: string }).target_tip;
    const kRec = recordJson(K, KEEP_RUN, SHA_K);
    await commitFiles(w, [{ path: `rules/${X}.md`, content: kRec }]);
    await resetAndSync(w, target);
    expect(blobOid(w, kRec), '前提:复制出的 blob 与 tip 里 K 的记录是同一对象').toBe(
      git(w, ['rev-parse', `${tipOf(w)}:lifecycle/${K}.json`]),
    );
    const fin = await drive(realPort(w), rw.rec);
    expect(fin.rec?.state, '不得完成').not.toBe('cleaned');
    expect(fin.stay?.code).toBe('history_unclassifiable');
    expect(pathsAtTip(w), 'K 的记录原样保留').toContain(`lifecycle/${K}.json`);
  });
});

describe('中:E2 不可修复的别名不空转', () => {
  it('e2_unrepairable_lifecycle_alias_stays_without_new_generation:待清除候选的规则路径上放着 K 的合法记录字节 → 固定停留,plan_gen 不再上涨,K 的记录保留', async () => {
    const w = await makeWorld('rr-e2u-');
    await seedHistory(w);
    const kRec = recordJson(K, KEEP_RUN, SHA_K);
    await commitFiles(w, [{ path: `rules/${X}.md`, content: kRec }]);
    expect(blobOid(w, kRec), '前提:两个路径是同一个 blob').toBe(
      git(w, ['rev-parse', `${tipOf(w)}:lifecycle/${K}.json`]),
    );
    const r = await driveBounded(w, null, 24);
    expect(r.stay, '应固定停留(不得一直换代)').not.toBeNull();
    expect(Math.max(...r.gens), 'plan_gen 停在进入 rewritten 时的值').toBe(1);
    expect(r.stay?.code).toBe('history_unclassifiable');
    const again = await step(realPort(w), r.rec);
    expect(again).toMatchObject({ kind: 'stay', code: r.stay?.code });
    expect(pathsAtTip(w)).toContain(`lifecycle/${K}.json`);
  });
});
