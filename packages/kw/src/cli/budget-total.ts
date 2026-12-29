/**
 * `kw budget-total`(CONTRACT §26 第 6 条):构建与答题两个额度身份的剩余最坏量相加,供负责人一次签字。
 *
 * - 只读:不取锁、不建文件、不写账本;只读 `KW_REAL_PIN_LOCK` 一个环境变量,不读端点与凭据;
 * - 每个额度身份:剩余最坏 = max(0, 确认额度 − 已计额)。确认额度是该身份累计花费的硬上限(构建 = 配置的 `build_max_tokens`,
 *   答题 = `--eval-max-tokens`),已计额含未结算预留全额,与额度闸同一口径;合计 = 两者相加。两本账本不合并(既有口径);
 * - 本命令**不是**预算确认,也不改变任何限额判定:它只把已有数字加起来。
 */
import { quotaCharged } from '../budget/accounting.js';
import {
  ANSWER_LEDGER_MAX_BYTES,
  answerQuotaCharged,
  replayAnswerBytes,
} from '../budget/answer-ledger.js';
import { replayBytes } from '../budget/ledger-core.js';
import { assertAncestorDir } from '../budget/today-read.js';
import type { ValidatedConfig } from '../config/types.js';
import { fsPortOfReadOnly } from '../fs/read-only.js';
import type { ReadOnlyFs } from '../fs/read-only.js';
import { readSmallFile } from '../fs/util.js';
import { PathGuard } from '../paths/guard.js';
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import { FsNotFoundError } from '../ports/fs.js';
import { quotaIdentity } from '../realcorpus/budget.js';
import { verifyBuildReport } from '../realcorpus/build-report-check.js';
import { estimateReportName } from '../realcorpus/estimate-report.js';
import { verifyEvalReport } from '../realcorpus/eval-report-check.js';
import { readLockPinOnly } from '../realcorpus/pins.js';
import { sha256Hex } from '../util/hash.js';
import type { Command } from './args.js';
import { evalFlagNeed, evalFlagPath } from './eval-run.js';
import { assertEstimateNamesDisjoint } from './real-estimate.js';

const HEX64 = /^[0-9a-f]{64}$/;
const REPORT_MAX = 1024 * 1024;
const MAIN_LEDGER_MAX = 256 * 1024 * 1024;
const refuse = (reason: string, extra: Record<string, string> = {}): KwError =>
  new KwError('E_REFUSED', { reason, ...extra });
const corrupt = (reason: string): KwError => new KwError('E_LEDGER_CORRUPT', { reason });

export type BudgetTotalArgs = {
  readonly buildPlan: string;
  readonly evalPlan: string;
  readonly grant: string;
  readonly evalMaxTokens: number;
};

/** 旗标校验(读配置、读任何 env 之前)。 */
export function budgetTotalArgsOf(
  c: Extract<Command, { cmd: 'budget-total' }>,
  config: string | undefined,
): BudgetTotalArgs {
  evalFlagPath('--config', config);
  const hex = (flag: string, v: string | undefined): string => {
    const x = evalFlagNeed(flag, v);
    if (!HEX64.test(x)) throw new KwError('E_CONFIG', { path: flag, reason: 'bad_value' });
    return x;
  };
  const buildPlan = hex('--build-plan-sha256', c.buildPlanSha256);
  const evalPlan = hex('--eval-plan-sha256', c.evalPlanSha256);
  const grant = hex('--owner-grant-sha256', c.ownerGrantSha256);
  const raw = evalFlagNeed('--eval-max-tokens', c.evalMaxTokens);
  const evalMaxTokens = /^[1-9][0-9]{0,15}$/.test(raw) ? Number(raw) : 0;
  if (!Number.isSafeInteger(evalMaxTokens) || evalMaxTokens < 1)
    throw new KwError('E_CONFIG', { path: '--eval-max-tokens', reason: 'bad_value' });
  return { buildPlan, evalPlan, grant, evalMaxTokens };
}

/**
 * 严格只读:文件确不存在(父链可信、最深已存在祖先是目录、前后解析一致)-> null;链接 / 非常规 / 读不出 -> 拒,不当作「没有记账」。
 */
async function strictRead(
  fs: FsPort,
  guard: PathGuard,
  file: string,
  max: number,
): Promise<Uint8Array | null> {
  const resolve = (): Promise<string> =>
    guard.resolveTarget(file).catch(() => Promise.reject(corrupt('ledger_path')));
  const before = await resolve();
  let bytes: Uint8Array | null = null;
  let there = true;
  try {
    // MUTATION-ANCHOR: M-BUDGETTOTAL-LEDGER-LEAF(放行链接 / 非常规文件 -> 读到别处的账本,已计额算少)
    if ((await fs.lstat(file)).kind !== 'file') throw corrupt('ledger_unreadable');
    bytes = await readSmallFile(fs, file, max);
  } catch (e) {
    if (e instanceof KwError) throw e;
    if (!(e instanceof FsNotFoundError)) throw corrupt('ledger_unreadable');
    there = false;
  }
  if (there && bytes === null) throw corrupt('ledger_changed');
  if (!there) await assertAncestorDir(fs, before);
  if ((await resolve()) !== before) throw corrupt('ledger_changed');
  return bytes;
}

/** 重放并取该额度身份的已计额;残行(写到一半)也拒:它可能正是一笔还没落完的预留。 */
function chargedOf(
  bytes: Uint8Array | null,
  replay: (b: Uint8Array) => { charged: number; torn: number },
): number {
  if (bytes === null) return 0;
  const r = replay(bytes);
  // MUTATION-ANCHOR: M-BUDGETTOTAL-TORN(残行当没有 -> 已计额少算一笔)
  if (r.torn > 0) throw corrupt('torn_tail');
  return r.charged;
}

export type QuotaWorst = {
  readonly quota_id: string;
  readonly cap_tokens: number;
  readonly charged_tokens: number;
  readonly remaining_worst_tokens: number;
  readonly plan_worst_tokens: number;
  readonly over: boolean;
};
const worstOf = (quota_id: string, cap: number, charged: number, plan: number): QuotaWorst => ({
  quota_id,
  cap_tokens: cap,
  charged_tokens: charged,
  // MUTATION-ANCHOR: M-BUDGETTOTAL-REMAINING(不减已计 / 不夹到 0 -> 合计偏大,或超额身份抵掉另一个身份的余量)
  remaining_worst_tokens: Math.max(0, cap - charged),
  plan_worst_tokens: plan,
  // 与额度闸同一判据:计划最坏大于确认额度 = 这份确认过不了闸
  over: plan > cap,
});

/** 合计(精确整数;超出安全整数即拒,不给近似值)。 */
export function totalOf(rows: readonly QuotaWorst[]): number {
  const n = rows.reduce((s, r) => s + BigInt(r.remaining_worst_tokens), 0n);
  if (n > BigInt(Number.MAX_SAFE_INTEGER))
    throw new KwError('E_CONFIG', { path: 'budget_total', reason: 'overflow' });
  return Number(n);
}

export type BudgetTotalEnv = {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fs: ReadOnlyFs;
  readonly uid: number;
  readonly toolRepoRoot: string;
};

export async function runBudgetTotal(
  h: BudgetTotalEnv,
  cfg: ValidatedConfig,
  a: BudgetTotalArgs,
): Promise<{ fields: Record<string, unknown>; exit: 0 | 4 }> {
  const rc = cfg.egress.real_corpus;
  if (cfg.project.corpus !== 'real' || rc === undefined) throw refuse('budget_total_real_only');
  assertEstimateNamesDisjoint(cfg);
  const lockPin = readLockPinOnly(h.env);
  const fs = fsPortOfReadOnly(h.fs);
  const guard = new PathGuard({
    fs,
    uid: h.uid,
    toolRepoRoot: h.toolRepoRoot,
    allowInsideGit: true,
  });
  const D = cfg.paths.data_dir;
  const report = async (kind: 'build' | 'eval', sha: string): Promise<Uint8Array> => {
    const b = await strictRead(fs, guard, `${D}/eval/${estimateReportName(kind, sha)}`, REPORT_MAX);
    if (b === null) throw refuse(`${kind}_report_missing`);
    return b;
  };
  const build = verifyBuildReport({
    bytes: await report('build', a.buildPlan),
    planSha256: a.buildPlan,
    corpusLockSha256: lockPin,
  });
  const evalPlan = verifyEvalReport({
    bytes: await report('eval', a.evalPlan),
    planSha256: a.evalPlan,
    buildPlanSha256: a.buildPlan,
  });
  // 额度身份含授权摘要:给错授权会落到另一个(空的)身份上,已计额变 0
  const grant = await readSmallFile(fs, rc.owner_grant.path, REPORT_MAX).catch(() => null);
  // MUTATION-ANCHOR: M-BUDGETTOTAL-GRANT(不核授权文件 -> 拼错的摘要让已计额显示为 0)
  if (grant === null || sha256Hex(grant) !== a.grant) throw refuse('owner_grant_mismatch');
  const idOf = (plan_sha256: string): string =>
    quotaIdentity({ plan_sha256, grant_sha256: a.grant });
  const buildId = idOf(a.buildPlan);
  const evalId = idOf(a.evalPlan);
  const main = await strictRead(fs, guard, `${D}/ledger/usage.jsonl`, MAIN_LEDGER_MAX);
  const answer = await strictRead(
    fs,
    guard,
    `${D}/eval/answer-ledger/${evalId}.jsonl`,
    ANSWER_LEDGER_MAX_BYTES,
  );
  const rows = {
    build: worstOf(
      buildId,
      cfg.model.budget.build_max_tokens,
      chargedOf(main, (b) => {
        const r = replayBytes(b);
        return { charged: quotaCharged(r.state, buildId), torn: r.tornBytes.length };
      }),
      build.tokens.worst,
    ),
    answer: worstOf(
      evalId,
      a.evalMaxTokens,
      chargedOf(answer, (b) => {
        const r = replayAnswerBytes(b, evalId);
        return { charged: answerQuotaCharged(r.state), torn: r.tornBytes.length };
      }),
      evalPlan.tokens.worst_total,
    ),
  };
  const over = rows.build.over || rows.answer.over;
  return {
    fields: {
      budget_scope: 'build_and_answer',
      build_plan_sha256: a.buildPlan,
      eval_plan_sha256: a.evalPlan,
      owner_grant_sha256: a.grant,
      build: { ...rows.build },
      answer: { ...rows.answer },
      total_remaining_worst_tokens: totalOf([rows.build, rows.answer]),
      over,
      ledgers: 'separate',
      note: 'not_a_budget_confirmation',
    },
    exit: over ? 4 : 0,
  };
}
