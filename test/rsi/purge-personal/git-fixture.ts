/**
 * D3a 真 git 测试夹具:在 `repo-helpers.ts` 的假 HOME / 真 git 世界上造「含候选记录的私有仓库历史」,并给真实端口配一个本地驱动。
 * 被测代码(purge-git / purge-port / commitPersonalRewrite)一律是真实的;这里的 git 命令是测试自己的(`gitRaw`),不是被测的封闭执行。
 */
import type { PersonalPurgeRecord } from '../../../src/contracts/rsi.js';
import { commitPersonal, openPersonalRepo } from '../../../src/rsi/personal/commit.js';
import { acquirePersonalLock } from '../../../src/rsi/personal/personal-lock.js';
import {
  createPersonalPurgePort,
  type PurgeCleanup,
  type PurgeInfo,
} from '../../../src/rsi/personal/purge-port.js';
import type {
  PersonalAdvance,
  PersonalPurgePort,
  PurgeStayCode,
} from '../../../src/rsi/services/purge-engine.js';
import { rec } from '../personal/transition-fixture.js';
import {
  BOOT_OPTS,
  git,
  gitRaw,
  repoDeps,
  withLock,
  type World,
} from '../personal/repo-helpers.js';

export const X = 'ra_a1a1a1a1a1a1';
export const Y = 'ra_b2b2b2b2b2b2';
export const K = 'ra_c3c3c3c3c3c3';
export const BAD_RUN = 'run-bad';
export const LATE_RUN = 'run-late';
export const KEEP_RUN = 'run-keep';
export const SHA_X = 'c'.repeat(64);
export const SHA_Y = 'd'.repeat(64);
export const SHA_K = 'e'.repeat(64);
export const OP = '0123456789abcdef';

type Life = Parameters<typeof rec>[0];
export function recordJson(
  id: string,
  run: string | null,
  sha: string,
  lifecycle: Life = 'rejected',
  v = 1,
): string {
  const r = rec(lifecycle, {
    id,
    target_paths: [`rules/${id}.md`],
    content_sha256: sha,
    source_proposal: run === null ? null : { run_id: run, proposal_id: 'p-1' },
    cluster_id: `cluster-${v}`,
  });
  return `${JSON.stringify(r)}\n`;
}

let txnSeq = 0;
/** 经被测的 `commitPersonal` 提交一棵增量树(带可选消息);返回新提交 */
export async function commitFiles(
  w: World,
  files: readonly { path: string; content: string }[],
  o: { message?: string; deletes?: readonly string[]; ids?: readonly string[] } = {},
): Promise<string> {
  txnSeq += 1;
  const r = await withLock(w, (locks) =>
    commitPersonal(repoDeps(w), locks, {
      kind: 'transition',
      txnId: txnSeq.toString(16).padStart(16, '0'),
      candidateIds: o.ids ?? [],
      upserts: files,
      deletes: o.deletes ?? [],
      ...(o.message !== undefined ? { message: o.message } : {}),
    }),
  );
  if (r.status !== 'committed') throw new Error(`提交失败:${JSON.stringify(r)}`);
  return r.commit;
}

/** 建仓 + 三个提交:K(保留候选,来源 run-keep)、X(来源 run-bad,终态,消息含自己的 id)、X 的第二版 + 无关文件 */
export async function seedHistory(w: World): Promise<{ c1: string; c2: string; c3: string }> {
  await withLock(w, async (locks) => {
    const open = await openPersonalRepo(repoDeps(w), locks, BOOT_OPTS);
    if (open.kind !== 'ready') throw new Error(`bootstrap 后应为 ready:${JSON.stringify(open)}`);
  });
  const c1 = await commitFiles(w, [
    { path: `lifecycle/${K}.json`, content: recordJson(K, KEEP_RUN, SHA_K) },
    { path: `rules/${K}.md`, content: 'keep rule\n' },
  ]);
  const c2 = await commitFiles(
    w,
    [
      { path: `lifecycle/${X}.json`, content: recordJson(X, BAD_RUN, SHA_X) },
      { path: `rules/${X}.md`, content: 'SECRET-CONTENT-OF-X\n' },
    ],
    { message: `rsi: add ${X}` },
  );
  const c3 = await commitFiles(w, [
    { path: `lifecycle/${X}.json`, content: recordJson(X, BAD_RUN, SHA_X, 'rejected', 2) },
    { path: 'rules/unrelated.md', content: 'unrelated\n' },
  ]);
  return { c1, c2, c3 };
}

/** 用户(外部 git)提交:先写工作树再 `add` + `commit`(消息可含非 ASCII / 无尾换行);作者身份 / 日期由调用方给 */
export function userCommit(
  w: World,
  relPath: string,
  content: string,
  message: string,
  env: Record<string, string> = {},
): string {
  const abs = `${w.h.repoDir}/${relPath}`;
  // 经 git 自己写文件内容(`hash-object -w` + `update-index --add --cacheinfo` + `checkout-index`),避免测试夹具自带写出口依赖
  const blob = git(w, ['hash-object', '-w', '--stdin'], { input: content });
  git(w, ['update-index', '--add', '--cacheinfo', `100644,${blob},${relPath}`]);
  git(w, ['checkout-index', '-f', '--', relPath]);
  void abs;
  git(w, ['commit', '-q', '--cleanup=verbatim', '-m', message], { env });
  return git(w, ['rev-parse', 'refs/heads/rsi']);
}

export const refsOf = (w: World): string =>
  git(w, ['for-each-ref', '--format=%(refname) %(objectname)']);
export const tipOf = (w: World): string => git(w, ['rev-parse', 'refs/heads/rsi']);
export const objectExists = (w: World, oid: string): boolean =>
  gitRaw(w, ['cat-file', '-e', oid]).status === 0;
export const pathsAtTip = (w: World): string[] =>
  git(w, ['ls-tree', '-r', '--name-only', 'refs/heads/rsi'])
    .split('\n')
    .filter((x) => x !== '');
export const allPaths = (w: World): string[] =>
  git(w, ['log', '--format=', '--name-only', 'refs/heads/rsi'])
    .split('\n')
    .filter((x) => x !== '');
export const allMessages = (w: World): string => git(w, ['log', '--format=%B', 'refs/heads/rsi']);

export interface Driven {
  rec: PersonalPurgeRecord | null;
  stay: { code: PurgeStayCode; hint: string } | null;
  trail: string[];
}

export function realPort(
  w: World,
  info?: (i: PurgeInfo) => void,
  cleanup: PurgeCleanup = { finalize: async () => 'done' },
  now?: () => Date,
): PersonalPurgePort {
  return createPersonalPurgePort({
    h: w.h,
    repoDeps: async () => ({ ...repoDeps(w), ...(now !== undefined ? { now } : {}) }),
    acquirePersonal: () => acquirePersonalLock(w.h),
    cleanup,
    ...(info !== undefined ? { onInfo: info } : {}),
  });
}

const FAKE_RSI = { assertHeld: async (): Promise<void> => undefined } as never;

/** 一次 `advance`(假 rsi 锁 / 恒真的 recheck;引擎的持久化不在此:测试自己持有记录) */
export async function step(
  port: PersonalPurgePort,
  record: PersonalPurgeRecord | null,
  taintRuns: readonly string[] = [BAD_RUN],
  over: { recheck?: () => Promise<boolean> } = {},
): Promise<PersonalAdvance> {
  return port.advance({
    held: { rsi: FAKE_RSI },
    record,
    taintRuns,
    opId: OP,
    recheck: over.recheck ?? (async () => true),
  });
}

/**
 * 驱动的换代上限:被测代码若在某个变异 / 回归下不再收敛(每一代都回 E2 重规划),每一代都要完整跑 R3–R6(含 `gc --prune=now` 与整库扫描),
 * 24 步会跑满 5 代、把单个用例拖到 300s 的用例超时、再把整个变异作业拖过 600s 上限(2026-12-06 第 12 轮:变异后「无结果」而不是红)。
 * 合法用例最多换 2 代(E1 / E2 / 补扫各一次);超过 {@link MAX_PLAN_GEN} 代就明确失败——用例变红,而不是挂到超时。断言不变,只给不收敛一个有界出口。
 */
export const MAX_PLAN_GEN = 4;

/** 驱动到终态(`cleaned` / `absent`)或停留;`until` 指定停在某个相位(到达即返回) */
export async function drive(
  port: PersonalPurgePort,
  from: PersonalPurgeRecord | null,
  taintRuns: readonly string[] = [BAD_RUN],
  until?: PersonalPurgeRecord['state'],
): Promise<Driven> {
  let cur = from;
  const trail: string[] = [];
  for (let i = 0; i < 24; i++) {
    if (
      cur !== null &&
      (cur.state === 'cleaned' || cur.state === 'absent' || cur.state === until)
    ) {
      return { rec: cur, stay: null, trail };
    }
    const r = await step(port, cur, taintRuns);
    if (r.kind === 'stay') return { rec: cur, stay: { code: r.code, hint: r.hint }, trail };
    cur = r.next;
    trail.push(cur.state);
    if (cur.state !== 'absent' && cur.plan_gen > MAX_PLAN_GEN) {
      throw new Error(`驱动未收敛(换代超过 ${MAX_PLAN_GEN} 代):${trail.join(' → ')}`);
    }
  }
  throw new Error(`驱动未收敛:${trail.join(' → ')}`);
}
