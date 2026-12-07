/**
 * D3a 第 11 轮验收评审(高 2 中 4 低 1)的真 git 复现夹具:被测代码一律是真实端口 / purge-git;这里的 git 命令是测试自己的。
 */
import { expect } from 'vitest';
import type { PersonalPurgeRecord } from '../../../src/contracts/rsi.js';
import { openPersonalRepo, rewritePersonalHead } from '../../../src/rsi/personal/commit.js';
import { READ_OPTS, git, repoDeps, withLock, type World } from '../personal/repo-helpers.js';
import { MAX_PLAN_GEN, realPort, step, tipOf, type Driven } from './git-fixture.js';

export const blobOid = (w: World, content: string): string =>
  git(w, ['hash-object', '--stdin'], { input: content });
export const EMPTY_TREE = (w: World): string =>
  git(w, ['hash-object', '-w', '-t', 'tree', '--stdin'], { input: '' });

/** 让 head.json 与分支同步(与 `rsi auto rebase-baseline` 经 `rewritePersonalHead` 写入等价),并确认入口 ready */
export async function syncBaseline(w: World): Promise<void> {
  await withLock(w, (locks) => rewritePersonalHead(repoDeps(w), locks, 'baseline', tipOf(w)));
  const open = await withLock(w, (locks) => openPersonalRepo(repoDeps(w), locks, READ_OPTS));
  expect(open.kind, '前提:入口是 ready').toBe('ready');
}

/** reset --hard 之后同步基线 */
export async function resetAndSync(w: World, to: string): Promise<void> {
  git(w, ['reset', '--hard', to]);
  await syncBaseline(w);
}

/** 在 `base` 之上造一个提交:树 = base 的根树 + 额外的顶层条目行(`ls-tree` / `mktree` 格式);不动工作树 / 索引 / 引用 */
export function commitWithRootEntries(
  w: World,
  base: string,
  extra: readonly string[],
  msg: string,
): string {
  const ents = git(w, ['ls-tree', base]);
  const tree = git(w, ['mktree'], { input: `${ents}\n${extra.join('\n')}\n` });
  return git(w, ['commit-tree', tree, '-p', base, '-m', msg]);
}

/** 带上限的驱动(不像 `drive` 那样超步数就抛):返回终态 / 停留 / 步数用尽时的记录,以及每一步之后的 plan_gen */
export async function driveBounded(
  w: World,
  from: PersonalPurgeRecord | null,
  max = 20,
): Promise<Driven & { gens: number[] }> {
  const port = realPort(w);
  let cur = from;
  const gens: number[] = [];
  const trail: string[] = [];
  for (let i = 0; i < max; i++) {
    if (cur !== null && (cur.state === 'cleaned' || cur.state === 'absent')) break;
    const r = await step(port, cur);
    if (r.kind === 'stay') return { rec: cur, stay: { code: r.code, hint: r.hint }, trail, gens };
    cur = r.next;
    trail.push(cur.state);
    if (cur.state !== 'absent') gens.push(cur.plan_gen);
    if (cur.state !== 'absent' && cur.plan_gen > MAX_PLAN_GEN) break; // 不收敛时有界收场(调用方的断言照常判红),见 git-fixture 的 MAX_PLAN_GEN
  }
  return { rec: cur, stay: null, trail, gens };
}
