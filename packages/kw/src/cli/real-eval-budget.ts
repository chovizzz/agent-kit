/**
 * `kw eval` 真装配的额度件(CONTRACT §25):额度端口(已计额取自该额度身份的**答题账本**)与计划重算。
 * 都是既有实现的装配:`createQuotaBudgetPort` / `createAnswerQuotaChargedView` / `createRealPlanRecomputer`,这里不新造口径。
 * 本文件在 `src/` 内的唯一导入者是 `cli/real-eval.ts`;`cli/main.ts` 经 `realEvalPortsOf` 把这两件交给闸(§27)。`cli/real-gate.ts` 自己不引它:没收到注入件时 eval 仍恒拒。
 */
import { createAnswerQuotaChargedView, createFileAnswerLedgerDir } from '../budget/answer-daily.js';
import { assertAncestorDir } from '../budget/today-read.js';
import type { ValidatedConfig } from '../config/types.js';
import type { Clock, FsPort } from '../ports/fs.js';
import { FsNotFoundError } from '../ports/fs.js';
import { createQuotaBudgetPort } from '../realcorpus/budget-port.js';
import type { BudgetPort } from '../realcorpus/budget.js';
import type { RealCorpusPass } from '../realcorpus/gate.js';
import { budgetFail } from '../realcorpus/records.js';
import { guardOf, storeEnv } from './compose.js';
import type { CliHost } from './host.js';
import { createRealPlanRecomputer } from './real-plan.js';

/** eval 额度端口:只收 kind `eval`;主账本读取器恒拒(eval 分支不会取它)。任何读取失败由端口折成 `ledger_unreadable`,不当 0。 */
export function realEvalBudgetPortOf(host: CliHost, cfg: ValidatedConfig): BudgetPort {
  const dir = `${cfg.paths.data_dir}/eval/answer-ledger`;
  const guard = guardOf(cfg, host);
  const unreadable = (): Error => budgetFail('ledger_unreadable');
  /** 首次运行:账本目录确不存在(祖先链可信且是目录)= 尚无记账;存在但不是真目录 -> 拒。 */
  const dirExists = async (): Promise<boolean> => {
    // MUTATION-ANCHOR: M-EVALREAL-LEDGER-PROBE(不经守卫 / 非目录当不存在 / 探测错误当 0 -> 目录是链接或文件时按已计 0 放行)
    const real = await guard.resolveTarget(dir);
    try {
      if ((await host.fs.lstat(dir)).kind !== 'dir') throw unreadable();
      return true;
    } catch (e) {
      if (!(e instanceof FsNotFoundError)) throw e;
    }
    await assertAncestorDir(host.fs, real);
    return false;
  };
  return {
    approve: (req) => {
      const e = storeEnv(host);
      const view = createAnswerQuotaChargedView(
        createFileAnswerLedgerDir({
          fs: host.fs,
          clock: host.clock,
          dir,
          lock: {
            host: e.host,
            pid: e.pid,
            isPidAlive: e.isPidAlive,
            sleep: e.sleep,
            newNonce: e.newNonce,
          },
          checkLeaf: (p) => guard.checkLeaf(p),
        }),
      );
      return createQuotaBudgetPort({
        main: { charged: () => Promise.reject(unreadable()) },
        answer: { charged: async (id) => ((await dirExists()) ? view.charged(id) : 0) },
      }).approve(req);
    },
  };
}

/** 计划重算实现(与 `kw eval --estimate` 同源):给闸的 `planOf`,也给下面的运行前核对。 */
export const realEvalPlanOf = (
  io: Readonly<{ fs: FsPort; clock: Clock }>,
): ReturnType<typeof createRealPlanRecomputer> => createRealPlanRecomputer(io);

/** 交给 `assembleRealEval` 的两件(CONTRACT §26 第 4 条、§27);由 `cli/real-eval.ts` 转出,本文件的导入者不变。 */
export const realEvalPortsOf = (
  host: CliHost,
  cfg: ValidatedConfig,
): Readonly<{ budget: BudgetPort; planOf: ReturnType<typeof realEvalPlanOf> }> => ({
  budget: realEvalBudgetPortOf(host, cfg),
  planOf: realEvalPlanOf({ fs: host.fs, clock: host.clock }),
});

/** 运行前按本次要用的配置再算一遍计划:摘要与已批准的不同 -> `plan_changed`(登记、预留、请求都还没有发生)。 */
export async function assertEvalPlanApproved(
  io: { fs: FsPort; clock: Clock },
  cfg: ValidatedConfig,
  pass: RealCorpusPass,
): Promise<void> {
  const got = await realEvalPlanOf(io)({
    kind: 'eval',
    cfg,
    corpus: pass.corpus,
    ...(pass.frozen !== undefined ? { frozen: pass.frozen } : {}),
  });
  // MUTATION-ANCHOR: M-EVALREAL-PLAN-RECOMPUTE(不重算 / 不比 -> 过闸后改了重试次数、输出上限等仍按旧批准运行)
  if (got.digest !== pass.budget.plan_sha256) throw budgetFail('plan_changed');
}
