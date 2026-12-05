/**
 * D3a:`commitPersonalRewrite`(改写提交写者)——运行时断言、CAS 与崩溃恢复(复用五 phase journal 与 `recoverCommitJournal`,恢复与祖先关系无关)。
 * 真 git;目标 tip 由真实端口(R3 重建)产出,不是 `old_head` 的后代。
 */
import { describe, expect, it } from 'vitest';
import {
  BeforeRefUpdateDenied,
  TreeSpecError,
  commitPersonalRewrite,
  openPersonalRepo,
  type RewriteSpec,
} from '../../../src/rsi/personal/commit.js';
import {
  InjectedCrash,
  crashAt,
  git,
  makeWorld,
  READ_OPTS,
  repoDeps,
  slowTests,
  withLock,
  type World,
} from '../personal/repo-helpers.js';
import { BAD_RUN, drive, realPort, refsOf, seedHistory, tipOf } from './git-fixture.js';

slowTests();

const RSI = { assertHeld: async (): Promise<void> => undefined } as never;

async function planned(w: World): Promise<{ spec: RewriteSpec; old: string }> {
  await seedHistory(w);
  const old = tipOf(w);
  const p = await drive(realPort(w), null, [BAD_RUN], 'planned_rewrite');
  if (p.rec?.state !== 'planned_rewrite') throw new Error('夹具:应停在 planned_rewrite');
  const tree = git(w, ['rev-parse', `${p.rec.target_tip}^{tree}`]);
  return {
    old,
    spec: {
      kind: 'purge_rewrite',
      txnId: '0123456789abcdef',
      candidateIds: p.rec.frozen.ids,
      oldHead: old,
      targetTip: p.rec.target_tip,
      targetTree: tree,
      beforeRefUpdate: async () => undefined,
    },
  };
}

describe('commitPersonalRewrite 的运行时断言', () => {
  it('kind 不是 purge_rewrite / 缺钩子 / 缺 rsi 锁 / 非法哈希 → 抛 TreeSpecError,零写入', async () => {
    const w = await makeWorld('rc-assert-');
    const { spec } = await planned(w);
    const refs = refsOf(w);
    const bad: [string, RewriteSpec, boolean][] = [
      ['kind', { ...spec, kind: 'transition' } as never, true],
      ['hook', { ...spec, beforeRefUpdate: undefined } as never, true],
      ['hash', { ...spec, targetTip: 'zz' }, true],
      ['txn', { ...spec, txnId: 'x' }, true],
      ['rsi-lock', spec, false],
    ];
    for (const [name, s, withRsi] of bad) {
      await expect(
        withLock(w, (locks) =>
          commitPersonalRewrite(repoDeps(w), withRsi ? { ...locks, rsi: RSI } : locks, s),
        ),
        name,
      ).rejects.toBeInstanceOf(TreeSpecError);
    }
    expect(refsOf(w)).toBe(refs);
  });

  it('oldHead 与当前 HEAD 不一致 → cas_failed,引用不动', async () => {
    const w = await makeWorld('rc-cas-');
    const { spec, old } = await planned(w);
    const r = await withLock(w, (locks) =>
      commitPersonalRewrite(
        repoDeps(w),
        { ...locks, rsi: RSI },
        { ...spec, oldHead: '9'.repeat(40) },
      ),
    );
    expect(r.status).toBe('cas_failed');
    expect(tipOf(w)).toBe(old);
  });

  it('targetTree 与 targetTip 的真实树不符 → invalid(不信调用方自述)', async () => {
    const w = await makeWorld('rc-tree-');
    const { spec, old } = await planned(w);
    const r = await withLock(w, (locks) =>
      commitPersonalRewrite(
        repoDeps(w),
        { ...locks, rsi: RSI },
        { ...spec, targetTree: '8'.repeat(40) },
      ),
    );
    expect(r).toMatchObject({ status: 'invalid', why: 'rewrite_tree_mismatch' });
    expect(tipOf(w)).toBe(old);
  });
});

describe('提交与崩溃恢复', () => {
  it('正向:CAS 把 refs/heads/rsi 指到非后代的 targetTip,工作树与索引同步,journal 清除', async () => {
    const w = await makeWorld('rc-ok-');
    const { spec } = await planned(w);
    const r = await withLock(w, (locks) =>
      commitPersonalRewrite(repoDeps(w), { ...locks, rsi: RSI }, spec),
    );
    expect(r.status).toBe('committed');
    expect(tipOf(w)).toBe(spec.targetTip);
    expect(git(w, ['status', '--porcelain'])).toBe('');
  });

  it('钩子拒绝(BeforeRefUpdateDenied)→ denied,引用不动', async () => {
    const w = await makeWorld('rc-deny-');
    const { spec, old } = await planned(w);
    const r = await withLock(w, (locks) =>
      commitPersonalRewrite(
        repoDeps(w),
        { ...locks, rsi: RSI },
        {
          ...spec,
          beforeRefUpdate: async () => {
            throw new BeforeRefUpdateDenied('new_member');
          },
        },
      ),
    );
    expect(r).toMatchObject({ status: 'denied' });
    expect(tipOf(w)).toBe(old);
  });

  it('recovery_never_calls_update_ref:update-ref 之前崩溃 → 恢复丢弃 journal,HEAD 仍是 old;update-ref 之后崩溃 → 恢复补完工作树,HEAD 是 targetTip', async () => {
    const before = await makeWorld('rc-crash1-');
    const a = await planned(before);
    await expect(
      withLock(before, (locks) =>
        commitPersonalRewrite(
          repoDeps(before, { onStep: crashAt('before:update-ref') }),
          { ...locks, rsi: RSI },
          a.spec,
        ),
      ),
    ).rejects.toBeInstanceOf(InjectedCrash);
    const o1 = await withLock(before, (locks) =>
      openPersonalRepo(repoDeps(before), locks, READ_OPTS),
    );
    expect(o1.kind).toBe('ready');
    expect(tipOf(before)).toBe(a.old);

    const after = await makeWorld('rc-crash2-');
    const b = await planned(after);
    await expect(
      withLock(after, (locks) =>
        commitPersonalRewrite(
          repoDeps(after, { onStep: crashAt('after:update-ref') }),
          { ...locks, rsi: RSI },
          b.spec,
        ),
      ),
    ).rejects.toBeInstanceOf(InjectedCrash);
    expect(tipOf(after)).toBe(b.spec.targetTip);
    const o2 = await withLock(after, (locks) =>
      openPersonalRepo(repoDeps(after), { ...locks, rsi: RSI }, READ_OPTS),
    );
    expect(o2.kind).toBe('ready');
    expect(git(after, ['status', '--porcelain'])).toBe('');
  });

  it('CAS 之后重入(端口层):同一 planned_rewrite 记录再 advance → 交接判定为已提交,得 rewritten,不再次 CAS', async () => {
    const w = await makeWorld('rc-handoff-');
    await seedHistory(w);
    const port = realPort(w);
    const p = await drive(port, null, [BAD_RUN], 'planned_rewrite');
    // 先用端口完成 CAS,再把「落盘的记录」当作仍是 planned_rewrite(模拟 CAS 与持久化之间崩溃)
    const done = await drive(port, p.rec, [BAD_RUN], 'rewritten');
    expect(done.rec?.state).toBe('rewritten');
    const tip = tipOf(w);
    const again = await drive(port, p.rec, [BAD_RUN], 'rewritten');
    expect(again.rec?.state).toBe('rewritten');
    expect(tipOf(w)).toBe(tip);
  });
});
