/**
 * D3d Seg D / 裁定 3:`makeRenderLevels` 吃**真实** `computeBudget` 的目标报告,经 `makeBudgetCollector` 得到闸输入。
 * 钉住:行键是 `agent`;level 取 ok / near / over;其它 agent 的行被滤掉;三个必需目标缺任一行 = 收集器抛(不给默认档位);inputs 读失败原样抛。
 */
import { describe, expect, it } from 'vitest';
import { makeBudgetCollector } from '../../../src/rsi/personal/facts/budget-collector.js';
import { makeRenderLevels } from '../../../src/rsi/personal/facts/render-levels.js';
import { draftOf } from '../personal/w3-fixture.js';
import { ascii, cfg, out } from '../../budget/helpers.js';

const T = (max: number) => ({ max_bytes: max, limit_source: 'documented' });
const allThree = cfg({ claude: T(1000), pi: T(1000), codex: T(1000) });

const collector = (
  inputs: Parameters<typeof makeRenderLevels>[0]['inputs'],
): ReturnType<typeof makeBudgetCollector> =>
  makeBudgetCollector({
    profile: async () => 'lite',
    renderLevels: makeRenderLevels({ inputs }),
    residents: async () => [],
  });

describe('renderLevels ← 真实 computeBudget', () => {
  it('三个目标都在预算内 → renderLevelOk = true', async () => {
    const files = [
      out('claude', 'CLAUDE.md', ascii(10)),
      out('pi', 'p.md', ascii(10)),
      out('codex', 'AGENTS.md', ascii(10)),
    ];
    const b = await collector(async () => ({ config: { budget: allThree }, files }))(draftOf());
    expect(b.renderLevelOk).toBe(true);
  });
  it('任一目标 near / over → renderLevelOk = false(负向)', async () => {
    for (const n of [950, 1500]) {
      const files = [
        out('claude', 'CLAUDE.md', ascii(10)),
        out('pi', 'p.md', ascii(n)),
        out('codex', 'AGENTS.md', ascii(10)),
      ];
      const b = await collector(async () => ({ config: { budget: allThree }, files }))(draftOf());
      expect(b.renderLevelOk, `n=${n}`).toBe(false);
    }
  });
  it('其它 agent 的行(kimi)被滤掉,不触发 extra_target', async () => {
    const config = cfg({ claude: T(1000), pi: T(1000), codex: T(1000), kimi: T(1000) });
    const files = [
      out('claude', 'a.md', ascii(1)),
      out('pi', 'b.md', ascii(1)),
      out('codex', 'c.md', ascii(1)),
      out('kimi', 'd.md', ascii(1)),
    ];
    const b = await collector(async () => ({ config: { budget: config }, files }))(draftOf());
    expect(b.renderLevelOk).toBe(true);
  });
  it('kit.toml 缺某个必需目标的 [budget.<agent>] → 收集器抛 missing(不给默认档位;ED1 夹具必须配齐三个)', async () => {
    const config = cfg({ claude: T(1000), pi: T(1000) });
    const files = [
      out('claude', 'a.md', ascii(1)),
      out('pi', 'b.md', ascii(1)),
      out('codex', 'c.md', ascii(1)),
    ];
    await expect(
      collector(async () => ({ config: { budget: config }, files }))(draftOf()),
    ).rejects.toThrow(/missing:codex/);
  });
  it('inputs 读失败 → 原样抛(不返回默认档位)', async () => {
    await expect(
      collector(async () => {
        throw new Error('kit repo unreadable');
      })(draftOf()),
    ).rejects.toThrow('kit repo unreadable');
  });
});
