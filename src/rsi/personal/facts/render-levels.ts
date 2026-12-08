/**
 * `BudgetSources.renderLevels` 的生产来源(D3d Seg D;W0-40 第 13 条④;裁定 3):kit 仓库渲染产物 + `kit.toml` 的 `[budget]` → 真实 `computeBudget` 的目标报告 → 三个渲染目标(claude / pi / codex)的档位。
 *  - 渲染前半段经 `src/budget/prepare.ts`(从命令层抽出的纯读函数;**本文件与 RSI 装配都不 import `src/commands`**);失败(`inputs` 缺 / 抛)= 抛,不给默认档位;
 *  - **只算 `[agents].enabled` 里的目标**(未启用的必需目标不出行 → `missing:<目标>`);
 *  - 报告里其它 agent(kimi / opencode)的行与 RSI 配额无关,滤掉;三个必需目标缺行 = 由 `makeBudgetCollector` 抛 `missing:<目标>`(→ 闸 `internal`)—— **`kit.toml` 必须给这三个目标都配 `[budget.<agent>]`**,否则每个候选都会 internal(登记为已知前提);
 *  - 同一目标出现两行不在这里去重:原样交给收集器(`duplicate_target` 抛)。`level` 不在 ok / near / over 内 → 抛。
 */
import type { OutFile } from '../../../contracts/render.js';
import type { BudgetConfig } from '../../../contracts/config.js';
import { computeBudget } from '../../../budget/budget.js';
import { QUOTA_REQUIRED_TARGETS } from '../gates.js';
import type { BudgetSources, RenderLevel } from './budget-collector.js';

export interface RenderLevelInputs {
  readonly config: { readonly budget: BudgetConfig };
  readonly files: readonly OutFile[];
  /** `kit.toml` 的 `[agents].enabled`:渲染器只渲染这些 agent;`computeBudget` 按已配置的预算目标出行,未启用的目标会得到零产物零占用的 `ok` 行(假的「已渲染且正常」) */
  readonly enabled: readonly string[];
}

export class RenderLevelsError extends Error {
  readonly code = 'RSI_RENDER_LEVELS';
  constructor(what: string) {
    super(`render_levels: ${what}`);
  }
}

const LEVELS: ReadonlySet<string> = new Set(['ok', 'near', 'over']);
const REQUIRED: ReadonlySet<string> = new Set(QUOTA_REQUIRED_TARGETS);

export function makeRenderLevels(d: {
  inputs(): Promise<RenderLevelInputs>;
}): BudgetSources['renderLevels'] {
  return async () => {
    const { config, files, enabled } = await d.inputs();
    const enabledSet = new Set(enabled);
    const report = computeBudget({ outputs: files, config: config.budget });
    const out: { target: string; level: RenderLevel }[] = [];
    for (const t of report.targets) {
      if (!REQUIRED.has(t.agent)) continue;
      // 未启用的目标没有被渲染:它在报告里的 `ok` 行不是真实占用。不给行 → 收集器抛 `missing:<目标>`(→ 闸 `internal`),与「缺预算段」同一类 fail-closed
      if (!enabledSet.has(t.agent)) continue;
      if (!LEVELS.has(t.level)) throw new RenderLevelsError('bad_level');
      out.push({ target: t.agent, level: t.level });
    }
    return out;
  };
}
