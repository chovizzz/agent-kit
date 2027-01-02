/**
 * V1b 回滚类条款的行为用例:分叉 / 属主变化下的撤销(真 git)、崩溃续做、按日期回滚。期望值手写,相位显式注入。
 */
import { describe, expect, it } from 'vitest';
import { selectRollbackTo } from '../../../src/rsi/auto/select-rollback.js';
import { readRevocations } from '../../../src/rsi/personal/home-state.js';
import { resumeAll, startRollback } from '../../../src/rsi/personal/rollback.js';
import { makeFx, runWrite } from '../auto/write-fixture.js';
import { git, makeWorld, slowTests, writeUserFile } from '../personal/repo-helpers.js';
import { entry, rec } from '../personal/transition-fixture.js';
import { runClear, setup, shadowRec } from './w7-clear-fixture.js';
import { Crash, ID, SHA, V1A, canaryRec, harmReq, recordOf, world7 } from './w7-fixture.js';

slowTests();

describe('人工分叉下的撤销', () => {
  it('R21-9.3a 分叉与属主变化都只推迟仓库部分:凭据照写;HEAD、索引、工作树原样', async () => {
    for (const cause of ['diverged', 'owner_changed'] as const) {
      const w = await makeWorld('v1b-93a-');
      await setup(w, shadowRec());
      if (cause === 'diverged') await writeUserFile(w, 'rules/base.md', 'user edit\n');
      const snapshot = (): string[] => [
        git(w, ['rev-parse', 'HEAD']),
        git(w, ['ls-files', '--stage']),
        git(w, ['status', '--porcelain']),
      ];
      const before = snapshot();
      const { report } = await runClear(w, {
        phase: V1A,
        write: true,
        recorded: true,
        ...(cause === 'owner_changed' ? { ownerRepoFp: 'f'.repeat(16) } : {}),
      });
      expect(report.outcomes, cause).toMatchObject([
        { status: 'revocation_complete', repoRemoval: 'deferred' },
      ]);
      expect(await readRevocations(w.h), cause).toMatchObject({
        kind: 'ok',
        value: [{ candidate_id: ID, content_sha256: SHA }],
      });
      expect(snapshot(), cause).toEqual(before);
    }
  });
});

/** 结局归一成字符串再断言:没走到预定的崩溃点时红在断言上,而不是 `.rejects` 的运行故障 */
const outcome = (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'resolved',
    (e: unknown) => (e instanceof Crash ? 'crash' : 'other'),
  );

describe('回滚崩溃续做', () => {
  it('R21-9.6 四个子状态各崩一次、续做时在下一子状态再崩一次 → 第三次续做仍到终态', async () => {
    for (const [first, second] of [
      ['journal:rollback_requested', 'journal:injection_disabled'],
      ['journal:injection_disabled', 'journal:static_removal_pending'],
      ['journal:static_removal_pending', 'journal:rollback_complete'],
      ['journal:rollback_complete', 'before:journal_remove'],
    ] as const) {
      const w = world7();
      w.crashAt(first);
      expect(await outcome(startRollback(w.d, harmReq())), first).toBe('crash');
      w.crashAt(second);
      expect(await outcome(resumeAll(w.d)), second).toBe('crash');
      await resumeAll(w.d);
      expect(recordOf(w).lifecycle, first).toBe('rolled_back');
      expect(w.txns.size, first).toBe(0);
      expect(w.revs, first).toHaveLength(1);
      expect([...w.effectApplied.values()], first).toEqual([1]);
      expect(w.repoFiles.size, first).toBe(0);
    }
  });
});

describe('按日期回滚', () => {
  const ID2 = 'ra_bbbbbbbbbbbb';
  const on = (day: string) => [entry(1), entry(2, 'canary', `2026-11-${day}T00:00:00Z`)];

  it('R21-12.7 逐个回滚该日之后进入 canary 的候选:晚进入者先回滚并到终态;当日进入者与 shadow 不动', async () => {
    const w7 = world7({ record: null });
    w7.store.put(canaryRec({ transitions: on('03') }));
    w7.store.put(
      canaryRec({
        id: ID2,
        content_sha256: 'b'.repeat(64),
        target_paths: ['rules/ra_bbbbbbbbbbbb.md'],
        transitions: on('05'),
      }),
    );
    w7.store.put(
      canaryRec({
        id: 'ra_cccccccccccc',
        content_sha256: 'c'.repeat(64),
        target_paths: ['rules/ra_cccccccccccc.md'],
        transitions: on('01'),
      }),
    );
    w7.store.put(rec('shadow', { id: 'ra_eeeeeeeeeeee', content_sha256: 'e'.repeat(64) }));
    const r = await runWrite('rollback', ['--to', '2026-11-01', '--write'], makeFx(w7), {
      input: ['yes'],
    });
    expect(r.code, r.err).toBe(0);
    expect(w7.revs.map((x) => x.candidate_id)).toEqual([ID2, ID]);
    expect([ID2, ID, 'ra_cccccccccccc'].map((id) => recordOf(w7, id).lifecycle)).toEqual([
      'rolled_back',
      'rolled_back',
      'canary',
    ]);
    expect(recordOf(w7, 'ra_eeeeeeeeeeee').lifecycle).toBe('shadow');
  });

  it('R21-12.7 选取范围是 canary 及更后状态(adopted / stable / retiring / rolling_back),不含之前与终态', () => {
    const states = [
      'shadow',
      'canary',
      'adopted',
      'stable',
      'retiring',
      'rolling_back',
      'rolled_back',
    ] as const;
    const all = states.map((s, i) =>
      rec(s, { id: `ra_${String(i).repeat(12)}`, transitions: on('05') }),
    );
    expect(selectRollbackTo(all, '2026-11-01').candidates.map((c) => c.lifecycle)).toEqual([
      'canary',
      'adopted',
      'stable',
      'retiring',
      'rolling_back',
    ]);
  });
});
