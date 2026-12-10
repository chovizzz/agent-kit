/**
 * 预算输入的装载(`check` / `probe` / RSI 闸的渲染预算档位共用的前半段):kit.toml + lint + 合并 + 渲染。
 * 从 `commands/check-budget.ts` 抽出的**纯读**函数(D3d 裁定 3:读侧 / RSI 装配不得 import 命令层):不写盘、不输出;`stdout` 仅用于那一行既有的合并失败提示。
 * 渲染入口由调用方传入(缺省 = 已启用 agent 的默认注册表上的 `renderAll`);命令层的 `budgetDeps.render` 测试缝留在 `check-budget.ts` 的薄包装里。
 */
import * as path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { lintRepo, type LintOptions } from '../atoms/lint.js';
import { KitConfigSchema } from '../contracts/config.js';
import type { KitConfig } from '../contracts/config.js';
import { hasErrors, zodIssuesToDiagnostics } from '../contracts/diagnostics.js';
import type { Diagnostic } from '../contracts/diagnostics.js';
import type { Redactor } from '../contracts/redact.js';
import type { RenderInput, RenderOutput } from '../contracts/render.js';
import { existsSync, readTextSync } from '../io/read-fs.js';
import { findDuplicateAtomIds } from '../build/manifest.js';
import { mergeAtoms } from '../merge/merge.js';
import { mergeCounts } from '../merge/report.js';
import { RenderCoreError, renderAll } from '../render/core.js';
import { createRegistry, defaultRegistry } from '../render/registry.js';

export type BudgetRender = (
  input: RenderInput,
  enabled: KitConfig['agents']['enabled'],
) => RenderOutput;

function defaultRender(input: RenderInput, enabled: KitConfig['agents']['enabled']): RenderOutput {
  const registry = createRegistry(defaultRegistry.list().filter((a) => enabled.includes(a.agent)));
  return renderAll(input, registry);
}

/** kit.toml 的装载(RSI 的 kitRows 与预算输入共用;读不出 / 不合规 = 无 config + 诊断) */
export function loadKitConfig(root: string): { config?: KitConfig; diagnostics: Diagnostic[] } {
  const file = path.join(root, 'kit.toml');
  if (!existsSync(file)) {
    return {
      diagnostics: [
        {
          code: 'CFG_KIT_TOML_MISSING',
          severity: 'error',
          path: 'kit.toml',
          message: '找不到 kit.toml,无法检查预算',
        },
      ],
    };
  }
  let raw: unknown;
  try {
    raw = parseToml(readTextSync(file));
  } catch (e) {
    return {
      diagnostics: [
        {
          code: 'CFG_TOML_SYNTAX',
          severity: 'error',
          path: 'kit.toml',
          message: `kit.toml 无法解析:${(e as Error).message.split('\n')[0] ?? ''}`,
        },
      ],
    };
  }
  const res = KitConfigSchema.safeParse(raw);
  if (!res.success) return { diagnostics: zodIssuesToDiagnostics(res.error, 'kit.toml') };
  return { config: res.data, diagnostics: [] };
}

/**
 * RSI 读边界的**显式** lint 策略(两个消费点共用:预算输入的 strictLint 路径与 `kitRows`):
 *  - `redactor` 必传:kit 库 evidence 的脱敏复扫真执行(缺省 lintRepo 会跳过复扫、只记 warning);redactor 自带显式时间预算(`rsiRedactor` 的 `RSI_REDACT_TIMEOUT_MS`),
 *    超时按未通过(`ATOM_EVIDENCE_REDACTION_RESIDUAL`)= lint error,调用方 fail-closed;
 *  - `budget` 取 kit.toml 的 `[budget]`(`enforce = "block"` 时超限原子是 error;缺省会退成 warn)。
 * CLI(`check` / `probe`)不用本函数,行为不变。
 */
export function strictLintOptions(
  config: KitConfig,
  redactor: Pick<Redactor, 'pass2'>,
): LintOptions {
  return {
    redactor,
    budget: { enforce: config.budget.enforce, atom_max_bytes: config.budget.atom_max_bytes },
  };
}

export interface BudgetInputs {
  config: KitConfig;
  rendered: RenderOutput;
  /** mergeCounts(merged) 的结果,供 check 的汇总行使用 */
  counts: { core: number; personal: number };
}

/**
 * 装载 kit.toml + lint + 合并 + 渲染(check 与 probe 共用的前半段)。
 * 失败时返回 diagnostics(severity=error);调用方负责输出与退出码。
 */
export async function prepareBudgetInputsWith(
  repoRoot: string,
  stdout: (t: string) => void,
  renderOverride?: BudgetRender,
  /**
   * 严格 lint:lintRepo 自身有 error / 脱敏扫描出错即失败(failure='lint')。
   * 只给 RSI 读边界用(fail-closed);CLI check / probe 不传,行为不变。
   */
  opts: { strictLint?: false } | { strictLint: true; redactor: Pick<Redactor, 'pass2'> } = {},
): Promise<{
  inputs?: BudgetInputs;
  diagnostics: Diagnostic[];
  failure?: 'config' | 'repo' | 'render' | 'duplicate' | 'lint';
}> {
  const loaded = loadKitConfig(repoRoot);
  if (loaded.config === undefined) return { diagnostics: loaded.diagnostics, failure: 'config' };
  const config = loaded.config;
  let lint;
  try {
    lint = await lintRepo(
      repoRoot,
      opts.strictLint === true ? strictLintOptions(config, opts.redactor) : {},
    );
  } catch (e) {
    return {
      failure: 'repo',
      diagnostics: [
        {
          code: 'PROBE_REPO_READ_FAILED',
          severity: 'error',
          path: 'kit.toml',
          message: `读取仓库失败:${(e as Error).message}`,
        },
      ],
    };
  }
  if (opts.strictLint === true && (hasErrors(lint.diagnostics) || lint.scanErrors > 0)) {
    return { failure: 'lint', diagnostics: lint.diagnostics };
  }
  const merged = mergeAtoms(lint.atoms);
  if (hasErrors(merged.diagnostics)) {
    stdout('budget: 合并失败,未计算预算\n');
    return { diagnostics: merged.diagnostics };
  }
  // 与 build 管线一致:渲染前先拦重复 id(合并无 error 时 id 唯一;不唯一说明合并不变量被破坏,不做「后者覆盖」)
  const dups = findDuplicateAtomIds(merged.atoms);
  if (dups.length > 0) {
    return {
      failure: 'duplicate',
      diagnostics: [
        ...merged.diagnostics,
        {
          code: 'BUILD_MANIFEST_DUPLICATE_ATOM_ID',
          severity: 'error',
          path: 'rules',
          message: `合并结果含重复原子 id(不允许后者覆盖):${dups.map((d) => `${d.id}(${d.layers.join('、')})`).join('; ')}`,
        },
      ],
    };
  }
  try {
    const render = renderOverride ?? defaultRender;
    const rendered = render(
      {
        resolved: merged.atoms,
        skills: lint.skills,
        agents: lint.agents,
        kitVersion: config.kit.version,
        // TODO(B19):渠道由覆盖层/参数决定;预算按 canary 渲染,stable 成员尚不单独检查
        channel: 'canary',
      },
      config.agents.enabled,
    );
    return {
      inputs: { config, rendered, counts: mergeCounts(merged) },
      diagnostics: merged.diagnostics,
    };
  } catch (e) {
    const code = e instanceof RenderCoreError ? `${e.code}: ` : '';
    return {
      failure: 'render',
      diagnostics: [
        {
          code: 'PROBE_RENDER_FAILED',
          severity: 'error',
          path: 'kit.toml',
          message: `渲染失败:${code}${(e as Error).message}`,
        },
      ],
    };
  }
}
