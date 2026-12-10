import * as path from 'node:path';
import { budgetFailed, budgetStats, computeBudget } from '../budget/budget.js';
import { prepareBudgetInputsWith } from '../budget/prepare.js';
import type { BudgetRender } from '../budget/prepare.js';
import type { BudgetReport } from '../contracts/budget.js';
import { ExitCode } from '../contracts/exit-codes.js';
import type { Diagnostic } from '../contracts/diagnostics.js';
import { canonicalJson } from '../io/canonical-json.js';
import { mkdirp, writeFile } from '../io/safe-fs.js';
import { formatDiagnostic } from './lint-cmd.js';
import type { CheckStep } from './types.js';

export type { BudgetInputs } from '../budget/prepare.js';

/** 预算子 runner 的外部依赖;测试注入,B19 集成时通常不需要动。 */
export interface BudgetDeps {
  /** 渲染入口;缺省 = 在已启用 agent 的默认注册表上跑 renderAll */
  render?: BudgetRender;
  /** Codex 项目链(根→cwd 各层 AGENTS.md 文本);P0 只由 fixture 提供,不读真实仓库 */
  projectChain?: readonly string[];
}

export const budgetDeps: BudgetDeps = {};

function targetLine(t: BudgetReport['targets'][number]): string {
  const limit = [
    t.max_bytes !== undefined ? `max_bytes=${t.max_bytes}` : undefined,
    t.max_lines !== undefined ? `max_lines=${t.max_lines}` : undefined,
    t.hard_limit !== undefined ? `hard_limit=${t.hard_limit}` : undefined,
  ].filter((x) => x !== undefined);
  return `budget ${t.agent}: ${t.bytes} 字节 / ${t.lines} 行 [${t.level}] ${limit.join(' ')} limit_source=${t.limit_source}${t.blocking ? ' BLOCKING' : ''}`;
}

/**
 * `check` 的预算步骤:lint 取原子 → 合并 → 渲染 → computeBudget。
 * 退出码:合并/配置有 error 或有 blocking 目标 → 1;渲染/读取失败 → 3;否则 0
 * (`warn` 与 `assumed` 目标超限只告警)。`--report` 另写 `.state/reports/budget.json` 并把统计表打到 stdout。
 */
/** 命令层薄包装:渲染入口取 `budgetDeps.render`(测试缝);其余逻辑在 `budget/prepare.ts` */
export function prepareBudgetInputs(
  repoRoot: string,
  stdout: (t: string) => void,
): ReturnType<typeof prepareBudgetInputsWith> {
  return prepareBudgetInputsWith(repoRoot, stdout, budgetDeps.render);
}

export const run: CheckStep = async (ctx, opts) => {
  const io = ctx.io;
  const emit = (ds: readonly Diagnostic[]): void => {
    for (const d of ds) ctx.stdout(`${formatDiagnostic(d)}\n`);
  };
  const prepared = await prepareBudgetInputs(io.repoRoot, ctx.stdout);
  emit(prepared.diagnostics);
  if (prepared.inputs === undefined) {
    if (prepared.failure === 'duplicate') {
      // 与 build 一致:重复 id 是 fail-closed(退出 3),不是普通的 check 失败
      const d = prepared.diagnostics.find((x) => x.code === 'BUILD_MANIFEST_DUPLICATE_ATOM_ID');
      ctx.stderr(`agent-kit check (budget): ${d?.message ?? '合并结果含重复原子 id'}\n`);
      return ExitCode.FAIL_CLOSED;
    }
    if (prepared.failure === 'repo' || prepared.failure === 'render') {
      // 原语义:读仓库/渲染失败走 stderr 的 fail-closed 文案(测试钉住「渲染失败」字样)。
      ctx.stderr(
        `agent-kit check (budget): ${prepared.failure === 'repo' ? '读取仓库' : '渲染'}失败\n`,
      );
      return ExitCode.FAIL_CLOSED;
    }
    return ExitCode.CHECK_FAILED;
  }
  const { config, rendered } = prepared.inputs;
  const report = computeBudget({
    outputs: rendered.files,
    config: config.budget,
    ...(budgetDeps.projectChain ? { projectChain: budgetDeps.projectChain } : {}),
  });
  for (const t of report.targets) ctx.stdout(`${targetLine(t)}\n`);
  emit(report.diagnostics);
  ctx.stdout(
    `budget: ${report.targets.length} 个目标, ${prepared.inputs.counts.core} 个原子可入 core 输出, ${prepared.inputs.counts.personal} 个 personal 原子不入(enforce=${report.enforce})\n`,
  );

  if (opts.report) {
    const stats = canonicalJson(budgetStats(report, rendered.files));
    const dir = path.join(io.stateDir, 'reports');
    try {
      await mkdirp(io, dir, 0o700);
      await writeFile(io, path.join(dir, 'budget.json'), stats, { mode: 0o600 });
    } catch (e) {
      ctx.stderr(`agent-kit check (budget): 写 budget.json 失败:${(e as Error).message}\n`);
      return ExitCode.FAIL_CLOSED;
    }
    ctx.stdout(`--- budget report (.state/reports/budget.json) ---\n${stats}`);
  }
  return budgetFailed(report) ? ExitCode.CHECK_FAILED : ExitCode.OK;
};
