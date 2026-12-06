/**
 * D3a 真 git:R5 清理的授权来自**每一轮现读的 tip**,不是入口时的 HEAD(验收 1 高 1);伪引用删除不解引用(高 2)。
 * 「入口之后」的变化用 `onInfo`(同一次 `advance` 内、第 1 轮清理与判据之后的同步回调)注入:回调里改仓库 → 两次快照不等 → 进入第 2 轮,
 * 第 2 轮必须重新做 R0 + 祖先判定,否则会在已变化的历史上再次 `reflog expire` / `gc --prune`。
 * 悬空探针对象:在回调里新建,第 1 轮清理已经过去,所以它还活着 = 第 2 轮没有再 `gc --prune=now`。
 */
import { describe, expect, it } from 'vitest';
import type { PersonalPurgeRecord } from '../../../src/contracts/rsi.js';
import { openPersonalRepo, rewritePersonalHead } from '../../../src/rsi/personal/commit.js';
import type { PurgeInfo } from '../../../src/rsi/personal/purge-port.js';
import {
  READ_OPTS,
  git,
  gitRaw,
  makeWorld,
  repoDeps,
  slowTests,
  withLock,
  type World,
} from '../personal/repo-helpers.js';
import {
  BAD_RUN,
  drive,
  objectExists,
  pathsAtTip,
  realPort,
  refsOf,
  seedHistory,
  step,
  tipOf,
  userCommit,
  X,
} from './git-fixture.js';

slowTests();

type Rewritten = Extract<PersonalPurgeRecord, { state: 'rewritten' }>;

async function rewrittenWorld(prefix: string): Promise<{ w: World; rw: Rewritten; c1: string }> {
  const w = await makeWorld(prefix);
  const { c1 } = await seedHistory(w);
  const d = await drive(realPort(w), null, [BAD_RUN], 'rewritten');
  if (d.rec?.state !== 'rewritten') throw new Error('夹具:应停在 rewritten');
  return { w, rw: d.rec, c1 };
}

const emptyTree = (w: World): string =>
  git(w, ['hash-object', '-w', '-t', 'tree', '--stdin'], { input: '' });
/** 不被任何引用持有的提交(悬空):`gc --prune=now` 会删它 */
const dangling = (w: World, msg: string): string =>
  git(w, ['commit-tree', emptyTree(w), '-m', msg]);
const reflogLines = (w: World, ref: string): number =>
  gitRaw(w, ['reflog', 'show', '--no-abbrev', ref])
    .stdout.split('\n')
    .filter((x) => x !== '').length;
const reflogAll = (w: World): string =>
  gitRaw(w, ['reflog', 'show', '--no-abbrev', '--all']).stdout;

/** 只在第一次被调用时执行 `fn`(第 1 轮清理与判据之后) */
function once(fn: () => void): { info: (i: PurgeInfo) => void; fired: () => boolean } {
  let fired = false;
  return {
    info: () => {
      if (fired) return;
      fired = true;
      fn();
    },
    fired: () => fired,
  };
}

describe('R5 每一轮用现读的 tip 授权(验收 1 高 1)', () => {
  it('rewritten_moved_ref_after_entry_no_cleanup:入口 ready 之后 rsi 被移到另一条线性历史 → 下一轮 diverged_after_rewrite;不再清理(悬空对象与新增 reflog 原样)', async () => {
    const { w, rw } = await rewrittenWorld('ft-move-');
    let probe = '';
    let alt = '';
    const o = once(() => {
      probe = dangling(w, 'probe');
      alt = dangling(w, 'alt-history');
      git(w, ['update-ref', '--create-reflog', '-m', 'user-move', 'refs/heads/rsi', alt]);
    });
    const out = await step(realPort(w, o.info), rw);
    expect(o.fired()).toBe(true);
    expect(out).toMatchObject({ kind: 'stay', code: 'diverged_after_rewrite' });
    expect(tipOf(w)).toBe(alt);
    expect(objectExists(w, probe), '第 2 轮不得再 gc --prune=now').toBe(true);
    expect(
      reflogLines(w, 'refs/heads/rsi'),
      '用户移动留下的 reflog 条目没有被清掉',
    ).toBeGreaterThan(0);
  });

  it('rewritten_retry_round_redoes_r0:快照变化重试的第 2 轮重新做 R0 —— 期间出现别的分支 → extra_refs,新分支的 reflog 与悬空对象原样', async () => {
    const { w, rw } = await rewrittenWorld('ft-extra-');
    let probe = '';
    const o = once(() => {
      probe = dangling(w, 'probe');
      git(w, ['update-ref', '--create-reflog', '-m', 'mk', 'refs/heads/other', rw.target_tip]);
    });
    const out = await step(realPort(w, o.info), rw);
    expect(o.fired()).toBe(true);
    expect(out).toMatchObject({ kind: 'stay', code: 'extra_refs' });
    expect(reflogLines(w, 'refs/heads/other'), '前提:新分支确有 reflog').toBe(1);
    expect(objectExists(w, probe)).toBe(true);
    expect(refsOf(w)).toContain('refs/heads/other');
  });

  it('rewritten_e2_old_head_is_fresh_tip:第 1 轮之后 rsi 前进到重新引入 F 的后代提交 → E2 回 frozen,old_head 是这份现读 tip(不是入口时的 HEAD)', async () => {
    const { w, rw } = await rewrittenWorld('ft-e2-');
    let d2 = '';
    const o = once(() => {
      d2 = userCommit(w, `rules/${X}.md`, 'SECRET-AGAIN\n', 'again');
    });
    const out = await step(realPort(w, o.info), rw);
    expect(o.fired()).toBe(true);
    expect(out.kind).toBe('edge');
    if (out.kind !== 'edge' || out.next.state !== 'frozen') {
      throw new Error(`应回 frozen:${JSON.stringify(out)}`);
    }
    expect(out.next.plan_gen).toBe(rw.plan_gen + 1);
    expect(out.next.old_head).toBe(d2);
    expect(out.next.old_head).not.toBe(rw.target_tip);
  });

  it('rewritten_e2_old_head_is_fresh_tip_same_bytes:第 1 轮之后 rsi 前进到以相同字节重新引入 F 路径的后代提交(补扫不命中)→ 判据失败走 E2 回 frozen,old_head 是现读 tip', async () => {
    // 与上一条的区别:上一条的新 blob 被 R5 前补扫接走(补扫那一处用 `tip` 做 old_head);这里 OID 已在 F 内,只有判据 `reintroduced` 的 E2 分支处理——它自己的 old_head 在此钉住
    const { w, rw } = await rewrittenWorld('ft-e2b-');
    let d2 = '';
    const o = once(() => {
      d2 = userCommit(w, `rules/${X}.md`, 'SECRET-CONTENT-OF-X\n', 'again');
    });
    const out = await step(realPort(w, o.info), rw);
    expect(o.fired()).toBe(true);
    expect(out.kind).toBe('edge');
    if (out.kind !== 'edge' || out.next.state !== 'frozen') {
      throw new Error(`应回 frozen:${JSON.stringify(out)}`);
    }
    expect(out.next.plan_gen).toBe(rw.plan_gen + 1);
    expect(out.next.old_head).toBe(d2);
    expect(out.next.old_head).not.toBe(rw.target_tip);
  });

  it('rewritten_entry_ready_but_not_descendant:入口 ready(head.json 同步、工作树干净)而 HEAD 不是 target_tip 的后代 → diverged_after_rewrite;refs / reflog / 悬空对象原样', async () => {
    const { w, rw, c1 } = await rewrittenWorld('ft-fork-');
    // 用户把 rsi 干净地重置到旧历史,并让 head.json 与之同步(与「经 commitPersonal 写入」等价)→ 入口不会判 deferred
    git(w, ['reset', '--hard', c1]);
    await withLock(w, (locks) => rewritePersonalHead(repoDeps(w), locks, 'baseline', tipOf(w)));
    const open = await withLock(w, (locks) => openPersonalRepo(repoDeps(w), locks, READ_OPTS));
    expect(open.kind, '前提:入口是 ready,拦截只能来自 rewritten 内的祖先判定').toBe('ready');
    const probe = dangling(w, 'probe');
    const refs = refsOf(w);
    const logs = reflogAll(w);
    const out = await step(realPort(w), rw);
    expect(out).toMatchObject({ kind: 'stay', code: 'diverged_after_rewrite' });
    expect(refsOf(w)).toBe(refs);
    expect(reflogAll(w)).toBe(logs);
    expect(objectExists(w, probe)).toBe(true);
  });
});

describe('R5 删伪引用不解引用(验收 1 高 2)', () => {
  it('cleanup_symref_orig_head_keeps_branch:ORIG_HEAD 是指向 refs/heads/rsi 的符号引用 → 清理后 ORIG_HEAD 没了,rsi 分支与 tip 仍在,完成到 cleaned', async () => {
    const { w, rw } = await rewrittenWorld('ft-symref-');
    git(w, ['symbolic-ref', 'ORIG_HEAD', 'refs/heads/rsi']);
    expect(gitRaw(w, ['symbolic-ref', 'ORIG_HEAD']).stdout.trim(), '前提').toBe('refs/heads/rsi');
    const fin = await drive(realPort(w), rw);
    expect(fin.stay).toBeNull();
    expect(fin.rec?.state).toBe('cleaned');
    expect(gitRaw(w, ['rev-parse', '--verify', '-q', 'ORIG_HEAD']).status).not.toBe(0);
    expect(tipOf(w)).toBe(rw.target_tip);
    expect(pathsAtTip(w).some((p) => p.includes(X))).toBe(false);
  });
});
